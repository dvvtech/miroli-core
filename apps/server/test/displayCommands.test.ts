import { SOCKET_EVENTS, type DisplayWidgetDiagnostic } from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDisplayCommands,
  type DisplayCommands,
  type DisplayCommandTransport,
  type DisplayRestartRequest,
} from "../src/display/commands.js";
import type {
  DisplayDiagnosticsConnectionSnapshot,
  DisplayDiagnosticsStore,
  DisplayRestartTargetSnapshot,
} from "../src/display/diagnostics.js";

const STREAM = "11111111-1111-4111-8111-111111111111";
const INSTANCE = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const AT = "2026-01-15T10:00:05.000Z";

function diagnostic(overrides: Partial<DisplayWidgetDiagnostic> = {}): DisplayWidgetDiagnostic {
  return {
    instanceId: INSTANCE,
    type: "miroli.clock",
    state: "active",
    health: "ok",
    code: null,
    retryAttempt: null,
    retryAt: null,
    stateChangedAt: AT,
    ...overrides,
  };
}

function target(
  overrides: Partial<DisplayRestartTargetSnapshot> = {},
): DisplayRestartTargetSnapshot {
  return {
    destroyed: false,
    pair: { streamId: STREAM, displaySequence: 15 },
    pairStatus: "ready",
    status: "ready",
    visibleType: "miroli.clock",
    record: diagnostic(),
    ...overrides,
  };
}

class FakeDiagnosticsStore implements DisplayDiagnosticsStore {
  targets = new Map<string, DisplayRestartTargetSnapshot>();

  createConnection(): never {
    throw new Error("not used by commands");
  }
  getSnapshot(): { connections: readonly DisplayDiagnosticsConnectionSnapshot[] } {
    return { connections: [] };
  }
  subscribe(): () => void {
    return () => undefined;
  }
  destroy(): void {}
  getRestartTarget(key: string): DisplayRestartTargetSnapshot | undefined {
    return this.targets.get(key);
  }
}

class FakeClock {
  now = 0;
  #timers: { id: number; at: number; cb: () => void }[] = [];
  #nextId = 1;

  nowFn = (): number => this.now;
  setTimeout = (cb: () => void, ms: number): number => {
    const id = this.#nextId++;
    this.#timers.push({ id, at: this.now + ms, cb });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.#timers = this.#timers.filter((t) => t.id !== handle);
  };
  advance(ms: number): void {
    const limit = this.now + ms;
    for (;;) {
      const due = this.#timers
        .filter((t) => t.at <= limit)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t.id !== due.id);
      this.now = due.at;
      due.cb();
    }
    this.now = limit;
  }
  get pendingTimers(): number {
    return this.#timers.length;
  }
}

interface Emitted {
  event: string;
  payload: Record<string, unknown>;
}

class FakeTransport implements DisplayCommandTransport {
  readonly emitted: Emitted[] = [];
  admitted = true;
  throwOnNext = false;
  onEmit: ((event: string, payload: Record<string, unknown>) => void) | undefined;

  emit(event: string, payload: unknown): void {
    const record = { event, payload: payload as Record<string, unknown> };
    this.emitted.push(record);
    if (this.throwOnNext) {
      this.throwOnNext = false;
      throw new Error("emit boom");
    }
    this.onEmit?.(event, record.payload);
  }
  canParticipate(): boolean {
    return this.admitted;
  }
  events(name: string): Emitted[] {
    return this.emitted.filter((e) => e.event === name);
  }
}

interface Rig {
  current: { streamId: string; sequence: number; status: "ready" };
  clock: FakeClock;
  store: FakeDiagnosticsStore;
  transport: FakeTransport;
  commands: DisplayCommands;
  key: string;
}

function makeRig(initial: DisplayRestartTargetSnapshot = target()): Rig {
  const clock = new FakeClock();
  const store = new FakeDiagnosticsStore();
  const key = "display-1";
  store.targets.set(key, initial);
  const transport = new FakeTransport();
  const current: Rig["current"] = { streamId: STREAM, sequence: 15, status: "ready" };
  const commands = createDisplayCommands(store, {
    currentState: () => current,
    now: clock.nowFn,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  commands.registerConnection(key, transport);
  return { current, clock, store, transport, commands, key };
}

function request(rig: Rig, overrides: Partial<DisplayRestartRequest> = {}): DisplayRestartRequest {
  return {
    connectionKey: rig.key,
    streamId: STREAM,
    displaySequence: 15,
    instanceId: INSTANCE,
    ...overrides,
  };
}

function correlationOf(payload: Record<string, unknown>) {
  return {
    commandSequence: payload.commandSequence,
    streamId: payload.streamId,
    displaySequence: payload.displaySequence,
    instanceId: payload.instanceId,
  };
}

function confirm(rig: Rig): void {
  const offer = rig.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)!;
  rig.commands.handleConfirm(rig.key, correlationOf(offer.payload));
}

function result(rig: Rig, outcome: "started" | "rejected", reason: string | null = null): void {
  const offer = rig.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)!;
  rig.commands.handleResult(rig.key, {
    ...correlationOf(offer.payload),
    outcome,
    reason,
  });
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("MC-003H4 Backend display commands", () => {
  it("runs offer -> confirm -> allowed decision -> started exactly once", async () => {
    const rig = makeRig();
    const promise = rig.commands.restartWidget(request(rig));
    expect(rig.transport.emitted).toEqual([
      {
        event: SOCKET_EVENTS.displayRestartOffer,
        payload: {
          commandSequence: 1,
          streamId: STREAM,
          displaySequence: 15,
          instanceId: INSTANCE,
        },
      },
    ]);
    // A premature started before any allowance is ignored.
    result(rig, "started");
    await flush();
    confirm(rig);
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartDecision)).toEqual([
      {
        event: SOCKET_EVENTS.displayRestartDecision,
        payload: {
          commandSequence: 1,
          streamId: STREAM,
          displaySequence: 15,
          instanceId: INSTANCE,
          decision: "allowed",
          reason: null,
        },
      },
    ]);
    result(rig, "started");
    await expect(promise).resolves.toEqual({ status: "started", commandSequence: 1 });
    // Late duplicates cannot settle anything twice.
    result(rig, "started");
    confirm(rig);
    expect(rig.clock.pendingTimers).toBe(0);
  });

  it("handles a synchronous confirm/result reply from inside emit", async () => {
    const rig = makeRig();
    rig.transport.onEmit = (event, payload) => {
      if (event === SOCKET_EVENTS.displayRestartOffer) {
        rig.commands.handleConfirm(rig.key, correlationOf(payload));
      } else if (event === SOCKET_EVENTS.displayRestartDecision) {
        rig.commands.handleResult(rig.key, {
          ...correlationOf(payload),
          outcome: "started",
          reason: null,
        });
      }
    };
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "started",
      commandSequence: 1,
    });
    expect(rig.clock.pendingTimers).toBe(0);
  });

  it("checks busy before rate limiting and keeps numbering across refusals", async () => {
    const rig = makeRig();
    const first = rig.commands.restartWidget(request(rig));
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({ status: "busy" });
    confirm(rig);
    result(rig, "rejected", "unsupported-state");
    await expect(first).resolves.toEqual({
      status: "rejected",
      reason: "unsupported-state",
      commandSequence: 1,
    });

    // Within 3 s of the accepted send: rate-limited, no number spent.
    rig.clock.advance(2_999);
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rate-limited",
      retryAfterMs: 1,
    });
    rig.clock.advance(1); // exactly 3 000 ms: allowed
    const second = rig.commands.restartWidget(request(rig));
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)?.payload).toMatchObject({
      commandSequence: 2,
    });
    rig.commands.handleResult(rig.key, {
      ...correlationOf(rig.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)!.payload),
      outcome: "rejected",
      reason: "expired",
    });
    await expect(second).resolves.toMatchObject({ status: "rejected", commandSequence: 2 });
  });

  it("refuses preliminary targets without consuming sequence or rate budget", async () => {
    const rig = makeRig(target({ pair: { streamId: STREAM, displaySequence: 14 } }));
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "stale-state",
    });
    expect(rig.transport.emitted).toEqual([]);
    // The caller-supplied expected pair is never replaced by the latest.
    rig.store.targets.set(
      rig.key,
      target({
        pairStatus: "recovery",
        status: "recovery",
        visibleType: undefined,
        record: undefined,
      }),
    );
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "stale-state",
    });
    rig.store.targets.set(rig.key, target({ status: "unknown" }));
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "diagnostics-not-ready",
    });
    rig.store.targets.set(rig.key, target({ visibleType: undefined, record: undefined }));
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "instance-not-visible",
    });
    rig.store.targets.set(rig.key, target({ record: undefined }));
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "instance-not-found",
    });
    rig.store.targets.set(
      rig.key,
      target({ record: diagnostic({ state: "loading", health: null }) }),
    );
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "rejected",
      reason: "unsupported-state",
    });
    // None of the refusals spent a number: the first real command is 1,
    // and `error` records (even exhausted) are restartable.
    rig.store.targets.set(
      rig.key,
      target({
        record: diagnostic({
          state: "error",
          health: null,
          code: "widget-load-failed",
          retryAttempt: null,
          retryAt: null,
        }),
      }),
    );
    const promise = rig.commands.restartWidget(request(rig));
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartOffer)).toHaveLength(1);
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartOffer)[0]!.payload).toMatchObject({
      commandSequence: 1,
    });
    result(rig, "rejected", "restart-failed");
    await expect(promise).resolves.toMatchObject({ status: "rejected", commandSequence: 1 });
  });

  it("revalidates before the decision: loss of H3 actuality refuses with a reason", async () => {
    const rig = makeRig();
    const promise = rig.commands.restartWidget(request(rig));
    rig.store.targets.set(rig.key, target({ status: "unknown", record: undefined }));
    confirm(rig);
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartDecision)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ decision: "rejected", reason: "diagnostics-not-ready" }),
      }),
    ]);
    await expect(promise).resolves.toEqual({
      status: "rejected",
      reason: "diagnostics-not-ready",
      commandSequence: 1,
    });
  });

  it("accepts a Display refusal before confirm, and ignores foreign/late messages", async () => {
    const rig = makeRig();
    const promise = rig.commands.restartWidget(request(rig));
    const offer = rig.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)!.payload;
    // Wrong correlation, wrong arity and corrupt payloads never settle.
    rig.commands.handleResult(rig.key, {
      ...correlationOf(offer),
      commandSequence: 77,
      outcome: "started",
      reason: null,
    });
    rig.commands.handleResult(rig.key);
    rig.commands.handleResult(rig.key, { bogus: true });
    rig.commands.handleConfirm("display-other", correlationOf(offer));
    result(rig, "rejected", "instance-not-visible");
    await expect(promise).resolves.toEqual({
      status: "rejected",
      reason: "instance-not-visible",
      commandSequence: 1,
    });
  });

  it("enforces the 5 s confirm window by the clock, then times out at 10 s", async () => {
    const rig = makeRig();
    let settled = false;
    const promise = rig.commands.restartWidget(request(rig)).then((r) => {
      settled = true;
      return r;
    });
    rig.clock.advance(5_000); // confirm deadline reached: late confirm ignored
    confirm(rig);
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartDecision)).toEqual([]);
    rig.clock.advance(4_999);
    await flush();
    expect(settled).toBe(false);
    rig.clock.advance(1); // exactly 10 000 ms overall
    await expect(promise).resolves.toEqual({ status: "timeout", commandSequence: 1 });
    // A late started after the timeout changes nothing.
    result(rig, "started");
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartDecision)).toEqual([]);
  });

  it("allows a confirm at 4 999 ms and a started result just before 10 s", async () => {
    const rig = makeRig();
    const promise = rig.commands.restartWidget(request(rig));
    rig.clock.advance(4_999);
    confirm(rig);
    expect(rig.transport.events(SOCKET_EVENTS.displayRestartDecision)).toHaveLength(1);
    rig.clock.advance(4_999); // 9 998 ms overall
    result(rig, "started");
    await expect(promise).resolves.toEqual({ status: "started", commandSequence: 1 });
  });

  it("settles disconnected on unregister/destroy and transport-error on emit failure", async () => {
    const rig = makeRig();
    const dropped = rig.commands.restartWidget(request(rig));
    rig.commands.unregisterConnection(rig.key);
    await expect(dropped).resolves.toEqual({ status: "disconnected", commandSequence: 1 });
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "disconnected",
    });
    expect(rig.clock.pendingTimers).toBe(0);

    const rig2 = makeRig();
    rig2.transport.throwOnNext = true;
    await expect(rig2.commands.restartWidget(request(rig2))).resolves.toEqual({
      status: "transport-error",
      commandSequence: 1,
    });
    // The failed number is never reused.
    rig2.clock.advance(3_000);
    const next = rig2.commands.restartWidget(request(rig2));
    expect(rig2.transport.events(SOCKET_EVENTS.displayRestartOffer).at(-1)?.payload).toMatchObject({
      commandSequence: 2,
    });
    rig2.commands.destroy();
    await expect(next).resolves.toEqual({ status: "disconnected", commandSequence: 2 });
    expect(rig2.clock.pendingTimers).toBe(0);
  });

  it("keeps two connections fully independent", async () => {
    const rig = makeRig();
    const key2 = "display-2";
    rig.store.targets.set(key2, target());
    const transport2 = new FakeTransport();
    rig.commands.registerConnection(key2, transport2);

    const first = rig.commands.restartWidget(request(rig));
    const second = rig.commands.restartWidget({ ...request(rig), connectionKey: key2 });
    expect(transport2.events(SOCKET_EVENTS.displayRestartOffer)).toHaveLength(1);
    // Answer only the second connection; the first stays pending.
    rig.commands.handleConfirm(
      key2,
      correlationOf(transport2.events(SOCKET_EVENTS.displayRestartOffer)[0]!.payload),
    );
    rig.commands.handleResult(key2, {
      ...correlationOf(transport2.events(SOCKET_EVENTS.displayRestartOffer)[0]!.payload),
      outcome: "started",
      reason: null,
    });
    await expect(second).resolves.toEqual({ status: "started", commandSequence: 1 });
    confirm(rig);
    result(rig, "started");
    await expect(first).resolves.toEqual({ status: "started", commandSequence: 1 });
  });

  it("fails closed on lost admission and exposes only frozen target views", async () => {
    const rig = makeRig();
    rig.transport.admitted = false;
    await expect(rig.commands.restartWidget(request(rig))).resolves.toEqual({
      status: "disconnected",
    });
    rig.transport.admitted = true;
    const view = rig.commands.getTarget(rig.key, INSTANCE);
    expect(view).toMatchObject({
      status: "ready",
      visibleType: "miroli.clock",
      recordState: "active",
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(rig.commands.getTarget("display-missing", INSTANCE)).toBeUndefined();
  });
});

it("cannot turn a refusal into started through a synchronous result", async () => {
  const rig = makeRig();
  const outcome = rig.commands.restartWidget(request(rig));
  rig.store.targets.set(rig.key, target({ status: "unknown" }));
  rig.transport.onEmit = () => result(rig, "started");
  confirm(rig);
  await expect(outcome).resolves.toMatchObject({
    status: "rejected",
    reason: "diagnostics-not-ready",
  });
});

it("checks the current service pair even when delivery retained an older ready pair", async () => {
  const rig = makeRig();
  const outcome = rig.commands.restartWidget(request(rig));
  rig.current.sequence++;
  confirm(rig);
  expect(rig.transport.emitted.at(-1)?.payload.decision).toBe("rejected");
  await expect(outcome).resolves.toMatchObject({ status: "rejected", reason: "stale-state" });
  rig.clock.advance(3000);
  await expect(rig.commands.restartWidget(request(rig))).resolves.toMatchObject({
    status: "rejected",
    reason: "stale-state",
  });
});

it("never authorizes after the window expires during target validation", async () => {
  const rig = makeRig();
  const outcome = rig.commands.restartWidget(request(rig));
  rig.transport.canParticipate = () => {
    rig.clock.now = 5000;
    return true;
  };
  confirm(rig);
  const decisions = rig.transport.events(SOCKET_EVENTS.displayRestartDecision);
  expect(decisions.some((item) => item.payload.decision === "allowed")).toBe(false);
  rig.clock.advance(5000);
  await expect(outcome).resolves.toMatchObject({ status: "timeout" });
});
