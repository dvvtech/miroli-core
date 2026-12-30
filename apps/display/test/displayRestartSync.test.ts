import {
  SOCKET_EVENTS,
  type DisplayReadyState,
  type DisplayRestartRejectReason,
  type DisplayState,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDisplaySyncClient,
  type DisplaySyncClient,
  type DisplaySyncSocketLike,
} from "../src/sync/displaySyncClient";
import type { DisplayRestartSource } from "../src/sync/restartCoordinator";

const STREAM = "11111111-1111-4111-8111-111111111111";
const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const W2 = "c07ad522-7a8a-4043-829d-e40c4e6d2235";

function ready(sequence: number, pageId = PAGE_A): DisplayReadyState {
  return {
    status: "ready",
    streamId: STREAM,
    sequence,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: pageId, background: { color: "#000000" }, widgets: [] },
  };
}

function recovery(sequence: number): DisplayState {
  return { status: "recovery", streamId: STREAM, sequence };
}

function correlation(
  commandSequence: number,
  displaySequence: number,
  instanceId = W1,
): Record<string, unknown> {
  return { commandSequence, streamId: STREAM, displaySequence, instanceId };
}

type Handler = (...args: unknown[]) => void;

class FakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  readonly emitted: { event: string; payload: Record<string, unknown> }[] = [];

  on(event: string, listener: Handler): void {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: Handler): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, payload?: unknown): void {
    this.emitted.push({ event, payload: payload as Record<string, unknown> });
  }
  connect(): void {}
  disconnect(): void {}
  handlers(event: string): Handler[] {
    return [...(this.listeners.get(event) ?? [])];
  }
  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers(event)) handler(...args);
  }
  serverConnect(): void {
    this.fire("connect");
  }
  sendState(state: DisplayState): void {
    this.fire(SOCKET_EVENTS.displayState, state);
  }
  restartEvents(): { event: string; payload: Record<string, unknown> }[] {
    return this.emitted.filter((e) => e.event.startsWith("display:restart:"));
  }
  offer(payload: Record<string, unknown>): void {
    this.fire(SOCKET_EVENTS.displayRestartOffer, payload);
  }
  decision(payload: Record<string, unknown>): void {
    this.fire(SOCKET_EVENTS.displayRestartDecision, payload);
  }
}

class Harness {
  time = 0;
  hidden = false;
  #timers: { id: number; at: number; cb: () => void }[] = [];
  #frames = new Map<number, () => void>();
  #nextId = 1;

  environment() {
    return {
      now: () => this.time,
      setTimeout: (cb: () => void, ms: number) => {
        const id = this.#nextId++;
        this.#timers.push({ id, at: this.time + ms, cb });
        return id;
      },
      clearTimeout: (handle: unknown) => {
        this.#timers = this.#timers.filter((t) => t.id !== handle);
      },
      requestFrame: (cb: () => void) => {
        const id = this.#nextId++;
        this.#frames.set(id, cb);
        return id;
      },
      cancelFrame: (handle: unknown) => {
        this.#frames.delete(handle as number);
      },
      isHidden: () => this.hidden,
      onVisibilityChange: () => () => undefined,
    };
  }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.#timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t.id !== due.id);
      this.time = due.at;
      due.cb();
    }
    this.time = target;
  }
  /** Move the clock without firing timers, modelling a delayed callback. */
  jump(ms: number): void {
    this.time += ms;
  }
  runFrames(): void {
    const cbs = [...this.#frames.values()];
    this.#frames.clear();
    for (const cb of cbs) cb();
  }
  get pendingTimers(): number {
    return this.#timers.length;
  }
}

class FakeRestartSource implements DisplayRestartSource {
  checkReason: DisplayRestartRejectReason | null = null;
  restartResult = true;
  restartCalls: string[] = [];
  onRestart: ((instanceId: string) => void) | undefined;

  checkRestartInstance(): DisplayRestartRejectReason | null {
    return this.checkReason;
  }
  restartInstance(instanceId: string): boolean {
    this.restartCalls.push(instanceId);
    this.onRestart?.(instanceId);
    return this.restartResult;
  }
}

interface Rig {
  harness: Harness;
  sockets: FakeSocket[];
  source: FakeRestartSource;
  client: DisplaySyncClient;
  applied: DisplayReadyState[];
  failNextApply: boolean;
}

function makeRig(withSource = true): Rig {
  const harness = new Harness();
  const sockets: FakeSocket[] = [];
  const source = new FakeRestartSource();
  const applied: DisplayReadyState[] = [];
  const rig: Rig = {
    harness,
    sockets,
    source,
    applied,
    failNextApply: false,
    client: undefined as unknown as DisplaySyncClient,
  };
  rig.client = createDisplaySyncClient({
    url: "http://127.0.0.1:3000",
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    environment: harness.environment(),
    ...(withSource ? { restartSource: source } : {}),
    onPage: (page) => {
      if (rig.failNextApply) throw new Error("apply failed");
      applied.push(page);
    },
  });
  return rig;
}

function appliedRig(): Rig {
  const rig = makeRig();
  rig.client.start();
  const socket = rig.sockets[0]!;
  socket.serverConnect();
  socket.sendState(ready(1));
  rig.harness.runFrames();
  return rig;
}

describe("MC-003H4 restart coordinator inside the G4 sync client", () => {
  it("never starts from an offer alone: confirm first, execute once after an allowed decision", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    expect(socket.restartEvents()).toEqual([
      { event: SOCKET_EVENTS.displayRestartConfirm, payload: correlation(1, 1) },
    ]);
    expect(rig.source.restartCalls).toEqual([]);

    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    expect(socket.restartEvents().at(-1)).toEqual({
      event: SOCKET_EVENTS.displayRestartResult,
      payload: { ...correlation(1, 1), outcome: "started", reason: null },
    });

    // A repeated decision never runs the instance again.
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    expect(socket.restartEvents()).toHaveLength(2);

    // The exact repeat of the completed offer replays the saved result.
    socket.offer(correlation(1, 1));
    expect(socket.restartEvents().at(-1)).toEqual({
      event: SOCKET_EVENTS.displayRestartResult,
      payload: { ...correlation(1, 1), outcome: "started", reason: null },
    });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("ignores decisions that do not match the pending command exactly", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    // No offer yet: a stray decision creates no expectation.
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([]);

    socket.offer(correlation(1, 1));
    socket.decision({ ...correlation(1, 1, W2), decision: "allowed", reason: null });
    socket.decision({ ...correlation(2, 1), decision: "allowed", reason: null });
    socket.decision({ ...correlation(1, 9), decision: "allowed", reason: null });
    socket.decision({ bogus: true });
    expect(rig.source.restartCalls).toEqual([]);
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("refuses before confirm when local checks fail, and replays that refusal", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    rig.source.checkReason = "unsupported-state";
    socket.offer(correlation(1, 1));
    expect(socket.restartEvents()).toEqual([
      {
        event: SOCKET_EVENTS.displayRestartResult,
        payload: { ...correlation(1, 1), outcome: "rejected", reason: "unsupported-state" },
      },
    ]);
    socket.offer(correlation(1, 1)); // exact repeat: same saved refusal, no confirm
    expect(socket.restartEvents()).toHaveLength(2);
    expect(rig.source.restartCalls).toEqual([]);
    rig.client.stop();
  });

  it("rejects offers for a pair that was accepted but not yet applied (or failed to apply)", () => {
    const rig = makeRig();
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1)); // accepted, frame not run
    socket.offer(correlation(1, 1));
    expect(socket.restartEvents()).toEqual([
      {
        event: SOCKET_EVENTS.displayRestartResult,
        payload: { ...correlation(1, 1), outcome: "rejected", reason: "stale-state" },
      },
    ]);
    rig.client.stop();

    const rig2 = makeRig();
    rig2.failNextApply = true;
    rig2.client.start();
    const socket2 = rig2.sockets[0]!;
    socket2.serverConnect();
    socket2.sendState(ready(1));
    rig2.harness.runFrames(); // onPage throws: not applied
    socket2.offer(correlation(1, 1));
    expect(socket2.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "stale-state",
    });
    rig2.client.stop();
  });

  it("a newly accepted page (before its frame) kills the old pair and any pending command", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1)); // pending, confirmed
    socket.sendState(ready(2, PAGE_B)); // accepted but not applied
    expect(socket.restartEvents().at(-1)).toEqual({
      event: SOCKET_EVENTS.displayRestartResult,
      payload: { ...correlation(1, 1), outcome: "rejected", reason: "stale-state" },
    });
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([]);

    rig.harness.runFrames(); // page B applied with pair (2)
    // Going back to page A is a new pair (3); the old pair stays dead.
    socket.sendState(ready(3, PAGE_A));
    rig.harness.runFrames();
    expect(rig.applied.map((p) => p.sequence)).toEqual([1, 2, 3]);
    socket.offer(correlation(2, 1));
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      commandSequence: 2,
      outcome: "rejected",
      reason: "stale-state",
    });
    socket.offer(correlation(3, 3));
    expect(socket.restartEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayRestartConfirm);
    rig.client.stop();
  });

  it("recovery acceptance kills the applied pair and pending commands", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    socket.sendState(recovery(2));
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "stale-state",
    });
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([]);
    rig.client.stop();
  });

  it("ignores duplicate offers while pending and rejects conflicting ones without displacement", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    socket.offer(correlation(1, 1)); // exact duplicate in flight
    expect(socket.restartEvents()).toHaveLength(1); // still just the confirm

    socket.offer(correlation(2, 1, W2)); // foreign while pending
    expect(socket.restartEvents().at(-1)).toEqual({
      event: SOCKET_EVENTS.displayRestartResult,
      payload: { ...correlation(2, 1, W2), outcome: "rejected", reason: "command-conflict" },
    });

    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("honours sequence ordering: gaps allowed, lower numbers ignored after completion", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(7, 1)); // gap: first seen number need not be 1
    expect(socket.restartEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayRestartConfirm);
    socket.decision({ ...correlation(7, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);

    const before = socket.restartEvents().length;
    socket.offer(correlation(3, 1)); // lower than reserved: ignored
    expect(socket.restartEvents()).toHaveLength(before);

    socket.offer(correlation(7, 1, W2)); // same number, conflicting content
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "command-conflict",
    });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("expires the expectation at 5 000 ms by the monotonic clock, even if the timer is delayed", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    rig.harness.advance(4_999);
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);

    socket.offer(correlation(2, 1));
    rig.harness.jump(5_000); // clock says expired, timer callback still queued
    socket.decision({ ...correlation(2, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      commandSequence: 2,
      outcome: "rejected",
      reason: "expired",
    });

    // And the plain timer path expires a silent command too.
    socket.offer(correlation(3, 1));
    rig.harness.advance(5_000);
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      commandSequence: 3,
      outcome: "rejected",
      reason: "expired",
    });
    socket.decision({ ...correlation(3, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("a rejected decision stores its outcome and never executes", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    socket.decision({
      ...correlation(1, 1),
      decision: "rejected",
      reason: "diagnostics-not-ready",
    });
    expect(rig.source.restartCalls).toEqual([]);
    expect(socket.restartEvents()).toHaveLength(1); // confirm only, no result needed
    socket.offer(correlation(1, 1)); // exact repeat replays the refusal
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "diagnostics-not-ready",
    });
    rig.client.stop();
  });

  it("repeats local checks at decision time and reports restart-failed when the start refuses", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(1, 1));
    rig.source.checkReason = "instance-not-visible"; // page changed under us
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([]);
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "instance-not-visible",
    });

    rig.source.checkReason = null;
    rig.source.restartResult = false;
    socket.offer(correlation(2, 1));
    socket.decision({ ...correlation(2, 1), decision: "allowed", reason: null });
    expect(socket.restartEvents().at(-1)?.payload).toMatchObject({
      outcome: "rejected",
      reason: "restart-failed",
    });
    rig.client.stop();
  });

  it("a re-entrant duplicate decision during execution does not restart twice", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    rig.source.onRestart = () => {
      socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    };
    socket.offer(correlation(1, 1));
    socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("disconnect and reconnect drop all coordinator state (numbers restart on the new socket)", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.offer(correlation(5, 1));
    socket.fire("disconnect");
    rig.harness.advance(1_000); // retry delay
    const socket2 = rig.sockets[1]!;
    socket2.serverConnect();
    socket2.sendState(ready(1));
    rig.harness.runFrames();
    // A decision for the dead generation's command is ignored (new socket
    // has no expectation), and sequence 1 is fresh on this connection.
    socket2.decision({ ...correlation(5, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([]);
    socket2.offer(correlation(1, 1));
    expect(socket2.restartEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayRestartConfirm);
    socket2.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
    expect(rig.source.restartCalls).toEqual([W1]);

    // The stale socket's handlers are generation-bound: firing the old
    // socket object cannot act either (its listeners were released).
    socket.offer(correlation(6, 1));
    expect(rig.source.restartCalls).toEqual([W1]);
    rig.client.stop();
  });

  it("without a restart source every offer is refused, never confirmed", () => {
    const rig = makeRig(false);
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1));
    rig.harness.runFrames();
    socket.offer(correlation(1, 1));
    expect(socket.restartEvents()).toEqual([
      {
        event: SOCKET_EVENTS.displayRestartResult,
        payload: { ...correlation(1, 1), outcome: "rejected", reason: "restart-unavailable" },
      },
    ]);
    rig.client.stop();
  });

  it("ignores malformed offers (arity, fields) silently", () => {
    const rig = appliedRig();
    const socket = rig.sockets[0]!;
    socket.fire(SOCKET_EVENTS.displayRestartOffer, correlation(1, 1), { extra: 1 });
    socket.offer({ ...correlation(1, 1), settings: { evil: true } });
    socket.offer(correlation(0, 1));
    socket.offer({ commandSequence: 1 });
    expect(socket.restartEvents()).toEqual([]);
    expect(rig.source.restartCalls).toEqual([]);
    expect(rig.harness.pendingTimers).toBe(0);
    rig.client.stop();
  });
});

it("does not publish an old execution result into a reconnected socket", () => {
  const rig = appliedRig();
  const socket = rig.sockets[0]!;
  rig.source.onRestart = () => {
    socket.fire("disconnect");
    rig.harness.advance(1_000);
    const next = rig.sockets[1]!;
    next.serverConnect();
    next.sendState(ready(1));
    rig.harness.runFrames();
  };
  socket.offer(correlation(1, 1));
  socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
  const next = rig.sockets[1]!;
  expect(next.restartEvents()).toEqual([]);
  next.offer(correlation(1, 1));
  expect(next.restartEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayRestartConfirm);
  rig.client.stop();
});

it("rechecks the local deadline after checking placement", () => {
  const rig = appliedRig();
  const socket = rig.sockets[0]!;
  socket.offer(correlation(1, 1));
  rig.source.checkRestartInstance = () => {
    rig.harness.time += 5_000;
    return null;
  };
  socket.decision({ ...correlation(1, 1), decision: "allowed", reason: null });
  expect(rig.source.restartCalls).toEqual([]);
  expect(socket.restartEvents().at(-1)?.payload.reason).toBe("expired");
  rig.client.stop();
});
