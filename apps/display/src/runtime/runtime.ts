/**
 * Internal Display Runtime for built-in widget instances (MC-003D, D4/D8).
 *
 * This is an internal module of the Display application, not a public SDK:
 * built-in widgets are authored in-tree and receive only the contracts in
 * `contracts.ts`. The Runtime owns instance lifecycle:
 *
 * - one independent record per visible instance UUID; two instances of the
 *   same type run side by side with separate DOM, signal, timers and health;
 * - a record exists only while the instance is shown. Removal and Runtime
 *   shutdown release every resource and drop the record, so a later show of
 *   the same UUID creates a fresh instance;
 * - before any asynchronous loader call the input is snapshotted and
 *   validated (`resolveSettings`); only known fields with defaults reach a
 *   widget, as a frozen copy. Unknown stored keys stay with the caller;
 * - each generation is guarded by a counter plus record identity, so a late
 *   loader settlement after removal, type change, UUID reuse or shutdown
 *   can neither mount nor resurrect an instance, and rejections are always
 *   handled;
 * - lifecycle failures are contained per instance: the failing instance is
 *   torn down into `error` (or `unavailable` when it never became runnable)
 *   while neighbours keep working. Diagnostics are safe codes only — never
 *   settings values, exception text or external data.
 *
 * Automatic local recovery (MC-003H1, D8): a lifecycle failure
 * (loader/mount/update/resize/handler) tears the instance into `error` and
 * schedules at most three automatic restarts after 5s, 30s and 120s. The
 * primary start is free and an attempt is only spent when a scheduled retry
 * actually starts. The budget resets after 10 minutes of continuous
 * `active` time (measured monotonically), on a change of the instance's own
 * resolved settings, or on a type change; size/host/locale/timeZone changes
 * alone do not reset it. Re-upserting an identical input never accelerates,
 * delays or duplicates a pending retry, and `unavailable` instances are
 * never auto-retried. The pending retry is owned by the Runtime record (not
 * by the failed generation's context timers), survives that generation's
 * teardown, and is cancelled by removal, hiding, page change, type/input
 * replacement, `unavailable`, or Runtime shutdown. Health delivery over
 * Socket.IO and manual restarts belong to later MC-003H stages.
 *
 * Local diagnostics (MC-003H2, D2/D5): `getDiagnosticsSnapshot()` returns a
 * frozen eight-field record per shown instance (unknown types keep the type
 * from the input) and `subscribeDiagnostics(listener)` delivers coalesced
 * `queueMicrotask` packages (`upserted`/`removed` per UUID) after each
 * synchronous operation. Health causes are normalized against the shared
 * health dictionary and stored apart from runtime failure codes; `getState`
 * keeps its previous shape. Diagnostics are in-memory only and never gate
 * lifecycle: a broken listener cannot disturb widgets or other listeners.
 *
 * Example:
 *
 * ```ts
 * const runtime = createWidgetRuntime();
 * runtime.upsert({
 *   instanceId: instance.id,
 *   type: instance.type,
 *   settingsVersion: instance.settingsVersion,
 *   settings: instance.settings,
 *   locale: device.language,
 *   timeZone: device.timeZone,
 *   size: { width: place.width, height: place.height },
 *   host: hostElement,
 * });
 * runtime.getState(instance.id); // loading until the loader settles
 * runtime.remove(instance.id); // hide / leave page / delete
 * runtime.destroy(); // Display shutdown
 * ```
 */
import {
  builtinWidgetRegistry,
  isWidgetHealthDiagnosticCode,
  resolveSettings,
  type BuiltinWidgetRegistry,
  type WidgetHealthDiagnosticCode,
  type WidgetRuntimeDiagnosticCode,
} from "@miroli/shared";
import { getBuiltinWidgetLoader, type BuiltinWidgetLoader } from "../generated/widgetLoaders";
import type {
  DeepReadonly,
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetHealth,
  WidgetLogger,
  WidgetSize,
  WidgetTimers,
} from "./contracts";

type SettingsSnapshot = { readonly [key: string]: boolean | number | string };

export type WidgetLifecycleState =
  "idle" | "loading" | "mounting" | "active" | "destroying" | "error" | "unavailable";

export type WidgetHealthState = "ok" | "warning" | "error";

/** Snapshot of one instance as reported by {@link WidgetRuntime.getState}. */
export interface WidgetRuntimeInstanceState {
  readonly instanceId: string;
  readonly state: WidgetLifecycleState;
  readonly health: WidgetHealthState;
  /** Safe diagnostic code for `unavailable`/`error` states; no details. */
  readonly code?: string;
}

/** Publishable lifecycle states of a {@link WidgetDiagnostic} (MC-003H2). */
export type WidgetDiagnosticState = "loading" | "active" | "error" | "unavailable";

/**
 * One local diagnostic record (MC-003H2, D2/D5): exactly eight fields, absent
 * values explicitly `null`. Built separately from `getState`; the runtime
 * failure code and the widget health cause live in the same `code` field here
 * but never mix — an `error`/`unavailable` record carries the runtime code,
 * an `active` record with `warning`/`error` health carries the health code.
 */
export interface WidgetDiagnostic {
  readonly instanceId: string;
  readonly type: string;
  readonly state: WidgetDiagnosticState;
  readonly health: WidgetHealthState | null;
  readonly code: WidgetRuntimeDiagnosticCode | WidgetHealthDiagnosticCode | null;
  /** Number (1–3) of the pending automatic restart, or `null`. */
  readonly retryAttempt: number | null;
  /** Planned start of the pending restart (UTC ISO 8601), or `null`. */
  readonly retryAt: string | null;
  /** UTC ISO 8601 time of the last meaningful change of this record. */
  readonly stateChangedAt: string;
}

/**
 * One coalesced diagnostics delivery (MC-003H2, D4): per UUID at most one
 * upserted record xor one removal, never both, never empty.
 */
export interface WidgetDiagnosticsChange {
  readonly upserted: readonly WidgetDiagnostic[];
  readonly removed: readonly string[];
}

/** One visible widget instance, fully selected by the caller. */
export interface WidgetRuntimeInstanceInput {
  readonly instanceId: string;
  readonly type: string;
  readonly settingsVersion: number;
  /** Stored settings object; read once synchronously, never written back. */
  readonly settings: unknown;
  readonly locale: string;
  readonly timeZone: string;
  /** Available logical size of the host; ignored in `scale` mode. */
  readonly size: WidgetSize;
  /** Caller-owned element the Runtime mounts its own node into. */
  readonly host: HTMLElement;
}

export interface WidgetRuntimeDependencies {
  /** Type registry; defaults to the generated built-in registry. */
  readonly registry?: Pick<BuiltinWidgetRegistry, "get">;
  /** Lazy code loader lookup; defaults to the generated loaders. */
  readonly getLoader?: (type: string) => BuiltinWidgetLoader | undefined;
  /** Root logger receiving safe diagnostic codes only. Defaults to no-op. */
  readonly logger?: WidgetLogger;
}

export interface WidgetRuntime {
  /** Create the instance or apply the latest input to it. */
  upsert(input: WidgetRuntimeInstanceInput): void;
  /** Remove the instance by UUID; safe to call repeatedly. */
  remove(instanceId: string): void;
  /**
   * Manual targeted restart (MC-003H4): started a fresh generation for an
   * existing `active` (any health) or `error` (any remaining budget)
   * record, free of charge and with the automatic-recovery budget reset.
   * Returns true only when the new load actually started; every other
   * state — and any refusal before the start — changes nothing.
   */
  restartInstance(instanceId: string): boolean;
  /** Current in-memory state, or `undefined` when not shown. */
  getState(instanceId: string): WidgetRuntimeInstanceState | undefined;
  /**
   * Synchronous current diagnostics snapshot of every shown instance
   * (MC-003H2): one frozen record per UUID in `loading`/`active`/`error`/
   * `unavailable`; empty after `destroy()`. Reading it changes nothing.
   */
  getDiagnosticsSnapshot(): readonly WidgetDiagnostic[];
  /**
   * Subscribe to further diagnostics changes (MC-003H2). Delivery is
   * coalesced into one microtask package per batch; subscribing implies no
   * initial package — take {@link getDiagnosticsSnapshot} first. The
   * returned unsubscribe is idempotent and effective until actual delivery.
   */
  subscribeDiagnostics(listener: (change: WidgetDiagnosticsChange) => void): () => void;
  /** Tear down every instance; the Runtime cannot be reused afterwards. */
  destroy(): void;
}

const CODE_TYPE_UNAVAILABLE: WidgetRuntimeDiagnosticCode = "widget-type-unavailable";
const CODE_LOADER_UNAVAILABLE: WidgetRuntimeDiagnosticCode = "widget-loader-unavailable";
const CODE_VERSION_MISMATCH: WidgetRuntimeDiagnosticCode = "widget-settings-version-mismatch";
const CODE_SETTINGS_INVALID: WidgetRuntimeDiagnosticCode = "widget-settings-invalid";
const CODE_LOAD_FAILED: WidgetRuntimeDiagnosticCode = "widget-load-failed";
const CODE_MOUNT_FAILED: WidgetRuntimeDiagnosticCode = "widget-mount-failed";
const CODE_UPDATE_FAILED: WidgetRuntimeDiagnosticCode = "widget-update-failed";
const CODE_RESIZE_FAILED: WidgetRuntimeDiagnosticCode = "widget-resize-failed";
const CODE_HANDLER_FAILED: WidgetRuntimeDiagnosticCode = "widget-handler-failed";
const CODE_DESTROY_FAILED: WidgetRuntimeDiagnosticCode = "widget-destroy-failed";

/** Automatic recovery delays (H1/D8): at most three automatic restarts. */
const RECOVERY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];
/** Continuous `active` time that restores a full recovery budget. */
const STABILITY_RESET_MS = 600_000;

const NOOP_LOGGER: WidgetLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** Validated input that still needs a (possibly pending) load to run. */
interface EffectiveInput {
  readonly type: string;
  readonly settingsVersion: number;
  readonly settings: SettingsSnapshot;
  readonly locale: string;
  readonly timeZone: string;
  readonly size: WidgetSize;
  readonly host: HTMLElement;
}

type TimeoutId = ReturnType<typeof setTimeout>;
type IntervalId = ReturnType<typeof setInterval>;
type FrameId = ReturnType<typeof requestAnimationFrame>;

/** Resources owned by one mounted generation; stale references stay inert. */
interface GenerationScope {
  active: boolean;
  readonly abortController: AbortController;
  readonly timeouts: Set<TimeoutId>;
  readonly intervals: Set<IntervalId>;
  timers: WidgetTimers;
  logger: WidgetLogger;
  health: WidgetHealth;
}

interface InstanceRecord {
  readonly id: string;
  state: WidgetLifecycleState;
  health: WidgetHealthState;
  code: string | undefined;
  /** Bumped on every teardown/recreate so late async work is discarded. */
  generation: number;
  /** Latest validated input (pending while loading, applied while active). */
  effective: EffectiveInput | undefined;
  /** Input whose run failed; an identical re-upsert must not retry. */
  failedEffective: EffectiveInput | undefined;
  scope: GenerationScope | undefined;
  controller: WidgetController<never> | undefined;
  definition: WidgetDefinition<never> | undefined;
  wrapper: HTMLElement | undefined;
  container: HTMLElement | undefined;
  lastNotifiedSize: WidgetSize | undefined;
  frameId: FrameId | undefined;
  pendingResizeSize: WidgetSize | undefined;
  /** Monotonic start of the current continuous `active` period, if any. */
  activeSince: number | undefined;
  /** Automatic restarts actually started within the current budget. */
  autoAttemptsUsed: number;
  /** Last resolved own settings/type the budget is accounted against. */
  budgetType: string | undefined;
  budgetSettings: SettingsSnapshot | undefined;
  /** The single pending automatic-recovery wait for this record, if any. */
  retryTimer: TimeoutId | undefined;
  retryToken: { readonly generation: number } | undefined;
  retryEffective: EffectiveInput | undefined;
  /** Type exactly as given to the latest `upsert`, even without `effective`. */
  diagType: string;
  /** Normalized health cause, kept apart from the runtime failure `code`. */
  healthCode: WidgetHealthDiagnosticCode | null;
  /** Pending restart number (1–3) backing the H1 wait, or `null`. */
  retryAttempt: number | null;
  /** Planned start of the pending restart (UTC ISO 8601), or `null`. */
  retryAt: string | null;
  /** Last published diagnostic projection; `null` while not publishable. */
  diag: WidgetDiagnostic | null;
}

function cloneSize(size: WidgetSize): WidgetSize {
  return Object.freeze({ width: size.width, height: size.height });
}

function sameSize(a: WidgetSize, b: WidgetSize): boolean {
  return Object.is(a.width, b.width) && Object.is(a.height, b.height);
}

function sameSettings(a: SettingsSnapshot, b: SettingsSnapshot): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

/** Effective equality; unknown stored keys never reach this comparison. */
function sameEffective(a: EffectiveInput, b: EffectiveInput, ignoreSize = false): boolean {
  return (
    a.type === b.type &&
    a.settingsVersion === b.settingsVersion &&
    a.locale === b.locale &&
    a.timeZone === b.timeZone &&
    a.host === b.host &&
    sameSettings(a.settings, b.settings) &&
    (ignoreSize || sameSize(a.size, b.size))
  );
}

/** Settings/locale/timeZone changed (size alone is a resize, not an update). */
function sameContent(a: EffectiveInput, b: EffectiveInput): boolean {
  return sameEffective(a, b, true);
}

function isUsableSize(size: WidgetSize): boolean {
  return (
    typeof size?.width === "number" &&
    typeof size?.height === "number" &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  );
}

export function createWidgetRuntime(dependencies: WidgetRuntimeDependencies = {}): WidgetRuntime {
  const registry = dependencies.registry ?? builtinWidgetRegistry;
  const getLoader = dependencies.getLoader ?? getBuiltinWidgetLoader;
  const rootLogger = dependencies.logger ?? NOOP_LOGGER;

  const records = new Map<string, InstanceRecord>();
  let destroyed = false;

  // --- Local diagnostics (MC-003H2, D2/D4/D5). ---------------------------
  // Each subscriber owns the projection it has already been told about;
  // a delivery is the diff of the changed UUIDs against that baseline, so
  // subscribe+snapshot in one stack, coalescing and fictitious removals are
  // handled by construction. Delivery runs in a single queued microtask.
  interface DiagnosticsListenerEntry {
    readonly listener: (change: WidgetDiagnosticsChange) => void;
    known: Map<string, WidgetDiagnostic>;
  }
  const diagnosticsListeners = new Set<DiagnosticsListenerEntry>();
  const diagnosticsDirty = new Set<string>();
  let diagnosticsDeliveryScheduled = false;
  let diagnosticsDeliveryToken = 0;

  function normalizeHealthCode(
    level: "warning" | "error",
    raw: unknown,
  ): WidgetHealthDiagnosticCode {
    // Exact dictionary match only; the rejected value is never kept or logged.
    if (isWidgetHealthDiagnosticCode(raw)) return raw;
    return level === "warning" ? "widget-warning" : "widget-error";
  }

  interface DiagnosticCore {
    readonly type: string;
    readonly state: WidgetDiagnosticState;
    readonly health: WidgetHealthState | null;
    readonly code: WidgetRuntimeDiagnosticCode | WidgetHealthDiagnosticCode | null;
    readonly retryAttempt: number | null;
    readonly retryAt: string | null;
  }

  function diagnosticCore(record: InstanceRecord): DiagnosticCore | null {
    switch (record.state) {
      case "loading":
        return {
          type: record.diagType,
          state: "loading",
          health: null,
          code: null,
          retryAttempt: null,
          retryAt: null,
        };
      case "active": {
        const health = record.health;
        return {
          type: record.diagType,
          state: "active",
          health,
          code:
            health === "ok"
              ? null
              : isWidgetHealthDiagnosticCode(record.healthCode)
                ? record.healthCode
                : health === "warning"
                  ? "widget-warning"
                  : "widget-error",
          retryAttempt: null,
          retryAt: null,
        };
      }
      case "error":
        return {
          type: record.diagType,
          state: "error",
          health: null,
          code: (record.code as WidgetRuntimeDiagnosticCode | undefined) ?? CODE_LOAD_FAILED,
          retryAttempt: record.retryAttempt,
          retryAt: record.retryAt,
        };
      case "unavailable":
        return {
          type: record.diagType,
          state: "unavailable",
          health: null,
          code: (record.code as WidgetRuntimeDiagnosticCode | undefined) ?? CODE_TYPE_UNAVAILABLE,
          retryAttempt: null,
          retryAt: null,
        };
      default:
        // idle/mounting/destroying are never published.
        return null;
    }
  }

  /**
   * Re-project one record. A semantically identical projection keeps its
   * object (and `stateChangedAt`); a meaningful change is stamped once with
   * the current system time. Returns the current record or `null`.
   */
  function refreshDiagnostic(record: InstanceRecord): WidgetDiagnostic | null {
    if (destroyed || records.get(record.id) !== record) return null;
    const core = diagnosticCore(record);
    if (core === null) {
      record.diag = null;
      return null;
    }
    const previous = record.diag;
    if (
      previous !== null &&
      previous.type === core.type &&
      previous.state === core.state &&
      previous.health === core.health &&
      previous.code === core.code &&
      previous.retryAttempt === core.retryAttempt &&
      previous.retryAt === core.retryAt
    ) {
      return previous;
    }
    const diagnostic: WidgetDiagnostic = Object.freeze({
      instanceId: record.id,
      type: core.type,
      state: core.state,
      health: core.health,
      code: core.code,
      retryAttempt: core.retryAttempt,
      retryAt: core.retryAt,
      stateChangedAt: new Date().toISOString(),
    });
    record.diag = diagnostic;
    return diagnostic;
  }

  /** Publish a changed projection into the pending batch (no-op if same). */
  function syncDiagnostic(record: InstanceRecord): void {
    if (destroyed || records.get(record.id) !== record) return;
    const previous = record.diag;
    const current = refreshDiagnostic(record);
    if (current !== previous) {
      diagnosticsDirty.add(record.id);
      scheduleDiagnosticsDelivery();
    }
  }

  function currentDiagnosticsSnapshot(): Map<string, WidgetDiagnostic> {
    const snapshot = new Map<string, WidgetDiagnostic>();
    if (destroyed) return snapshot;
    for (const record of records.values()) {
      // Reading must not commit a change before syncDiagnostic marks it dirty,
      // or erase a previously announced loading record during mount.
      if (record.state === "idle" || record.state === "mounting" || record.state === "destroying")
        continue;
      const diagnostic = record.diag;
      if (diagnostic !== null) snapshot.set(record.id, diagnostic);
    }
    return snapshot;
  }

  function scheduleDiagnosticsDelivery(): void {
    if (destroyed || diagnosticsDeliveryScheduled) return;
    diagnosticsDeliveryScheduled = true;
    const token = diagnosticsDeliveryToken;
    queueMicrotask(() => {
      diagnosticsDeliveryScheduled = false;
      if (destroyed || token !== diagnosticsDeliveryToken) return;
      deliverDiagnostics();
    });
  }

  function deliverDiagnostics(): void {
    if (destroyed || diagnosticsDirty.size === 0) return;
    const changedIds = [...diagnosticsDirty];
    diagnosticsDirty.clear();
    const snapshot = currentDiagnosticsSnapshot();
    for (const entry of [...diagnosticsListeners]) {
      if (!diagnosticsListeners.has(entry)) continue; // unsubscribed mid-delivery
      const upserted: WidgetDiagnostic[] = [];
      const removed: string[] = [];
      for (const id of changedIds) {
        const current = snapshot.get(id);
        const known = entry.known.get(id);
        if (current !== undefined) {
          if (current !== known) upserted.push(current);
        } else if (known !== undefined) {
          removed.push(id);
        }
      }
      if (upserted.length === 0 && removed.length === 0) continue;
      // Update the baseline before invoking: listener re-entry then diffs
      // against exactly what this package announced.
      for (const diagnostic of upserted) entry.known.set(diagnostic.instanceId, diagnostic);
      for (const id of removed) entry.known.delete(id);
      const change: WidgetDiagnosticsChange = Object.freeze({
        upserted: Object.freeze(upserted),
        removed: Object.freeze(removed),
      });
      try {
        const result: unknown = entry.listener(change);
        if (result !== undefined) void Promise.resolve(result).catch(() => {});
      } catch {
        // One listener must never break the Runtime or other listeners.
      }
      if (destroyed) return;
    }
    // Changes made from inside listeners arrive as a separate package.
    if (diagnosticsDirty.size > 0) scheduleDiagnosticsDelivery();
  }

  function logError(code: string): void {
    invoke(
      () => rootLogger.error(code),
      () => {},
    );
  }

  function isCurrentGeneration(record: InstanceRecord, generation: number): boolean {
    return !destroyed && records.get(record.id) === record && record.generation === generation;
  }

  /** Monotonic clock for stability measurement; system-clock jumps must not count. */
  function monotonicNow(): number {
    try {
      const perf = globalThis.performance;
      if (perf !== undefined && typeof perf.now === "function") return perf.now();
    } catch {
      // Fall through to the wall clock only if performance is unavailable.
    }
    return Date.now();
  }

  /**
   * Cancel the pending automatic recovery, if any. When a token is given,
   * only that exact wait may be cancelled: a stale callback (even invoked
   * manually after `clearTimeout`) can neither remove a newer timer nor
   * start an instance. Cancelling never spends budget.
   */
  function cancelRecovery(record: InstanceRecord, token?: { readonly generation: number }): void {
    if (token !== undefined && record.retryToken !== token) return;
    if (record.retryTimer !== undefined) {
      try {
        globalThis.clearTimeout(record.retryTimer);
      } catch {
        // Best-effort; the token check in the callback is authoritative.
      }
    }
    record.retryTimer = undefined;
    record.retryToken = undefined;
    record.retryEffective = undefined;
    record.retryAttempt = null;
    record.retryAt = null;
  }

  /**
   * Schedule the single pending automatic restart for an instance in
   * `error`, if budget remains. The wait is owned by the record — not by
   * the failed generation's `context.timers` — so it survives that
   * generation's teardown while staying cancellable on replacement/removal.
   * The snapshot is independent of the caller and of the failed generation.
   */
  function scheduleRecovery(record: InstanceRecord): void {
    if (destroyed || records.get(record.id) !== record) return;
    if (record.state !== "error" || record.failedEffective === undefined) return;
    if (record.retryToken !== undefined) return; // one pending wait at most
    if (record.autoAttemptsUsed >= RECOVERY_DELAYS_MS.length) return;
    const delay = RECOVERY_DELAYS_MS[record.autoAttemptsUsed] as number;
    const failed = record.failedEffective;
    const snapshot: EffectiveInput = {
      type: failed.type,
      settingsVersion: failed.settingsVersion,
      settings: Object.freeze({ ...failed.settings }),
      locale: failed.locale,
      timeZone: failed.timeZone,
      size: cloneSize(failed.size),
      host: failed.host,
    };
    const token = { generation: record.generation };
    record.retryToken = token;
    record.retryEffective = snapshot;
    // The pending attempt number and its planned start are fixed once, from
    // the same delay the H1 timer uses — never recomputed on read, and the
    // spent attempt is only counted when this wait actually starts.
    record.retryAttempt = record.autoAttemptsUsed + 1;
    record.retryAt = new Date(Date.now() + delay).toISOString();
    record.retryTimer = globalThis.setTimeout(() => {
      if (record.retryToken !== token) return; // stale wait: never touch the newer one
      record.retryTimer = undefined;
      record.retryToken = undefined;
      record.retryEffective = undefined;
      if (destroyed || records.get(record.id) !== record) return;
      if (record.state !== "error" || record.generation !== token.generation) return;
      // The attempt is spent only now, at its actual start. A late timer
      // fires once; the next wait is measured from that attempt's failure.
      record.autoAttemptsUsed += 1;
      startFresh(record, snapshot);
      syncDiagnostic(record);
    }, delay);
  }

  // A void callback can still be an async function in TypeScript. Observe its
  // rejection without awaiting it or delaying synchronous lifecycle work.
  function invoke(callback: () => void, onFailure: () => void): void {
    try {
      const result: unknown = callback();
      if (result !== undefined) void Promise.resolve(result).catch(onFailure);
    } catch {
      onFailure();
    }
  }

  function releaseController(controller: WidgetController<never> | undefined): void {
    invoke(
      () => controller?.destroy?.(),
      () => logError(CODE_DESTROY_FAILED),
    );
  }

  function createScope(record: InstanceRecord, generation: number): GenerationScope {
    const scope: GenerationScope = {
      active: true,
      abortController: new AbortController(),
      timeouts: new Set(),
      intervals: new Set(),
      timers: undefined as unknown as WidgetTimers,
      logger: undefined as unknown as WidgetLogger,
      health: undefined as unknown as WidgetHealth,
    };
    const isCurrent = (): boolean => scope.active && isCurrentGeneration(record, generation);
    const handlerFailed = () => failInstance(record, generation, CODE_HANDLER_FAILED);

    scope.timers = {
      setTimeout(handler, delay) {
        if (!isCurrent()) return 0 as unknown as TimeoutId;
        const id = globalThis.setTimeout(() => {
          scope.timeouts.delete(id);
          if (!isCurrent()) return;
          invoke(handler, handlerFailed);
        }, delay);
        scope.timeouts.add(id);
        return id;
      },
      clearTimeout(id) {
        // Only a timeout registered by this still-current generation may be
        // cancelled; foreign/repeated/stale identifiers are safe no-ops and
        // never touch another instance's accounting.
        if (!isCurrent() || !scope.timeouts.has(id)) return;
        scope.timeouts.delete(id);
        try {
          globalThis.clearTimeout(id);
        } catch {
          // Best-effort cancellation; the handler re-checks the generation.
        }
      },
      setInterval(handler, delay) {
        if (!isCurrent()) return 0 as unknown as IntervalId;
        const id = globalThis.setInterval(() => {
          if (!isCurrent()) return;
          invoke(handler, handlerFailed);
        }, delay);
        scope.intervals.add(id);
        return id;
      },
    };

    const forward = (level: "debug" | "info" | "warn" | "error") => (): void => {
      if (!isCurrent()) return;
      try {
        // Never forward free-form widget text, even if it looks like a code.
        rootLogger[level](`widget-${level}`);
      } catch {
        // Logger failures are contained like widget failures would be hidden.
      }
    };
    scope.logger = {
      debug: forward("debug"),
      info: forward("info"),
      warn: forward("warn"),
      error: forward("error"),
    };

    scope.health = {
      setOk() {
        if (!isCurrent()) return;
        record.health = "ok";
        record.healthCode = null;
        syncDiagnostic(record);
      },
      setWarning(code: string) {
        if (!isCurrent()) return;
        record.health = "warning";
        record.healthCode = normalizeHealthCode("warning", code);
        syncDiagnostic(record);
      },
      setError(code: string) {
        if (!isCurrent()) return;
        // Health alone never restarts or tears down the instance.
        record.health = "error";
        record.healthCode = normalizeHealthCode("error", code);
        syncDiagnostic(record);
      },
    };
    return scope;
  }

  function buildContext(
    record: InstanceRecord,
    effective: EffectiveInput,
    scope: GenerationScope,
  ): WidgetContext<never> {
    return Object.freeze({
      instanceId: record.id,
      type: effective.type,
      container: record.container as HTMLElement,
      settings: Object.freeze({ ...effective.settings }) as DeepReadonly<never>,
      locale: effective.locale,
      timeZone: effective.timeZone,
      size: cloneSize(effective.size),
      signal: scope.abortController.signal,
      logger: scope.logger,
      timers: scope.timers,
      health: scope.health,
    });
  }

  function cancelFrame(record: InstanceRecord): void {
    if (record.frameId !== undefined) {
      try {
        globalThis.cancelAnimationFrame(record.frameId);
      } catch {
        // Cancellation is best-effort; the generation guard is authoritative.
      }
      record.frameId = undefined;
    }
    record.pendingResizeSize = undefined;
  }

  /**
   * Invalidate the current generation, then release its resources in the
   * D8 order: mark inactive, abort, cancel timers/frames, destroy once,
   * and always drop the owned DOM node and references.
   */
  function teardownGeneration(record: InstanceRecord): boolean {
    // A clean remount can also end a stable run. Credit it before clearing
    // activeSince, without adding time from separate generations or cleanup.
    if (
      record.activeSince !== undefined &&
      monotonicNow() - record.activeSince >= STABILITY_RESET_MS
    ) {
      record.autoAttemptsUsed = 0;
    }
    const generation = ++record.generation;
    record.state = "destroying";
    const scope = record.scope;
    const controller = record.controller;
    const wrapper = record.wrapper;
    record.scope = undefined;
    record.controller = undefined;
    record.definition = undefined;
    record.effective = undefined;
    record.failedEffective = undefined;
    record.wrapper = undefined;
    record.container = undefined;
    record.lastNotifiedSize = undefined;
    record.activeSince = undefined;
    // Any pending recovery belongs to the previous wait/input, not to this
    // generation; a failure handler schedules a fresh one after teardown.
    cancelRecovery(record);
    cancelFrame(record);

    if (scope !== undefined) {
      scope.active = false;
      try {
        scope.abortController.abort();
      } catch {
        // Abort signalling must not block guaranteed cleanup.
      }
      for (const id of scope.timeouts) {
        try {
          globalThis.clearTimeout(id);
        } catch {
          // Best-effort cancellation; handlers re-check the generation.
        }
      }
      scope.timeouts.clear();
      for (const id of scope.intervals) {
        try {
          globalThis.clearInterval(id);
        } catch {
          // Best-effort cancellation; handlers re-check the generation.
        }
      }
      scope.intervals.clear();
    }

    releaseController(controller);

    try {
      wrapper?.remove();
    } catch {
      // DOM release is guaranteed on our side regardless of host behaviour.
    }
    // abort, destroy and DOM callbacks can synchronously replace this record.
    // Only the operation that still owns it may publish the next state.
    return isCurrentGeneration(record, generation);
  }

  /**
   * Transition a record to `error`: teardown plus a safe code, no details.
   * Afterwards schedule the next automatic restart if budget remains. A
   * `destroy` failure during teardown only logs; it neither starts nor
   * duplicates this wait (the state/generation guards keep failures of one
   * generation single-shot).
   */
  function failInstance(record: InstanceRecord, generation: number, code: string): void {
    if (!isCurrentGeneration(record, generation)) return;
    if (record.state === "error" || record.state === "unavailable") return;
    const failed = record.effective;
    if (!teardownGeneration(record)) return;
    record.failedEffective = failed;
    record.state = "error";
    record.code = code;
    record.health = "error";
    record.healthCode = null;
    // Failure and its scheduled retry publish as one coherent change.
    scheduleRecovery(record);
    syncDiagnostic(record);
    logError(code);
  }

  function markUnavailable(
    record: InstanceRecord,
    code: string,
    attempted: EffectiveInput | undefined,
  ): void {
    if (!teardownGeneration(record)) return;
    record.effective = attempted;
    record.failedEffective = attempted;
    record.state = "unavailable";
    record.code = code;
    record.health = "ok";
    record.healthCode = null;
    syncDiagnostic(record);
    logError(code);
  }

  function scheduleResize(record: InstanceRecord): void {
    const effective = record.effective;
    const scope = record.scope;
    if (effective === undefined || scope === undefined) return;
    record.pendingResizeSize = cloneSize(effective.size);
    if (record.frameId !== undefined) return; // coalesce to the latest size
    const generation = record.generation;
    const requestFrame =
      typeof globalThis.requestAnimationFrame === "function"
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : undefined;
    if (requestFrame === undefined) return;
    record.frameId = requestFrame(() => {
      if (!isCurrentGeneration(record, generation) || record.state !== "active") return;
      record.frameId = undefined;
      const pending = record.pendingResizeSize;
      record.pendingResizeSize = undefined;
      if (pending === undefined) return;
      // Returning to the already-notified size before the frame: no call.
      if (record.lastNotifiedSize !== undefined && sameSize(pending, record.lastNotifiedSize)) {
        return;
      }
      const controller = record.controller;
      record.lastNotifiedSize = pending;
      invoke(
        () => controller?.resize?.(cloneSize(pending)),
        () => failInstance(record, generation, CODE_RESIZE_FAILED),
      );
    });
  }

  function mountLoaded(
    record: InstanceRecord,
    generation: number,
    definition: WidgetDefinition<never>,
    css: string | undefined,
  ): void {
    const effective = record.effective;
    if (effective === undefined) return;
    const doc = effective.host.ownerDocument;
    const wrapper = doc.createElement("div");
    const shadow = wrapper.attachShadow({ mode: "open" });
    if (css !== undefined && css !== "") {
      const style = doc.createElement("style");
      style.textContent = css;
      shadow.append(style);
    }
    const container = doc.createElement("div");
    // Establish the size before mount and initial resize. No external
    // observer needs to retain old shadow roots or rewrite widget styles.
    wrapper.style.width = wrapper.style.height = "100%";
    container.style.width = container.style.height = "100%";
    shadow.append(container);
    effective.host.append(wrapper);

    const scope = createScope(record, generation);
    record.scope = scope;
    record.wrapper = wrapper;
    record.container = container;
    record.definition = definition;
    record.lastNotifiedSize = cloneSize(effective.size);

    record.state = "mounting";
    let mounted: WidgetController<never> | void;
    try {
      mounted = definition.mount(buildContext(record, effective, scope));
    } catch {
      failInstance(record, generation, CODE_MOUNT_FAILED);
      return;
    }
    // A synchronous event during mount may already have removed this instance.
    // Its controller was not yet visible to teardown in that case.
    const controller = mounted !== null && typeof mounted === "object" ? mounted : undefined;
    if (!isCurrentGeneration(record, generation)) {
      releaseController(controller);
      return;
    }
    record.controller = controller;
    record.state = "active";
    // Successful mount ends any recovery wait; stability runs from here.
    // In-place update/resize keep this generation (and its start) intact.
    record.activeSince = monotonicNow();
    record.code = undefined;
    record.failedEffective = undefined;

    // Initial size notification happens in responsive mode only; in scale
    // mode the widget works at the manifest size from the context.
    const manifest = registry.get(effective.type)?.manifest;
    if (manifest?.layout.resizeMode === "responsive") {
      invoke(
        () => controller?.resize?.(cloneSize(effective.size)),
        () => failInstance(record, generation, CODE_RESIZE_FAILED),
      );
    }
    // Health set during mount is captured by this first active projection;
    // a failed initial resize has already published its `error` instead.
    syncDiagnostic(record);
  }

  /** Starts loading a prepared generation; false when no load began. */
  function startLoad(record: InstanceRecord): boolean {
    const effective = record.effective;
    if (effective === undefined) return false;
    const loader = getLoader(effective.type);
    if (loader === undefined) {
      markUnavailable(record, CODE_LOADER_UNAVAILABLE, effective);
      return false;
    }
    const generation = record.generation;
    record.state = "loading";
    record.code = undefined;
    record.health = "ok";
    record.healthCode = null;

    let pending: Promise<{ definition: WidgetDefinition<never>; css: string | undefined }>;
    try {
      pending = loader();
    } catch {
      pending = Promise.reject(new Error("loader-threw"));
    }
    const isStale = (): boolean =>
      destroyed || records.get(record.id) !== record || record.generation !== generation;

    // Handlers are attached immediately: a late rejection after removal or
    // shutdown is always handled and simply discarded.
    pending.then(
      (loaded) => {
        if (isStale() || record.state !== "loading") return;
        try {
          const definition = loaded?.definition;
          if (!definition || typeof definition.mount !== "function") {
            failInstance(record, generation, CODE_LOAD_FAILED);
            return;
          }
          const css = typeof loaded.css === "string" ? loaded.css : undefined;
          if (!isStale()) mountLoaded(record, generation, definition, css);
        } catch {
          failInstance(record, generation, CODE_MOUNT_FAILED);
        }
      },
      () => {
        if (isStale() || record.state !== "loading") return;
        failInstance(record, generation, CODE_LOAD_FAILED);
      },
    );
    syncDiagnostic(record);
    return true;
  }

  function startFresh(record: InstanceRecord, effective: EffectiveInput): boolean {
    if (!teardownGeneration(record)) return false;
    record.effective = effective;
    record.failedEffective = undefined;
    record.code = undefined;
    record.health = "ok";
    return startLoad(record);
  }

  function upsertInstance(input: WidgetRuntimeInstanceInput, instanceId: string): void {
    if (destroyed) return;

    let record = records.get(instanceId);
    if (record === undefined) {
      record = {
        id: instanceId,
        state: "idle",
        health: "ok",
        code: undefined,
        generation: 0,
        effective: undefined,
        failedEffective: undefined,
        scope: undefined,
        controller: undefined,
        definition: undefined,
        wrapper: undefined,
        container: undefined,
        lastNotifiedSize: undefined,
        frameId: undefined,
        pendingResizeSize: undefined,
        activeSince: undefined,
        autoAttemptsUsed: 0,
        budgetType: undefined,
        budgetSettings: undefined,
        retryTimer: undefined,
        retryToken: undefined,
        retryEffective: undefined,
        diagType: "",
        healthCode: null,
        retryAttempt: null,
        retryAt: null,
        diag: null,
      };
      records.set(record.id, record);
    }
    // The input type is the diagnostic type even when validation fails
    // before an `effective` input could be built (unknown type included).
    record.diagType = "";

    // --- Synchronous snapshot before any asynchronous pause. -------------
    let type: string;
    let effective: EffectiveInput;
    try {
      type = input.type;
      if (typeof type !== "string") {
        markUnavailable(record, CODE_TYPE_UNAVAILABLE, undefined);
        return;
      }
      record.diagType = type;
      const entry = registry.get(type);
      if (entry === undefined) {
        markUnavailable(record, CODE_TYPE_UNAVAILABLE, undefined);
        return;
      }
      if (input.settingsVersion !== entry.manifest.settingsVersion) {
        markUnavailable(record, CODE_VERSION_MISMATCH, undefined);
        return;
      }
      if (getLoader(type) === undefined) {
        markUnavailable(record, CODE_LOADER_UNAVAILABLE, undefined);
        return;
      }
      const resolved = resolveSettings(entry.settings, input.settings);
      if (!resolved.success) {
        markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
        return;
      }
      const mode = entry.manifest.layout.resizeMode;
      const size =
        mode === "scale"
          ? {
              width: entry.manifest.layout.defaultWidth,
              height: entry.manifest.layout.defaultHeight,
            }
          : input.size;
      if (mode === "responsive" && !isUsableSize(size)) {
        markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
        return;
      }
      effective = {
        type,
        settingsVersion: entry.manifest.settingsVersion,
        settings: Object.freeze({ ...(resolved.value as SettingsSnapshot) }),
        locale: input.locale,
        timeZone: input.timeZone,
        size: cloneSize(size),
        host: input.host,
      };
    } catch {
      markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
      return;
    }

    const previous = record.effective;

    // --- Recovery budget accounting (Own resolved settings only). -------
    // A change of the instance's own `resolveSettings` result — or of its
    // type — resets the budget immediately, whatever happens next (loading,
    // update, or a failing update on the new settings). Equivalent results
    // (explicit default vs implicit, unknown keys, new references) and
    // size/host/locale/timeZone-only changes never reset it. This compares
    // settings alone, deliberately not `sameContent`/`sameEffective`.
    if (
      record.budgetType !== effective.type ||
      record.budgetSettings === undefined ||
      !sameSettings(record.budgetSettings, effective.settings)
    ) {
      record.autoAttemptsUsed = 0;
    }
    record.budgetType = effective.type;
    record.budgetSettings = effective.settings;

    // --- Identical input after a failure: no immediate retry. -----------
    // It also neither accelerates, delays nor duplicates a pending
    // automatic restart, and after budget exhaustion it starts nothing.
    if (
      (record.state === "error" || record.state === "unavailable") &&
      record.failedEffective !== undefined &&
      sameEffective(record.failedEffective, effective)
    ) {
      return;
    }

    // --- Loading: keep only the latest input, mount with it once. -------
    if (record.state === "mounting" && previous && sameEffective(previous, effective)) return;
    if (record.state === "loading") {
      if (previous !== undefined && sameEffective(previous, effective)) return;
      if (previous !== undefined && previous.type !== effective.type) {
        // The pending load belongs to the old type; discard it.
        startFresh(record, effective);
        return;
      }
      if (previous !== undefined && previous.host !== effective.host) {
        startFresh(record, effective);
        return;
      }
      record.effective = effective;
      return;
    }

    // --- Active instance. -------------------------------------------------
    if (record.state === "active" && previous !== undefined) {
      if (previous.type !== effective.type || previous.host !== effective.host) {
        startFresh(record, effective);
        return;
      }
      if (record.scope === undefined || record.container === undefined) {
        startFresh(record, effective);
        return;
      }
      const sizeChanged = !sameSize(previous.size, effective.size);
      const contentChanged = !sameContent(previous, effective);
      record.effective = effective;
      if (!contentChanged) {
        // Equivalent repeat, or a pure size change handled via resize.
        if (sizeChanged) scheduleResize(record);
        return;
      }
      const controller = record.controller;
      const generation = record.generation;
      const scope = record.scope;
      let update: WidgetController<never>["update"];
      try {
        update = controller?.update;
      } catch {
        failInstance(record, generation, CODE_UPDATE_FAILED);
        return;
      }
      if (!isCurrentGeneration(record, generation)) return;
      if (update !== undefined) {
        invoke(
          () => update.call(controller, buildContext(record, effective, scope)),
          () => failInstance(record, generation, CODE_UPDATE_FAILED),
        );
        if (isCurrentGeneration(record, generation) && sizeChanged) scheduleResize(record);
        return;
      }
      // No update method: recreate only this instance.
      startFresh(record, effective);
      return;
    }

    // Changed input during mount or teardown supersedes the older request.
    startFresh(record, effective);
  }

  function upsert(input: WidgetRuntimeInstanceInput): void {
    if (destroyed || input === null || typeof input !== "object") return;
    let instanceId: string;
    try {
      instanceId = input.instanceId;
    } catch {
      return;
    }
    if (typeof instanceId !== "string") return;
    try {
      upsertInstance(input, instanceId);
    } finally {
      // One boundary sync per operation: intermediate states never publish
      // half-filled records, and re-entrant calls settle on the latest one.
      const record = records.get(instanceId);
      if (record !== undefined) syncDiagnostic(record);
    }
  }

  function remove(instanceId: string): void {
    const record = records.get(instanceId);
    if (record === undefined) return;
    const wasPublished = record.diag !== null;
    records.delete(instanceId);
    record.state = "destroying";
    teardownGeneration(record);
    record.state = "idle";
    record.diag = null;
    if (wasPublished) {
      diagnosticsDirty.add(instanceId);
      scheduleDiagnosticsDelivery();
    }
  }

  function restartInstance(instanceId: string): boolean {
    if (destroyed) return false;
    const record = records.get(instanceId);
    if (record === undefined) return false;
    // Every refusal above the start must leave generation, budget,
    // diagnostics and recovery timers exactly as they were.
    if (record.state !== "active" && record.state !== "error") return false;
    const input = record.state === "active" ? record.effective : record.failedEffective;
    if (input === undefined) return false;

    // Manual restart is free and restores the full automatic budget:
    // cancel the pending H1 wait (its callback is invalidated with the
    // token), spend nothing, and restart stability accounting from the
    // new generation rather than crediting the old run in teardown.
    cancelRecovery(record);
    record.autoAttemptsUsed = 0;
    record.activeSince = undefined;
    record.budgetType = input.type;
    record.budgetSettings = input.settings;

    let started = false;
    try {
      started = startFresh(record, input);
    } catch {
      started = false;
    }
    // A destroy/abort callback may have removed or replaced this record
    // during teardown; startFresh already refused to resurrect it then.
    if (records.get(instanceId) === record && !destroyed) syncDiagnostic(record);
    return started;
  }

  function getState(instanceId: string): WidgetRuntimeInstanceState | undefined {
    const record = records.get(instanceId);
    if (record === undefined) return undefined;
    return Object.freeze({
      instanceId: record.id,
      state: record.state,
      health: record.health,
      ...(record.code !== undefined ? { code: record.code } : {}),
    });
  }

  function getDiagnosticsSnapshot(): readonly WidgetDiagnostic[] {
    return Object.freeze([...currentDiagnosticsSnapshot().values()]);
  }

  function subscribeDiagnostics(listener: (change: WidgetDiagnosticsChange) => void): () => void {
    if (destroyed || typeof listener !== "function") return () => {};
    // Baseline silently: the subscriber reads the snapshot itself, and only
    // changes after this moment are delivered as new.
    const entry: DiagnosticsListenerEntry = {
      listener,
      known: currentDiagnosticsSnapshot(),
    };
    diagnosticsListeners.add(entry);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      diagnosticsListeners.delete(entry);
    };
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    diagnosticsDeliveryToken += 1; // logically cancel the pending delivery
    diagnosticsDeliveryScheduled = false;
    diagnosticsDirty.clear();
    diagnosticsListeners.clear();
    for (const record of [...records.values()]) {
      record.state = "destroying";
      teardownGeneration(record);
      record.diag = null;
    }
    records.clear();
  }

  return {
    upsert,
    remove,
    restartInstance,
    getState,
    getDiagnosticsSnapshot,
    subscribeDiagnostics,
    destroy,
  };
}
