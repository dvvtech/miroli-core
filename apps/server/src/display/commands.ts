/**
 * Targeted manual widget restarts from inside the Backend (MC-003H4,
 * H-D12/D13/D15–D20/D22/D23).
 *
 * `BuiltApp.displayCommands` is an internal, in-process interface only:
 * there is no socket, HTTP or panel entry point, and no command is ever
 * buffered for a reconnect or moved to another connection. A restart
 * names one live admitted Display connection (the H3 `connectionKey`)
 * and the (`streamId`, `displaySequence`) pair the caller previously
 * read; that expected pair is never silently replaced by the latest one.
 * Before the offer and again before the decision, admission (G-D9), the
 * live socket, the sent pair, H3 actuality for that pair, a `ready`
 * diagnostics status, a visible page instance with a matching type and
 * an `active`/`error` diagnostics record are all re-checked.
 *
 * Protocol per connection: at most one unfinished command, at least
 * 3 000 ms between commands accepted for sending, sequence numbers
 * starting at 1 and strictly increasing (gaps allowed, never wrapped or
 * reused once reserved), a 5 000 ms confirm window and a 10 000 ms
 * overall deadline measured on monotonic clocks injected here. Elapsed
 * time is always re-read from the clock, so a delayed timer callback can
 * never extend a window. Completion happens exactly once; timers,
 * listeners and the operation slot are released on every outcome.
 */

import {
  SOCKET_EVENTS,
  parseDisplayRestartConfirm,
  parseDisplayRestartResult,
  type DisplayRestartCorrelation,
  type DisplayRestartRejectReason,
} from "@miroli/shared";
import type { DisplayDiagnosticsStore, DisplayRestartTargetSnapshot } from "./diagnostics.js";

export const RESTART_CONFIRM_WINDOW_MS = 5_000;
export const RESTART_OVERALL_TIMEOUT_MS = 10_000;
export const RESTART_MIN_INTERVAL_MS = 3_000;

export interface DisplayRestartRequest {
  readonly connectionKey: string;
  readonly streamId: string;
  readonly displaySequence: number;
  readonly instanceId: string;
}

/** `sequence-exhausted` is a Backend-only refusal; it never enters the wire protocol. */
export type DisplayRestartRejectOutcomeReason = DisplayRestartRejectReason | "sequence-exhausted";

export type DisplayRestartOutcome =
  | { readonly status: "started"; readonly commandSequence: number }
  | {
      readonly status: "rejected";
      readonly reason: DisplayRestartRejectOutcomeReason;
      readonly commandSequence?: number;
    }
  | { readonly status: "busy" }
  | { readonly status: "rate-limited"; readonly retryAfterMs: number }
  | { readonly status: "timeout"; readonly commandSequence: number }
  | { readonly status: "disconnected"; readonly commandSequence?: number }
  | { readonly status: "transport-error"; readonly commandSequence: number };

export interface DisplayRestartTargetView {
  readonly destroyed: boolean;
  readonly pair: { readonly streamId: string; readonly displaySequence: number } | undefined;
  readonly pairStatus: "ready" | "recovery" | undefined;
  readonly status: DisplayRestartTargetSnapshot["status"];
  readonly visibleType: string | undefined;
  readonly recordState: string | undefined;
}

export interface DisplayCommandTransport {
  emit(event: string, payload: unknown): void;
  canParticipate(): boolean;
}

export interface DisplayCommands {
  /** Bind one admitted Display socket; re-registering a key replaces the old binding. */
  registerConnection(connectionKey: string, transport: DisplayCommandTransport): void;
  /** Unbind and settle any pending command as `disconnected`; idempotent. */
  unregisterConnection(connectionKey: string): void;
  /** Current restart target of one connection/instance, or undefined when unknown. */
  getTarget(connectionKey: string, instanceId: string): DisplayRestartTargetView | undefined;
  restartWidget(request: DisplayRestartRequest): Promise<DisplayRestartOutcome>;
  handleConfirm(connectionKey: string, ...args: unknown[]): void;
  handleResult(connectionKey: string, ...args: unknown[]): void;
  destroy(): void;
}

export interface DisplayCommandsDependencies {
  currentState: () => {
    readonly streamId: string;
    readonly sequence: number;
    readonly status: "ready" | "recovery";
  };
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

interface Operation {
  readonly correlation: DisplayRestartCorrelation;
  readonly sentAt: number;
  phase: "awaiting-confirm" | "awaiting-result";
  settled: boolean;
  timer: unknown;
  readonly resolve: (outcome: DisplayRestartOutcome) => void;
}

interface ConnectionState {
  transport: DisplayCommandTransport;
  active: Operation | undefined;
  lastIssuedSequence: number;
  lastAcceptedAt: number | undefined;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function sameCorrelation(a: DisplayRestartCorrelation, b: DisplayRestartCorrelation): boolean {
  return (
    a.commandSequence === b.commandSequence &&
    a.streamId === b.streamId &&
    a.displaySequence === b.displaySequence &&
    a.instanceId === b.instanceId
  );
}

type TargetVerdict =
  | { readonly ok: true; readonly target: DisplayRestartTargetSnapshot }
  | { readonly ok: false; readonly outcome: DisplayRestartOutcome };

class CommandsImpl implements DisplayCommands {
  readonly #currentState: DisplayCommandsDependencies["currentState"];
  readonly #diagnostics: DisplayDiagnosticsStore;
  readonly #now: () => number;
  readonly #setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #connections = new Map<string, ConnectionState>();
  #destroyed = false;

  constructor(diagnostics: DisplayDiagnosticsStore, deps: DisplayCommandsDependencies) {
    this.#diagnostics = diagnostics;
    this.#currentState = deps.currentState;
    this.#now = deps.now ?? (() => performance.now());
    this.#setTimeout =
      deps.setTimeout ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs));
    this.#clearTimeout =
      deps.clearTimeout ??
      ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  registerConnection(connectionKey: string, transport: DisplayCommandTransport): void {
    if (this.#destroyed || typeof connectionKey !== "string" || connectionKey === "") return;
    const previous = this.#connections.get(connectionKey);
    if (previous !== undefined && previous.active !== undefined) {
      this.#settle(previous, previous.active, {
        status: "disconnected",
        commandSequence: previous.active.correlation.commandSequence,
      });
    }
    this.#connections.set(connectionKey, {
      transport,
      active: undefined,
      lastIssuedSequence: 0,
      lastAcceptedAt: undefined,
    });
  }

  unregisterConnection(connectionKey: string): void {
    const state = this.#connections.get(connectionKey);
    if (state === undefined) return;
    this.#connections.delete(connectionKey);
    if (state.active !== undefined) {
      this.#settle(state, state.active, {
        status: "disconnected",
        commandSequence: state.active.correlation.commandSequence,
      });
    }
  }

  getTarget(connectionKey: string, instanceId: string): DisplayRestartTargetView | undefined {
    const target = this.#diagnostics.getRestartTarget(connectionKey, instanceId);
    if (target === undefined) return undefined;
    return Object.freeze({
      destroyed: target.destroyed,
      pair: target.pair === undefined ? undefined : Object.freeze({ ...target.pair }),
      pairStatus: target.pairStatus,
      status: target.status,
      visibleType: target.visibleType,
      recordState: target.record?.state,
    });
  }

  restartWidget(request: DisplayRestartRequest): Promise<DisplayRestartOutcome> {
    // Malformed internal requests fail closed without touching any state.
    if (
      this.#destroyed ||
      typeof request !== "object" ||
      request === null ||
      typeof request.connectionKey !== "string" ||
      request.connectionKey === "" ||
      !isUuid(request.streamId) ||
      !Number.isSafeInteger(request.displaySequence) ||
      request.displaySequence <= 0 ||
      !isUuid(request.instanceId)
    ) {
      return Promise.resolve(
        this.#destroyed
          ? { status: "disconnected" }
          : { status: "rejected", reason: "stale-state" },
      );
    }
    const expected: DisplayRestartCorrelation = {
      commandSequence: 0, // assigned only when the command is accepted for sending
      streamId: request.streamId.toLowerCase(),
      displaySequence: request.displaySequence,
      instanceId: request.instanceId.toLowerCase(),
    };
    const state = this.#connections.get(request.connectionKey);
    if (state === undefined) return Promise.resolve({ status: "disconnected" });
    if (state.active !== undefined) return Promise.resolve({ status: "busy" });

    const verdict = this.#validate(state, request.connectionKey, expected);
    if (!verdict.ok) return Promise.resolve(verdict.outcome);

    const now = this.#now();
    if (state.lastAcceptedAt !== undefined) {
      const elapsed = now - state.lastAcceptedAt;
      if (elapsed < RESTART_MIN_INTERVAL_MS) {
        return Promise.resolve({
          status: "rate-limited",
          retryAfterMs: Math.ceil(RESTART_MIN_INTERVAL_MS - elapsed),
        });
      }
    }
    if (state.lastIssuedSequence >= Number.MAX_SAFE_INTEGER) {
      return Promise.resolve({ status: "rejected", reason: "sequence-exhausted" });
    }

    // Reserve before any emission: the number and the rate interval are
    // spent from here even if the emit itself fails.
    const sequence = state.lastIssuedSequence + 1;
    state.lastIssuedSequence = sequence;
    state.lastAcceptedAt = now;
    const correlation: DisplayRestartCorrelation = { ...expected, commandSequence: sequence };

    return new Promise<DisplayRestartOutcome>((resolve) => {
      const op: Operation = {
        correlation,
        sentAt: now,
        phase: "awaiting-confirm",
        settled: false,
        timer: undefined,
        resolve,
      };
      state.active = op;
      this.#armTimer(state, op);
      try {
        state.transport.emit(SOCKET_EVENTS.displayRestartOffer, { ...correlation });
      } catch {
        // A synchronous answer during emit may already have settled the
        // operation; only an unsettled failure becomes a transport error.
        this.#settle(state, op, { status: "transport-error", commandSequence: sequence });
      }
    });
  }

  handleConfirm(connectionKey: string, ...args: unknown[]): void {
    const state = this.#connections.get(connectionKey);
    if (state === undefined || args.length !== 1) return;
    const op = state.active;
    if (op === undefined || op.settled || op.phase !== "awaiting-confirm") return;
    const parsed = parseDisplayRestartConfirm(args[0]);
    if (!parsed.success || !sameCorrelation(parsed.value, op.correlation)) return;
    const elapsed = this.#now() - op.sentAt;
    if (elapsed >= RESTART_CONFIRM_WINDOW_MS || elapsed >= RESTART_OVERALL_TIMEOUT_MS) return;

    const verdict = this.#validate(state, connectionKey, op.correlation);
    if (!verdict.ok && verdict.outcome.status === "disconnected") {
      this.#settle(state, op, {
        status: "disconnected",
        commandSequence: op.correlation.commandSequence,
      });
      return;
    }
    if (!verdict.ok) {
      const outcome = verdict.outcome;
      const reason: DisplayRestartRejectReason =
        outcome.status === "rejected" && outcome.reason !== "sequence-exhausted"
          ? outcome.reason
          : "stale-state";
      // A synchronous reply to a refusal must never count as a start.
      this.#settle(state, op, {
        status: "rejected",
        reason,
        commandSequence: op.correlation.commandSequence,
      });
      try {
        state.transport.emit(SOCKET_EVENTS.displayRestartDecision, {
          ...op.correlation,
          decision: "rejected",
          reason,
        });
      } catch {
        // The refusal itself is certain even if its emission failed: the
        // Display can never execute without an `allowed` decision.
      }
      return;
    }

    if (op.settled || state.active !== op || op.phase !== "awaiting-confirm") return;
    if (this.#now() - op.sentAt >= RESTART_CONFIRM_WINDOW_MS) return;
    op.phase = "awaiting-result";
    try {
      state.transport.emit(SOCKET_EVENTS.displayRestartDecision, {
        ...op.correlation,
        decision: "allowed",
        reason: null,
      });
    } catch {
      // The decision may or may not have been handed off: never claim
      // non-execution after a possibly delivered allowance.
      this.#settle(state, op, {
        status: "transport-error",
        commandSequence: op.correlation.commandSequence,
      });
    }
  }

  handleResult(connectionKey: string, ...args: unknown[]): void {
    const state = this.#connections.get(connectionKey);
    if (state === undefined || args.length !== 1) return;
    const op = state.active;
    if (op === undefined || op.settled) return;
    const parsed = parseDisplayRestartResult(args[0]);
    if (!parsed.success || !sameCorrelation(parsed.value, op.correlation)) return;
    if (this.#now() - op.sentAt >= RESTART_OVERALL_TIMEOUT_MS) return;
    const message = parsed.value;
    if (message.outcome === "started") {
      // Success is only believable after our own allowance was issued.
      if (op.phase !== "awaiting-result") return;
      this.#settle(state, op, {
        status: "started",
        commandSequence: op.correlation.commandSequence,
      });
      return;
    }
    // A refusal may legitimately arrive before any confirm as well.
    this.#settle(state, op, {
      status: "rejected",
      reason: message.reason as DisplayRestartRejectReason,
      commandSequence: op.correlation.commandSequence,
    });
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const [key, state] of [...this.#connections]) {
      this.#connections.delete(key);
      if (state.active !== undefined) {
        this.#settle(state, state.active, {
          status: "disconnected",
          commandSequence: state.active.correlation.commandSequence,
        });
      }
    }
  }

  /**
   * Full target re-check shared by the offer and the decision. Purely
   * read-only: a refusal here never consumes a sequence number and never
   * extends the rate interval.
   */
  #validate(
    state: ConnectionState,
    connectionKey: string,
    expected: Omit<DisplayRestartCorrelation, "commandSequence">,
  ): TargetVerdict {
    let admitted = false;
    try {
      admitted = state.transport.canParticipate() === true;
    } catch {
      admitted = false;
    }
    if (!admitted) return { ok: false, outcome: { status: "disconnected" } };

    // Delivery can lag behind the service or roll back after a failed emit.
    const current = this.#currentState();
    if (
      current.status !== "ready" ||
      current.streamId !== expected.streamId ||
      current.sequence !== expected.displaySequence
    ) {
      return { ok: false, outcome: { status: "rejected", reason: "stale-state" } };
    }
    const target = this.#diagnostics.getRestartTarget(connectionKey, expected.instanceId);
    if (target === undefined || target.destroyed) {
      return { ok: false, outcome: { status: "disconnected" } };
    }
    if (
      target.pair === undefined ||
      target.pair.streamId !== expected.streamId ||
      target.pair.displaySequence !== expected.displaySequence ||
      target.pairStatus !== "ready"
    ) {
      return { ok: false, outcome: { status: "rejected", reason: "stale-state" } };
    }
    if (target.status !== "ready") {
      return { ok: false, outcome: { status: "rejected", reason: "diagnostics-not-ready" } };
    }
    if (target.visibleType === undefined) {
      return { ok: false, outcome: { status: "rejected", reason: "instance-not-visible" } };
    }
    if (target.record === undefined || target.record.type !== target.visibleType) {
      return { ok: false, outcome: { status: "rejected", reason: "instance-not-found" } };
    }
    if (target.record.state !== "active" && target.record.state !== "error") {
      return { ok: false, outcome: { status: "rejected", reason: "unsupported-state" } };
    }
    return { ok: true, target };
  }

  #armTimer(state: ConnectionState, op: Operation): void {
    if (op.timer !== undefined) {
      try {
        this.#clearTimeout(op.timer);
      } catch {
        /* The settled/identity checks in the callback stay authoritative. */
      }
      op.timer = undefined;
    }
    const remaining = RESTART_OVERALL_TIMEOUT_MS - (this.#now() - op.sentAt);
    if (remaining <= 0) {
      this.#settle(state, op, {
        status: "timeout",
        commandSequence: op.correlation.commandSequence,
      });
      return;
    }
    op.timer = this.#setTimeout(() => {
      if (op.settled || state.active !== op) return;
      op.timer = undefined;
      if (this.#now() - op.sentAt >= RESTART_OVERALL_TIMEOUT_MS) {
        this.#settle(state, op, {
          status: "timeout",
          commandSequence: op.correlation.commandSequence,
        });
      } else {
        // The callback fired early (or the clock moved): re-arm for the
        // true remainder instead of honouring a shortened deadline.
        this.#armTimer(state, op);
      }
    }, remaining);
  }

  /** Exactly-once completion: clear timer and slot, then resolve. */
  #settle(state: ConnectionState, op: Operation | undefined, outcome: DisplayRestartOutcome): void {
    if (op === undefined || op.settled) return;
    op.settled = true;
    if (op.timer !== undefined) {
      try {
        this.#clearTimeout(op.timer);
      } catch {
        /* The settled check in the timer callback stays authoritative. */
      }
      op.timer = undefined;
    }
    // Only the operation slot is freed; the connection entry (numbering
    // and the rate interval) deliberately survives settlement.
    if (state.active === op) state.active = undefined;
    op.resolve(outcome);
  }
}

export function createDisplayCommands(
  diagnostics: DisplayDiagnosticsStore,
  dependencies: DisplayCommandsDependencies,
): DisplayCommands {
  return new CommandsImpl(diagnostics, dependencies);
}

/** Minimal socket surface for wiring command handlers (see diagnosticsAttach). */
export interface CommandsSocketLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  emit(event: string, payload: unknown): void;
  readonly connected: boolean;
}

/**
 * Registers one admitted Display socket and binds its confirm/result
 * handlers to its own connection key. Cleanup is idempotent, removes
 * exactly its listeners and unregisters the connection — any pending
 * command settles as `disconnected`, never carried over.
 */
export function attachDisplayCommands(
  socket: CommandsSocketLike,
  commands: DisplayCommands,
  connectionKey: string,
  canParticipate: () => boolean,
): () => void {
  commands.registerConnection(connectionKey, {
    emit: (event, payload) => socket.emit(event, payload),
    canParticipate,
  });
  const onConfirm = (...args: unknown[]): void => commands.handleConfirm(connectionKey, ...args);
  const onResult = (...args: unknown[]): void => commands.handleResult(connectionKey, ...args);
  const onDisconnect = (): void => cleanup();
  socket.on(SOCKET_EVENTS.displayRestartConfirm, onConfirm);
  socket.on(SOCKET_EVENTS.displayRestartResult, onResult);
  socket.on("disconnect", onDisconnect);

  let cleaned = false;
  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    socket.off(SOCKET_EVENTS.displayRestartConfirm, onConfirm);
    socket.off(SOCKET_EVENTS.displayRestartResult, onResult);
    socket.off("disconnect", onDisconnect);
    commands.unregisterConnection(connectionKey);
  }
  return cleanup;
}
