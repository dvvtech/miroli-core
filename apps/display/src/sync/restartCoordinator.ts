/**
 * Manual restart coordinator of the Display sync client (MC-003H4,
 * H-D15–D21).
 *
 * Lives inside the single G4 sync client and uses its current socket
 * only. An offer alone never touches the Runtime: the coordinator
 * records the expectation with a local 5 000 ms monotonic deadline,
 * repeats its local checks, and only then asks the Backend with a
 * confirm. Execution is possible exactly once, after an allowed
 * decision whose whole correlation, the socket generation and the
 * pending phase still match; the checks are repeated immediately before
 * the action, and `started` is reported only when a new generation
 * actually began loading. A refused decision, a duplicate decision, a
 * late decision and the exact repeat of the last completed command
 * never (re)start anything.
 *
 * O(1) state per connection: the applied pair, at most one pending
 * command, its reserved sequence and the last completed outcome.
 * Disconnect, generation change, a newly accepted state (including
 * recovery) and destroy drop the old connection's state entirely;
 * nothing is buffered for a reconnect.
 */

import {
  SOCKET_EVENTS,
  parseDisplayRestartDecision,
  parseDisplayRestartOffer,
  type DisplayRestartCorrelation,
  type DisplayRestartRejectReason,
  type DisplayRestartResultMessage,
  type DisplayReadyState,
} from "@miroli/shared";

export const RESTART_OFFER_WINDOW_MS = 5_000;

export interface DisplayRestartSource {
  checkRestartInstance(instanceId: string): DisplayRestartRejectReason | null;
  restartInstance(instanceId: string): boolean;
}

export interface RestartCoordinatorEnvironment {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface RestartCoordinatorTransport {
  emit(event: string, payload: unknown): boolean;
}

interface Pair {
  streamId: string;
  displaySequence: number;
}

type Outcome =
  | { readonly outcome: "started"; readonly reason: null }
  | { readonly outcome: "rejected"; readonly reason: DisplayRestartRejectReason };

interface Pending {
  readonly correlation: DisplayRestartCorrelation;
  readonly receivedAt: number;
  phase: "awaiting-decision" | "executing";
  timer: unknown;
}

function sameCorrelation(a: DisplayRestartCorrelation, b: DisplayRestartCorrelation): boolean {
  return (
    a.commandSequence === b.commandSequence &&
    a.streamId === b.streamId &&
    a.displaySequence === b.displaySequence &&
    a.instanceId === b.instanceId
  );
}

function samePair(a: Pair, correlation: DisplayRestartCorrelation): boolean {
  return a.streamId === correlation.streamId && a.displaySequence === correlation.displaySequence;
}

export class DisplayRestartCoordinator {
  readonly #source: DisplayRestartSource | undefined;
  readonly #env: RestartCoordinatorEnvironment;
  readonly #transport: RestartCoordinatorTransport;

  #generation: number | undefined;
  #appliedPair: Pair | undefined;
  #pending: Pending | undefined;
  #lastSequence = 0;
  #lastCompleted:
    { readonly correlation: DisplayRestartCorrelation; readonly outcome: Outcome } | undefined;

  constructor(
    source: DisplayRestartSource | undefined,
    env: RestartCoordinatorEnvironment,
    transport: RestartCoordinatorTransport,
  ) {
    this.#source = source;
    this.#env = env;
    this.#transport = transport;
  }

  /** A new socket attempt starts: nothing from the old one may be used. */
  beginAttempt(generation: number): void {
    this.#dropState();
    this.#generation = generation;
  }

  /** The attempt ended (disconnect/stop): cancel everything pending. */
  endAttempt(generation?: number): void {
    if (generation !== undefined && generation !== this.#generation) return;
    this.#dropState();
  }

  /**
   * A new `display:state` was accepted but not yet applied: the old
   * applied pair and any pending expectation die immediately. A pending
   * command is refused explicitly so the Backend need not wait it out.
   */
  onStateAccepted(generation: number, streamId: string, sequence: number, status: string): void {
    if (generation !== this.#generation) return;
    const next: Pair = { streamId, displaySequence: sequence };
    const pairMatches =
      this.#appliedPair !== undefined &&
      this.#appliedPair.streamId === next.streamId &&
      this.#appliedPair.displaySequence === next.displaySequence;
    if (status !== "ready" || !pairMatches) {
      this.#appliedPair = undefined;
      if (this.#pending !== undefined && this.#pending.phase === "awaiting-decision") {
        this.#finish(this.#pending, { outcome: "rejected", reason: "stale-state" }, true);
      }
    }
  }

  /** The page was successfully applied through Placement (`onPage`). */
  pageApplied(generation: number, ready: DisplayReadyState): void {
    if (generation !== this.#generation) return;
    this.#appliedPair = { streamId: ready.streamId, displaySequence: ready.sequence };
  }

  handleOffer(generation: number, ...args: unknown[]): void {
    if (generation !== this.#generation || args.length !== 1) return;
    const parsed = parseDisplayRestartOffer(args[0]);
    if (!parsed.success) return;
    const correlation = parsed.value;

    if (this.#pending !== undefined) {
      if (sameCorrelation(this.#pending.correlation, correlation)) return; // duplicate in flight
      if (correlation.commandSequence > this.#lastSequence) {
        this.#sendResult(correlation, { outcome: "rejected", reason: "command-conflict" });
      }
      return; // never displace the active expectation
    }

    if (correlation.commandSequence === this.#lastCompleted?.correlation.commandSequence) {
      if (sameCorrelation(this.#lastCompleted.correlation, correlation)) {
        // Exact repeat of the last completed command: replay its outcome.
        this.#sendResult(correlation, this.#lastCompleted.outcome);
      } else {
        this.#sendResult(correlation, { outcome: "rejected", reason: "command-conflict" });
      }
      return;
    }
    if (correlation.commandSequence <= this.#lastSequence) return; // stale or already handled

    // Reserve number and content before any side effect.
    this.#lastSequence = correlation.commandSequence;
    const pending: Pending = {
      correlation,
      receivedAt: this.#env.now(),
      phase: "awaiting-decision",
      timer: undefined,
    };
    this.#pending = pending;
    this.#armTimer(pending);

    const refusal = this.#localRefusal(correlation);
    if (refusal !== null) {
      this.#finish(pending, { outcome: "rejected", reason: refusal }, true);
      return;
    }
    if (this.#pending !== pending) return;
    this.#emit(SOCKET_EVENTS.displayRestartConfirm, { ...correlation });
  }

  handleDecision(generation: number, ...args: unknown[]): void {
    if (generation !== this.#generation || args.length !== 1) return;
    const parsed = parseDisplayRestartDecision(args[0]);
    if (!parsed.success) return;
    const decision = parsed.value;
    const pending = this.#pending;
    if (pending === undefined || pending.phase !== "awaiting-decision") return;
    if (!sameCorrelation(decision, pending.correlation)) return;

    if (decision.decision === "rejected") {
      // The Backend already settled this command when it refused; just
      // remember its outcome so an exact repeat cannot act later.
      this.#finish(
        pending,
        { outcome: "rejected", reason: decision.reason as DisplayRestartRejectReason },
        false,
      );
      return;
    }

    if (this.#env.now() - pending.receivedAt >= RESTART_OFFER_WINDOW_MS) {
      this.#finish(pending, { outcome: "rejected", reason: "expired" }, true);
      return;
    }
    const refusal = this.#localRefusal(decision);
    if (refusal !== null) {
      this.#finish(pending, { outcome: "rejected", reason: refusal }, true);
      return;
    }

    if (this.#pending !== pending || pending.phase !== "awaiting-decision") return;
    if (this.#env.now() - pending.receivedAt >= RESTART_OFFER_WINDOW_MS) {
      this.#expire(pending);
      return;
    }

    // Mark execution before the action: a re-entrant or repeated
    // decision can never run this command a second time.
    pending.phase = "executing";
    let started = false;
    try {
      started = this.#source?.restartInstance(decision.instanceId) === true;
    } catch {
      started = false;
    }
    if (started) {
      this.#finish(pending, { outcome: "started", reason: null }, true);
    } else {
      this.#finish(pending, { outcome: "rejected", reason: "restart-failed" }, true);
    }
  }

  /** Local eligibility right now; null when a restart may be requested. */
  #localRefusal(correlation: DisplayRestartCorrelation): DisplayRestartRejectReason | null {
    if (this.#appliedPair === undefined || !samePair(this.#appliedPair, correlation)) {
      return "stale-state";
    }
    if (this.#source === undefined) return "restart-unavailable";
    try {
      return this.#source.checkRestartInstance(correlation.instanceId);
    } catch {
      return "restart-unavailable";
    }
  }

  #finish(pending: Pending, outcome: Outcome, sendResult: boolean): void {
    if (this.#pending !== pending) return;
    this.#pending = undefined;
    this.#clearTimer(pending);
    this.#lastCompleted = { correlation: pending.correlation, outcome };
    if (sendResult) this.#sendResult(pending.correlation, outcome);
  }

  #sendResult(correlation: DisplayRestartCorrelation, outcome: Outcome): void {
    const payload: DisplayRestartResultMessage = {
      ...correlation,
      outcome: outcome.outcome,
      reason: outcome.reason,
    };
    this.#emit(SOCKET_EVENTS.displayRestartResult, payload);
  }

  #emit(event: string, payload: unknown): boolean {
    try {
      return this.#transport.emit(event, payload) === true;
    } catch {
      return false;
    }
  }

  #armTimer(pending: Pending): void {
    this.#clearTimer(pending);
    const remaining = RESTART_OFFER_WINDOW_MS - (this.#env.now() - pending.receivedAt);
    if (remaining <= 0) {
      this.#expire(pending);
      return;
    }
    pending.timer = this.#env.setTimeout(() => {
      if (this.#pending !== pending || pending.phase !== "awaiting-decision") return;
      pending.timer = undefined;
      if (this.#env.now() - pending.receivedAt >= RESTART_OFFER_WINDOW_MS) {
        this.#expire(pending);
      } else {
        this.#armTimer(pending);
      }
    }, remaining);
  }

  #expire(pending: Pending): void {
    if (this.#pending !== pending || pending.phase !== "awaiting-decision") return;
    this.#finish(pending, { outcome: "rejected", reason: "expired" }, true);
  }

  #clearTimer(pending: Pending): void {
    if (pending.timer !== undefined) {
      try {
        this.#env.clearTimeout(pending.timer);
      } catch {
        /* The identity check in the callback stays authoritative. */
      }
      pending.timer = undefined;
    }
  }

  #clearPending(): void {
    if (this.#pending !== undefined) this.#clearTimer(this.#pending);
    this.#pending = undefined;
  }

  #dropState(): void {
    this.#clearPending();
    this.#appliedPair = undefined;
    this.#lastCompleted = undefined;
    this.#lastSequence = 0;
  }
}
