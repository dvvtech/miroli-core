/**
 * Diagnostics publisher of the Display sync client (MC-003H3, H-D7/D8).
 *
 * Publishes the local H2 diagnostics of the page actually applied
 * through Placement over the sync client's current socket: one full
 * snapshot (number 1) for a newly applied pair, then only non-empty H2
 * change packages, a heartbeat with the last number after 30 s of
 * outbound silence, and a fresh full snapshot (next number) on a
 * resync that matches the applied pair. Nothing is queued while
 * disconnected and nothing is replayed after a reconnect — the new
 * connection starts again from an applied page snapshot. Transport
 * failures are isolated from page application.
 */

import {
  SOCKET_EVENTS,
  parseDisplayDiagnosticsResync,
  type DisplayWidgetDiagnostic,
  type DisplayReadyState,
} from "@miroli/shared";
export const DIAGNOSTICS_PUBLISH_HEARTBEAT_MS = 30_000;

/**
 * Structural mirror of the Runtime H2 record/change types. Declared
 * locally so this module stays free of DOM/Runtime imports (the sync
 * directory is also typechecked from the Node server test project).
 */
export interface DisplayDiagnosticsRecord {
  readonly instanceId: string;
  readonly type: string;
  readonly state: "loading" | "active" | "error" | "unavailable";
  readonly health: "ok" | "warning" | "error" | null;
  readonly code: DisplayWidgetDiagnostic["code"];
  readonly retryAttempt: number | null;
  readonly retryAt: string | null;
  readonly stateChangedAt: string;
}

export interface DisplayDiagnosticsChangePackage {
  readonly upserted: readonly DisplayDiagnosticsRecord[];
  readonly removed: readonly string[];
}

/** Narrow read/subscribe view of the current Runtime (via Placement). */
export interface DisplayDiagnosticsSource {
  getDiagnosticsSnapshot(): readonly DisplayDiagnosticsRecord[];
  subscribeDiagnostics(listener: (change: DisplayDiagnosticsChangePackage) => void): () => void;
}

export interface DiagnosticsPublisherEnvironment {
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface DiagnosticsPublisherTransport {
  /** Emit one message; returns false when not actually connected. */
  emit(event: string, payload: unknown): boolean;
}

interface Pair {
  streamId: string;
  displaySequence: number;
}

function copyRecord(record: DisplayDiagnosticsRecord): DisplayWidgetDiagnostic {
  return {
    instanceId: record.instanceId,
    type: record.type,
    state: record.state,
    health: record.health,
    code: record.code,
    retryAttempt: record.retryAttempt,
    retryAt: record.retryAt,
    stateChangedAt: record.stateChangedAt,
  };
}

export class DisplayDiagnosticsPublisher {
  readonly #source: DisplayDiagnosticsSource | undefined;
  readonly #env: DiagnosticsPublisherEnvironment;
  readonly #transport: DiagnosticsPublisherTransport;

  #generation: number | undefined;
  #pair: Pair | undefined;
  #diagnosticsSequence = 0;
  #unsubscribe: (() => void) | undefined;
  #heartbeatTimer: unknown;
  #heartbeatGeneration = 0;

  constructor(
    source: DisplayDiagnosticsSource | undefined,
    env: DiagnosticsPublisherEnvironment,
    transport: DiagnosticsPublisherTransport,
  ) {
    this.#source = source;
    this.#env = env;
    this.#transport = transport;
  }

  /** A new socket attempt starts: nothing from the old one may be sent. */
  beginAttempt(generation: number): void {
    this.#teardownSubscription();
    this.#cancelHeartbeat();
    this.#pair = undefined;
    this.#diagnosticsSequence = 0;
    this.#generation = generation;
  }

  /** The attempt ended (disconnect/stop): cancel everything pending. */
  endAttempt(generation?: number): void {
    if (generation !== undefined && generation !== this.#generation) return;
    this.#teardownSubscription();
    this.#cancelHeartbeat();
    this.#pair = undefined;
    this.#diagnosticsSequence = 0;
  }

  /**
   * A new `display:state` was accepted (ready or recovery) but not yet
   * applied: publication of the previous pair stops immediately.
   */
  onStateAccepted(generation: number, streamId: string, sequence: number, status: string): void {
    if (generation !== this.#generation) return;
    if (status !== "ready") {
      this.#teardownSubscription();
      this.#cancelHeartbeat();
      this.#pair = undefined;
      this.#diagnosticsSequence = 0;
      return;
    }
    if (
      this.#pair !== undefined &&
      (this.#pair.streamId !== streamId || this.#pair.displaySequence !== sequence)
    ) {
      this.#teardownSubscription();
      this.#cancelHeartbeat();
      this.#pair = undefined;
      this.#diagnosticsSequence = 0;
    }
  }

  /** The page was successfully applied through Placement (`onPage`). */
  pageApplied(generation: number, ready: DisplayReadyState): void {
    if (this.#source === undefined || generation !== this.#generation) return;
    const pair: Pair = { streamId: ready.streamId, displaySequence: ready.sequence };
    if (
      this.#pair !== undefined &&
      this.#pair.streamId === pair.streamId &&
      this.#pair.displaySequence === pair.displaySequence
    ) {
      return;
    }
    this.#teardownSubscription();
    this.#cancelHeartbeat();
    this.#pair = pair;
    this.#diagnosticsSequence = 0;
    this.#sendSnapshot(generation);
  }

  /** Backend resync request on the current socket. */
  handleResync(generation: number, ...args: unknown[]): void {
    if (generation !== this.#generation || args.length !== 1) return;
    const parsed = parseDisplayDiagnosticsResync(args[0]);
    if (!parsed.success || this.#pair === undefined) return;
    if (
      parsed.value.streamId !== this.#pair.streamId ||
      parsed.value.displaySequence !== this.#pair.displaySequence
    ) {
      return;
    }
    this.#sendSnapshot(generation);
  }

  #sendSnapshot(generation: number): void {
    if (this.#source === undefined || this.#pair === undefined) return;
    this.#cancelHeartbeat();
    // Subscribe and read the snapshot in one synchronous section: the
    // subscription boundary and the snapshot agree, so no change is
    // skipped and an already-reflected delta is never re-announced.
    this.#teardownSubscription();
    const pair = this.#pair;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = this.#source.subscribeDiagnostics((change) => {
        this.#onRuntimeChange(generation, pair, change);
      });
      const widgets = this.#source.getDiagnosticsSnapshot().map(copyRecord);
      if (generation !== this.#generation || this.#pair !== pair) {
        try {
          unsubscribe?.();
        } catch {
          /* Teardown stays best-effort. */
        }
        return;
      }
      this.#unsubscribe = unsubscribe;
      this.#diagnosticsSequence += 1;
      const sent = this.#emit(SOCKET_EVENTS.displayDiagnosticsSnapshot, {
        streamId: pair.streamId,
        displaySequence: pair.displaySequence,
        diagnosticsSequence: this.#diagnosticsSequence,
        widgets,
      });
      if (sent) this.#scheduleHeartbeat(generation, pair);
    } catch {
      try {
        unsubscribe?.();
      } catch {
        /* A broken source must not disturb synchronisation. */
      }
      if (this.#unsubscribe === unsubscribe) this.#unsubscribe = undefined;
    }
  }

  #onRuntimeChange(generation: number, pair: Pair, change: DisplayDiagnosticsChangePackage): void {
    if (generation !== this.#generation || this.#pair !== pair) return;
    if (change.upserted.length === 0 && change.removed.length === 0) return;
    // A throwing emit may already have handed off the packet. Never reuse
    // its number or confirm an older projection with a heartbeat.
    const sequence = ++this.#diagnosticsSequence;
    let payload: unknown;
    try {
      payload = {
        streamId: pair.streamId,
        displaySequence: pair.displaySequence,
        diagnosticsSequence: sequence,
        upserted: change.upserted.map(copyRecord),
        removed: [...change.removed],
      };
    } catch {
      if (generation === this.#generation && this.#pair === pair) this.#sendSnapshot(generation);
      return;
    }
    const sent = this.#emit(SOCKET_EVENTS.displayDiagnosticsChanged, payload);
    if (
      generation !== this.#generation ||
      this.#pair !== pair ||
      sequence !== this.#diagnosticsSequence
    )
      return;
    if (sent) this.#scheduleHeartbeat(generation, pair);
    else this.#sendSnapshot(generation);
  }

  #scheduleHeartbeat(generation: number, pair: Pair): void {
    this.#cancelHeartbeat();
    if (generation !== this.#generation || this.#pair !== pair) return;
    const token = ++this.#heartbeatGeneration;
    this.#heartbeatTimer = this.#env.setTimeout(() => {
      if (token !== this.#heartbeatGeneration) return;
      this.#heartbeatTimer = undefined;
      if (generation !== this.#generation || this.#pair !== pair) return;
      const sent = this.#emit(SOCKET_EVENTS.displayDiagnosticsHeartbeat, {
        streamId: pair.streamId,
        displaySequence: pair.displaySequence,
        diagnosticsSequence: this.#diagnosticsSequence,
      });
      // One heartbeat per idle window, however late the timer fired:
      // never a burst of accumulated beats.
      if (sent) this.#scheduleHeartbeat(generation, pair);
    }, DIAGNOSTICS_PUBLISH_HEARTBEAT_MS);
  }

  #emit(event: string, payload: unknown): boolean {
    try {
      return this.#transport.emit(event, payload) === true;
    } catch {
      return false;
    }
  }

  #teardownSubscription(): void {
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    try {
      unsubscribe?.();
    } catch {
      /* Teardown continues regardless of a broken source. */
    }
  }

  #cancelHeartbeat(): void {
    this.#heartbeatGeneration += 1;
    if (this.#heartbeatTimer !== undefined) {
      try {
        this.#env.clearTimeout(this.#heartbeatTimer);
      } catch {
        /* The token check in the callback stays authoritative. */
      }
      this.#heartbeatTimer = undefined;
    }
  }
}
