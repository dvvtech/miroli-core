/**
 * Per-connection widget diagnostics received from Displays (MC-003H3,
 * H-D6/D8/D9/D10).
 *
 * One connection state per admitted Display socket, keyed by a local
 * temporary key (never IP, widget UUID or type). The expected pair
 * (`streamId` + `displaySequence`) is the last `display:state` actually
 * sent to that socket, installed synchronously by the delivery path
 * before emission; diagnostics for any other pair are ignored. Accepted
 * packets follow the H-D7 numbering rules; a gap, an invalid current
 * packet or an expired deadline drops the set to `unknown` and starts
 * the single bounded resync chain (10 s windows, then 30 s after the
 * first unanswered request and 120 s after each following one). All
 * state is in memory only — no history, no network publication (panel
 * delivery is MC-003I), no configuration changes.
 */

import {
  cloneDisplayWidgetDiagnostic,
  parseDisplayDiagnosticsChanged,
  parseDisplayDiagnosticsHeartbeat,
  parseDisplayDiagnosticsSnapshot,
  type DisplayDiagnosticsChangedMessage,
  type DisplayDiagnosticsSnapshotMessage,
  type DisplayState,
  type DisplayWidgetDiagnostic,
} from "@miroli/shared";
import type { DisplayDiagnosticsResyncMessage } from "@miroli/shared";

export const DIAGNOSTICS_FIRST_SNAPSHOT_MS = 10_000;
export const DIAGNOSTICS_HEARTBEAT_IDLE_MS = 30_000;
export const DIAGNOSTICS_VALIDITY_MS = 90_000;
export const DIAGNOSTICS_RESYNC_WINDOW_MS = 10_000;
export const DIAGNOSTICS_RESYNC_PAUSE_FIRST_MS = 30_000;
export const DIAGNOSTICS_RESYNC_PAUSE_LATER_MS = 120_000;

export type DisplayDiagnosticsStatus = "unknown" | "ready" | "recovery";

export interface DisplayDiagnosticsConnectionSnapshot {
  /** Local temporary key of this connection, for distinguishing/removal only. */
  readonly key: string;
  readonly status: DisplayDiagnosticsStatus;
  readonly widgets: readonly DisplayWidgetDiagnostic[];
}

export interface DisplayDiagnosticsSnapshot {
  readonly connections: readonly DisplayDiagnosticsConnectionSnapshot[];
}

export type DisplayDiagnosticsNotification =
  | {
      readonly type: "changed";
      readonly connectionKey: string;
      readonly status: DisplayDiagnosticsStatus;
      readonly widgets: readonly DisplayWidgetDiagnostic[];
    }
  | { readonly type: "removed"; readonly connectionKey: string };

export type DisplayDiagnosticsListener = (notification: DisplayDiagnosticsNotification) => void;

/**
 * Narrow internal read for a targeted restart (MC-003H4, H-D12/D13): the
 * pair last actually sent to this connection (with `noteSentFailed`
 * rollbacks already applied), its status, the H3 diagnostics status for
 * that pair, the visible page's type for one instance and its current
 * diagnostics record, if any. Frozen copies only — never sockets or the
 * mutable collections behind them.
 */
export interface DisplayRestartTargetSnapshot {
  readonly destroyed: boolean;
  readonly pair: { readonly streamId: string; readonly displaySequence: number } | undefined;
  readonly pairStatus: "ready" | "recovery" | undefined;
  readonly status: DisplayDiagnosticsStatus;
  readonly visibleType: string | undefined;
  readonly record: DisplayWidgetDiagnostic | undefined;
}

export interface DisplayDiagnosticsConnection {
  readonly key: string;
  /** Install the pair just sent to this socket (idempotent for the same pair). */
  noteSent(state: DisplayState): void;
  /** Undo `noteSent` because the emission itself failed. */
  noteSentFailed(state: DisplayState): void;
  handleSnapshot(...args: unknown[]): void;
  handleChanged(...args: unknown[]): void;
  handleHeartbeat(...args: unknown[]): void;
  /** Internal restart-target read for one instance (MC-003H4); see the snapshot type. */
  readRestartTarget(instanceId: string): DisplayRestartTargetSnapshot;
  /** Idempotent: cancel timers and remove the connection from the store. */
  destroy(): void;
}

export interface DisplayDiagnosticsStore {
  createConnection(hooks: {
    sendResync: (payload: DisplayDiagnosticsResyncMessage) => void;
    canParticipate: () => boolean;
  }): DisplayDiagnosticsConnection;
  getSnapshot(): DisplayDiagnosticsSnapshot;
  /** Restart-target read by connection key (MC-003H4); undefined when unknown. */
  getRestartTarget(
    connectionKey: string,
    instanceId: string,
  ): DisplayRestartTargetSnapshot | undefined;
  subscribe(listener: DisplayDiagnosticsListener): () => void;
  destroy(): void;
}

export interface DisplayDiagnosticsStoreDependencies {
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** Safe reason codes only; packet contents are never passed here. */
  onLog?: (reason: string) => void;
}

type Pair = { streamId: string; displaySequence: number };
type TimerPurpose = "first" | "validity" | "window" | "pause";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function frozenWidgets(widgets: Iterable<DisplayWidgetDiagnostic>): DisplayWidgetDiagnostic[] {
  return [...widgets].map((record) => Object.freeze(cloneDisplayWidgetDiagnostic(record)));
}

class ConnectionImpl implements DisplayDiagnosticsConnection {
  readonly key: string;
  readonly #store: StoreImpl;
  readonly #sendResync: (payload: DisplayDiagnosticsResyncMessage) => void;
  readonly #canParticipate: () => boolean;

  #destroyed = false;
  #pair: Pair | undefined;
  #pairStatus: "ready" | "recovery" | undefined;
  #authority = new Map<string, string>();
  #status: DisplayDiagnosticsStatus = "unknown";
  #widgets = new Map<string, DisplayWidgetDiagnostic>();
  #accepted = 0;
  #timer: unknown;
  #timerGeneration = 0;
  #purpose: TimerPurpose | undefined;
  #resyncCount = 0;
  #lastLogAt = new Map<string, number>();
  #deadlineAt: number | undefined;
  #preSend:
    | {
        pair: Pair | undefined;
        pairStatus: "ready" | "recovery" | undefined;
        authority: Map<string, string>;
        status: DisplayDiagnosticsStatus;
        widgets: Map<string, DisplayWidgetDiagnostic>;
        accepted: number;
        timerPurpose: TimerPurpose | undefined;
        timerRemainingMs: number | undefined;
        resyncCount: number;
      }
    | undefined;

  constructor(
    store: StoreImpl,
    key: string,
    hooks: {
      sendResync: (payload: DisplayDiagnosticsResyncMessage) => void;
      canParticipate: () => boolean;
    },
  ) {
    this.#store = store;
    this.key = key;
    this.#sendResync = hooks.sendResync;
    this.#canParticipate = hooks.canParticipate;
  }

  snapshot(): DisplayDiagnosticsConnectionSnapshot {
    return Object.freeze({
      key: this.key,
      status: this.#status,
      widgets: Object.freeze(frozenWidgets(this.#widgets.values())),
    });
  }

  noteSent(state: DisplayState): void {
    if (this.#destroyed) return;
    const pair: Pair = { streamId: state.streamId, displaySequence: state.sequence };
    if (
      this.#pair !== undefined &&
      this.#pair.streamId === pair.streamId &&
      this.#pair.displaySequence === pair.displaySequence &&
      this.#pairStatus === state.status
    ) {
      return; // same sent state processed again: never reset synchronisation
    }
    this.#preSend = {
      pair: this.#pair,
      pairStatus: this.#pairStatus,
      authority: this.#authority,
      status: this.#status,
      widgets: this.#widgets,
      accepted: this.#accepted,
      timerPurpose: this.#purpose,
      timerRemainingMs:
        this.#deadlineAt === undefined
          ? undefined
          : Math.max(0, this.#deadlineAt - this.#store.deps.now()),
      resyncCount: this.#resyncCount,
    };
    this.#pair = pair;
    this.#pairStatus = state.status;
    this.#accepted = 0;
    this.#resyncCount = 0;
    this.#widgets = new Map();
    if (state.status === "recovery") {
      this.#authority = new Map();
      this.#status = "recovery";
      this.#cancelTimer();
    } else {
      this.#authority = new Map(
        state.page.widgets
          .filter((widget) => widget.visible)
          .map((widget) => [widget.id.toLowerCase(), widget.type] as const),
      );
      this.#status = "unknown";
      this.#schedule("first", DIAGNOSTICS_FIRST_SNAPSHOT_MS);
    }
    this.#store.notifyChanged(this);
  }

  noteSentFailed(state: DisplayState): void {
    if (this.#destroyed || this.#preSend === undefined) return;
    if (
      this.#pair === undefined ||
      this.#pair.streamId !== state.streamId ||
      this.#pair.displaySequence !== state.sequence
    ) {
      return;
    }
    const restore = this.#preSend;
    this.#preSend = undefined;
    this.#pair = restore.pair;
    this.#pairStatus = restore.pairStatus;
    this.#authority = restore.authority;
    this.#status = restore.status;
    this.#widgets = restore.widgets;
    this.#accepted = restore.accepted;
    this.#resyncCount = restore.resyncCount;
    // Re-arm the restored expectation with its remaining time.
    this.#cancelTimer();
    if (
      this.#pair !== undefined &&
      this.#pairStatus === "ready" &&
      restore.timerPurpose !== undefined &&
      restore.timerRemainingMs !== undefined
    ) {
      this.#schedule(restore.timerPurpose, restore.timerRemainingMs);
    }
    this.#store.notifyChanged(this);
  }

  handleSnapshot(...args: unknown[]): void {
    if (!this.#admitPacket(args, "snapshot")) return;
    const raw = args[0];
    const parsed = parseDisplayDiagnosticsSnapshot(raw);
    if (!parsed.success) {
      this.#damaged("invalid-packet");
      return;
    }
    const message = parsed.value;
    if (!this.#currentPair(message)) return;
    if (message.diagnosticsSequence <= this.#accepted) return; // stale: never extends
    if (!this.#authorityOk(message.widgets)) {
      this.#damaged("authority-mismatch");
      return;
    }
    this.#acceptSnapshot(message);
  }

  handleChanged(...args: unknown[]): void {
    if (!this.#admitPacket(args, "changed")) return;
    const raw = args[0];
    const parsed = parseDisplayDiagnosticsChanged(raw);
    if (!parsed.success) {
      this.#damaged("invalid-packet");
      return;
    }
    const message = parsed.value;
    if (!this.#currentPair(message)) return;
    if (message.diagnosticsSequence <= this.#accepted) return;
    if (this.#status !== "ready") {
      // No base to apply to and nothing is buffered; start recovery once.
      this.#startRecovery();
      return;
    }
    if (message.diagnosticsSequence !== this.#accepted + 1) {
      this.#damaged("sequence-gap");
      return;
    }
    if (!this.#changedAuthorityOk(message)) {
      this.#damaged("authority-mismatch");
      return;
    }
    this.#acceptChanged(message);
  }

  handleHeartbeat(...args: unknown[]): void {
    if (!this.#admitPacket(args, "heartbeat")) return;
    const raw = args[0];
    const parsed = parseDisplayDiagnosticsHeartbeat(raw);
    if (!parsed.success) {
      this.#damaged("invalid-packet");
      return;
    }
    const message = parsed.value;
    if (!this.#currentPair(message)) return;
    if (message.diagnosticsSequence < this.#accepted) return;
    if (message.diagnosticsSequence > this.#accepted) {
      this.#damaged("sequence-gap");
      return;
    }
    // Equal: extends validity only in ready; never restores it alone.
    if (this.#status === "ready") this.#schedule("validity", DIAGNOSTICS_VALIDITY_MS);
  }

  readRestartTarget(instanceId: string): DisplayRestartTargetSnapshot {
    const id = typeof instanceId === "string" ? instanceId.toLowerCase() : "";
    const record = this.#widgets.get(id);
    return Object.freeze({
      destroyed: this.#destroyed,
      pair:
        this.#pair === undefined
          ? undefined
          : Object.freeze({
              streamId: this.#pair.streamId,
              displaySequence: this.#pair.displaySequence,
            }),
      pairStatus: this.#pairStatus,
      // A delayed validity timer cannot extend permission to restart.
      status:
        this.#status === "ready" &&
        (this.#purpose !== "validity" ||
          this.#deadlineAt === undefined ||
          this.#store.deps.now() >= this.#deadlineAt)
          ? "unknown"
          : this.#status,
      visibleType: this.#authority.get(id),
      record:
        record === undefined ? undefined : Object.freeze(cloneDisplayWidgetDiagnostic(record)),
    });
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#cancelTimer();
    this.#store.removeConnection(this);
  }

  // --- internal state transitions ---------------------------------------

  #active(): boolean {
    if (this.#destroyed || this.#pair === undefined || this.#pairStatus !== "ready") return false;
    try {
      if (this.#canParticipate()) return true;
    } catch {
      // Fail closed on loss of admission.
    }
    this.destroy();
    return false;
  }

  // Reject stale envelopes before inspecting the body. Bound work by this
  // socket's visible page before the shared parser traverses any arrays.
  #admitPacket(args: unknown[], kind: "snapshot" | "changed" | "heartbeat"): boolean {
    if (!this.#active()) return false;
    const raw = args[0];
    if (!this.#attributed(raw)) return false;
    try {
      const body = raw as Record<string, unknown>;
      const seq = body.diagnosticsSequence;
      if (
        typeof seq === "number" &&
        Number.isSafeInteger(seq) &&
        seq > 0 &&
        (seq < this.#accepted || (kind !== "heartbeat" && seq === this.#accepted))
      )
        return false;
      if (args.length === 1) {
        const limit = this.#authority.size;
        if (kind === "heartbeat") return true;
        if (kind === "snapshot") {
          const widgets = body.widgets;
          if (Array.isArray(widgets) && widgets.length <= limit) return true;
        } else {
          const { upserted, removed } = body;
          if (
            Array.isArray(upserted) &&
            Array.isArray(removed) &&
            upserted.length + removed.length <= limit
          )
            return true;
        }
      }
    } catch {
      // A malformed current envelope cannot be a valid update.
    }
    this.#damaged("invalid-packet");
    return false;
  }

  /** Can this raw value be attributed to the pair last sent to this socket? */
  #attributed(raw: unknown): boolean {
    if (this.#pair === undefined) return false;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    try {
      const record = raw as Record<string, unknown>;
      const streamId = record.streamId;
      const displaySequence = record.displaySequence;
      return (
        typeof streamId === "string" &&
        streamId.toLowerCase() === this.#pair.streamId.toLowerCase() &&
        typeof displaySequence === "number" &&
        Number.isSafeInteger(displaySequence) &&
        displaySequence === this.#pair.displaySequence
      );
    } catch {
      return false;
    }
  }

  #currentPair(message: Pair): boolean {
    return (
      this.#pair !== undefined &&
      message.streamId === this.#pair.streamId &&
      message.displaySequence === this.#pair.displaySequence
    );
  }

  #authorityOk(widgets: readonly DisplayWidgetDiagnostic[]): boolean {
    if (widgets.length > this.#authority.size) return false;
    const seen = new Set<string>();
    for (const record of widgets) {
      if (seen.has(record.instanceId)) return false;
      seen.add(record.instanceId);
      if (this.#authority.get(record.instanceId) !== record.type) return false;
    }
    return true;
  }

  #changedAuthorityOk(message: DisplayDiagnosticsChangedMessage): boolean {
    const pageSize = this.#authority.size;
    if (message.upserted.length > pageSize || message.removed.length > pageSize) return false;
    if (!this.#authorityOk(message.upserted)) return false;
    for (const id of message.removed) {
      if (!this.#authority.has(id)) return false;
    }
    // The resulting set must also fit the page.
    const result = new Set(this.#widgets.keys());
    for (const id of message.removed) result.delete(id);
    for (const record of message.upserted) result.add(record.instanceId);
    return result.size <= pageSize;
  }

  #acceptSnapshot(message: DisplayDiagnosticsSnapshotMessage): void {
    this.#accepted = message.diagnosticsSequence;
    this.#widgets = new Map(
      message.widgets.map((record) => [record.instanceId, cloneDisplayWidgetDiagnostic(record)]),
    );
    this.#status = "ready";
    this.#resyncCount = 0;
    this.#schedule("validity", DIAGNOSTICS_VALIDITY_MS);
    this.#store.notifyChanged(this);
  }

  #acceptChanged(message: DisplayDiagnosticsChangedMessage): void {
    const next = new Map(this.#widgets);
    for (const id of message.removed) next.delete(id);
    for (const record of message.upserted) {
      next.set(record.instanceId, cloneDisplayWidgetDiagnostic(record));
    }
    this.#widgets = next;
    this.#accepted = message.diagnosticsSequence;
    this.#schedule("validity", DIAGNOSTICS_VALIDITY_MS);
    this.#store.notifyChanged(this);
  }

  /** Drop to `unknown` and start the resync chain — unless it already runs. */
  #damaged(reason: string): void {
    if (this.#destroyed) return;
    this.#log(reason);
    this.#startRecovery();
  }

  #startRecovery(): void {
    if (this.#destroyed || this.#pair === undefined || this.#pairStatus !== "ready") return;
    const chainRunning = this.#purpose === "window" || this.#purpose === "pause";
    const changed = this.#status !== "unknown" || this.#widgets.size > 0;
    this.#status = "unknown";
    this.#widgets = new Map();
    if (chainRunning) {
      // A flood of bad packets neither accelerates nor postpones recovery.
      if (changed) this.#store.notifyChanged(this);
      return;
    }
    const pair = this.#pair;
    this.#sendResyncNow();
    if (!this.#destroyed && this.#pair === pair && this.#purpose === "window") {
      this.#store.notifyChanged(this);
    }
  }

  #sendResyncNow(): void {
    if (this.#pair === undefined || this.#destroyed) return;
    // A synchronous reply may replace this timer with the validity timer.
    this.#schedule("window", DIAGNOSTICS_RESYNC_WINDOW_MS);
    this.#resyncCount += 1;
    try {
      if (this.#canParticipate()) {
        this.#sendResync({
          streamId: this.#pair.streamId,
          displaySequence: this.#pair.displaySequence,
        });
      }
    } catch {
      /* A failing resync emission must not break timers or other sockets. */
    }
  }

  #expire(purpose: TimerPurpose): void {
    if (!this.#active()) return;
    if (purpose === "first" || purpose === "validity") {
      this.#startRecovery();
    } else if (purpose === "window") {
      const pause =
        this.#resyncCount <= 1
          ? DIAGNOSTICS_RESYNC_PAUSE_FIRST_MS
          : DIAGNOSTICS_RESYNC_PAUSE_LATER_MS;
      this.#schedule("pause", pause);
    } else {
      this.#sendResyncNow();
    }
  }

  #schedule(purpose: TimerPurpose, delayMs: number): void {
    this.#cancelTimer();
    if (this.#destroyed) return;
    this.#purpose = purpose;
    this.#deadlineAt = this.#store.deps.now() + delayMs;
    const generation = ++this.#timerGeneration;
    const store = this.#store;
    this.#timer = store.deps.setTimeout(() => {
      if (this.#destroyed || generation !== this.#timerGeneration) return;
      this.#timer = undefined;
      this.#purpose = undefined;
      this.#deadlineAt = undefined;
      this.#expire(purpose);
    }, delayMs);
  }

  #cancelTimer(): void {
    this.#timerGeneration += 1;
    this.#purpose = undefined;
    this.#deadlineAt = undefined;
    if (this.#timer !== undefined) {
      try {
        this.#store.deps.clearTimeout(this.#timer);
      } catch {
        /* The generation check in the callback stays authoritative. */
      }
      this.#timer = undefined;
    }
  }

  #log(reason: string): void {
    const onLog = this.#store.deps.onLog;
    if (onLog === undefined) return;
    const now = this.#store.deps.now();
    const last = this.#lastLogAt.get(reason);
    if (last !== undefined && now - last < 60_000) return;
    this.#lastLogAt.set(reason, now);
    try {
      onLog(reason);
    } catch {
      /* Logging never disturbs diagnostics handling. */
    }
  }
}

interface ResolvedDeps {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  onLog?: ((reason: string) => void) | undefined;
}

class StoreImpl implements DisplayDiagnosticsStore {
  readonly deps: ResolvedDeps;
  readonly #connections = new Map<string, ConnectionImpl>();
  readonly #listeners = new Set<DisplayDiagnosticsListener>();
  #counter = 0;
  #destroyed = false;

  constructor(deps: DisplayDiagnosticsStoreDependencies) {
    this.deps = {
      now: deps.now ?? (() => performance.now()),
      setTimeout:
        deps.setTimeout ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs)),
      clearTimeout:
        deps.clearTimeout ??
        ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)),
      onLog: deps.onLog,
    };
  }

  createConnection(hooks: {
    sendResync: (payload: DisplayDiagnosticsResyncMessage) => void;
    canParticipate: () => boolean;
  }): DisplayDiagnosticsConnection {
    this.#counter += 1;
    const connection = new ConnectionImpl(this, `display-${this.#counter}`, hooks);
    if (this.#destroyed) {
      connection.destroy();
      return connection;
    }
    this.#connections.set(connection.key, connection);
    return connection;
  }

  getSnapshot(): DisplayDiagnosticsSnapshot {
    return Object.freeze({
      connections: Object.freeze(
        [...this.#connections.values()].map((connection) => connection.snapshot()),
      ),
    });
  }

  getRestartTarget(
    connectionKey: string,
    instanceId: string,
  ): DisplayRestartTargetSnapshot | undefined {
    const connection = this.#connections.get(connectionKey);
    return connection?.readRestartTarget(instanceId);
  }

  subscribe(listener: DisplayDiagnosticsListener): () => void {
    if (this.#destroyed || typeof listener !== "function") return () => undefined;
    this.#listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.#listeners.delete(listener);
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const connection of [...this.#connections.values()]) connection.destroy();
    this.#connections.clear();
    this.#listeners.clear();
  }

  removeConnection(connection: ConnectionImpl): void {
    if (this.#connections.get(connection.key) !== connection) return;
    this.#connections.delete(connection.key);
    this.#notify(Object.freeze({ type: "removed", connectionKey: connection.key }));
  }

  notifyChanged(connection: ConnectionImpl): void {
    if (this.#destroyed) return;
    const snap = connection.snapshot();
    this.#notify(
      Object.freeze({
        type: "changed" as const,
        connectionKey: connection.key,
        status: snap.status,
        widgets: snap.widgets,
      }),
    );
  }

  // Drain nested changes in order, preserving the audience at publication.
  readonly #pending: {
    event: DisplayDiagnosticsNotification;
    audience: DisplayDiagnosticsListener[];
  }[] = [];
  #notifying = false;
  #notify(notification: DisplayDiagnosticsNotification): void {
    if (this.#destroyed) return;
    this.#pending.push({ event: notification, audience: [...this.#listeners] });
    if (this.#notifying) return;
    this.#notifying = true;
    try {
      for (const { event, audience } of this.#pending) {
        if (this.#destroyed) break;
        this.#deliver(event, audience);
      }
    } finally {
      this.#pending.length = 0;
      this.#notifying = false;
    }
  }

  #deliver(
    notification: DisplayDiagnosticsNotification,
    audience: DisplayDiagnosticsListener[],
  ): void {
    if (this.#destroyed) return;
    for (const listener of audience) {
      if (!this.#listeners.has(listener)) continue; // unsubscribed mid-delivery
      try {
        const result: unknown = listener(notification);
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          typeof (result as { then?: unknown }).then === "function"
        ) {
          void Promise.resolve(result as PromiseLike<unknown>).catch(() => undefined);
        }
      } catch {
        /* One failing subscriber never blocks the others or the store. */
      }
    }
  }
}

export function createDisplayDiagnosticsStore(
  dependencies: DisplayDiagnosticsStoreDependencies = {},
): DisplayDiagnosticsStore {
  return new StoreImpl(dependencies);
}

export { UUID_PATTERN as DIAGNOSTICS_UUID_PATTERN };
