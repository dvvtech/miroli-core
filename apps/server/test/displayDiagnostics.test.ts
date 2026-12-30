import type { DisplayReadyState, DisplayState, DisplayWidgetDiagnostic } from "@miroli/shared";
import { SOCKET_EVENTS } from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  attachDisplayDiagnostics,
  createDisplayDiagnosticsStore,
  type DisplayDiagnosticsConnection,
  type DisplayDiagnosticsNotification,
} from "../src/display/index.js";

const STREAM = "11111111-1111-4111-8111-111111111111";
const STREAM2 = "22222222-2222-4222-8222-222222222222";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const W2 = "c07ad522-7a8a-4043-829d-e40c4e6d2235";
const W3 = "c07ad522-7a8a-4043-829d-e40c4e6d2236";
const AT = "2026-01-15T10:00:05.000Z";

function widgetRecord(overrides: Partial<DisplayWidgetDiagnostic> = {}): DisplayWidgetDiagnostic {
  return {
    instanceId: W1,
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

const STYLE = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  borderColor: "#FFFFFF",
  padding: 0,
  rotation: 0,
} as const;

function pageWidget(id: string, type: string, visible = true) {
  return {
    id,
    type,
    settingsVersion: 1,
    visible,
    layouts: { landscape: { x: 0, y: 0, width: 100, height: 100, zIndex: 0 } },
    style: { ...STYLE },
    settings: {},
  };
}

function ready(
  streamId: string,
  sequence: number,
  widgets = [pageWidget(W1, "miroli.clock"), pageWidget(W2, "miroli.calendar")],
): DisplayReadyState {
  return {
    status: "ready",
    streamId,
    sequence,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: "83bf1634-35fe-4fd7-9523-65b0617d0186", background: { color: "#000000" }, widgets },
  };
}

function recovery(streamId: string, sequence: number): DisplayState {
  return { status: "recovery", streamId, sequence };
}

/** Deterministic monotonic clock + timer queue. */
class Clock {
  time = 0;
  #timers = new Map<number, { at: number; cb: () => void }>();
  #next = 1;

  now = (): number => this.time;

  setTimeout = (cb: () => void, delay: number): number => {
    const id = this.#next++;
    this.#timers.set(id, { at: this.time + delay, cb });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.#timers.delete(handle as number);
  };

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let dueId: number | undefined;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.#timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueAt = timer.at;
          dueId = id;
        }
      }
      if (dueId === undefined) break;
      const timer = this.#timers.get(dueId)!;
      this.#timers.delete(dueId);
      this.time = timer.at;
      timer.cb();
    }
    this.time = target;
  }

  get pending(): number {
    return this.#timers.size;
  }

  /** All currently scheduled callbacks, to fire stale ones manually. */
  callbacks(): (() => void)[] {
    return [...this.#timers.values()].map((timer) => timer.cb);
  }
}

interface Rig {
  clock: Clock;
  store: ReturnType<typeof createDisplayDiagnosticsStore>;
  resyncs: { streamId: string; displaySequence: number }[];
  logs: string[];
  notifications: DisplayDiagnosticsNotification[];
  connect: (participate?: () => boolean) => DisplayDiagnosticsConnection;
}

function makeRig(): Rig {
  const clock = new Clock();
  const resyncs: Rig["resyncs"] = [];
  const logs: string[] = [];
  const notifications: DisplayDiagnosticsNotification[] = [];
  const store = createDisplayDiagnosticsStore({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onLog: (reason) => logs.push(reason),
  });
  store.subscribe((n) => notifications.push(n));
  return {
    clock,
    store,
    resyncs,
    logs,
    notifications,
    connect: (participate = () => true) =>
      store.createConnection({
        canParticipate: participate,
        sendResync: (payload) => resyncs.push({ ...payload }),
      }),
  };
}

function snapshotMsg(
  pair: { streamId: string; displaySequence: number },
  diagnosticsSequence: number,
  widgets: DisplayWidgetDiagnostic[],
): unknown {
  return { ...pair, diagnosticsSequence, widgets };
}

function changedMsg(
  pair: { streamId: string; displaySequence: number },
  diagnosticsSequence: number,
  upserted: DisplayWidgetDiagnostic[],
  removed: string[],
): unknown {
  return { ...pair, diagnosticsSequence, upserted, removed };
}

const PAIR = { streamId: STREAM, displaySequence: 1 };

function readyRig(): Rig & { conn: DisplayDiagnosticsConnection } {
  const rig = makeRig();
  const conn = rig.connect();
  conn.noteSent(ready(STREAM, 1));
  return { ...rig, conn };
}

describe("MC-003H3 store: pair authority and numbering", () => {
  it("starts unknown, accepts a first snapshot, then applies exact-next changes", () => {
    const { conn, store } = readyRig();
    expect(store.getSnapshot().connections[0]).toMatchObject({ status: "unknown", widgets: [] });

    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    expect(store.getSnapshot().connections[0]?.widgets).toHaveLength(1);

    conn.handleChanged(
      changedMsg(
        PAIR,
        2,
        [
          widgetRecord({
            instanceId: W2,
            type: "miroli.calendar",
            health: "warning",
            code: "data-stale",
          }),
        ],
        [],
      ),
    );
    const widgets = store.getSnapshot().connections[0]?.widgets ?? [];
    expect(widgets.map((w) => w.instanceId).sort()).toEqual([W1, W2]);
    expect(widgets.find((w) => w.instanceId === W2)?.health).toBe("warning");

    // Removal applies atomically with an upsert in the same package.
    conn.handleChanged(changedMsg(PAIR, 3, [], [W1]));
    expect(store.getSnapshot().connections[0]?.widgets.map((w) => w.instanceId)).toEqual([W2]);
    conn.destroy();
  });

  it("ignores other pairs, future pages, stale numbers and never resets from them", () => {
    const { conn, store, clock, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    clock.advance(50_000); // validity would expire at 90s

    // Foreign stream / future sequence / old stream with same number.
    conn.handleSnapshot(
      snapshotMsg({ streamId: STREAM2, displaySequence: 1 }, 9, [
        widgetRecord({ health: "error", code: "widget-error" }),
      ]),
    );
    conn.handleChanged(
      changedMsg(
        { streamId: STREAM, displaySequence: 2 },
        2,
        [widgetRecord({ health: "error", code: "widget-error" })],
        [],
      ),
    );
    conn.handleSnapshot(snapshotMsg({ streamId: STREAM2, displaySequence: 1 }, 1, []));
    // Stale repeats of the current pair must not extend validity.
    conn.handleSnapshot(
      snapshotMsg(PAIR, 1, [widgetRecord({ health: "error", code: "widget-error" })]),
    );
    conn.handleChanged(
      changedMsg(PAIR, 1, [widgetRecord({ health: "error", code: "widget-error" })], []),
    );

    expect(resyncs).toEqual([]);
    expect(store.getSnapshot().connections[0]?.widgets[0]?.health).toBe("ok");
    clock.advance(39_999);
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    clock.advance(1); // exactly 90s after the accepted snapshot
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    expect(resyncs).toHaveLength(1);
    conn.destroy();
  });

  it("a gap drops to unknown and resyncs; a later full snapshot can close the gap", () => {
    const { conn, store, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    conn.handleChanged(
      changedMsg(PAIR, 3, [widgetRecord({ health: "error", code: "widget-error" })], []),
    );
    expect(store.getSnapshot().connections[0]).toMatchObject({ status: "unknown", widgets: [] });
    expect(resyncs).toEqual([{ streamId: STREAM, displaySequence: 1 }]);

    // Changes without a base are not buffered.
    conn.handleChanged(changedMsg(PAIR, 2, [widgetRecord()], []));
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");

    // A self-sufficient snapshot with a higher number recovers.
    conn.handleSnapshot(
      snapshotMsg(PAIR, 4, [widgetRecord({ health: "warning", code: "data-stale" })]),
    );
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    expect(store.getSnapshot().connections[0]?.widgets[0]?.code).toBe("data-stale");
    conn.destroy();
  });

  it("heartbeat extends equal numbers only in ready and never restores unknown", () => {
    const { conn, store, clock, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    clock.advance(80_000);
    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 1 });
    clock.advance(89_999);
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    clock.advance(1); // 170s total, 90s after the heartbeat
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    expect(resyncs).toHaveLength(1);

    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 1 }); // equal, but unknown now
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 0 + 1 }); // still equal to accepted boundary
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    conn.destroy();
  });

  it("a heartbeat ahead of the boundary is a gap; behind it is ignored", () => {
    const { conn, store, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 2, [widgetRecord()])); // first snapshot may start above 1 (lost first)
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 1 });
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    expect(resyncs).toEqual([]);
    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 5 });
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    expect(resyncs).toHaveLength(1);
    conn.destroy();
  });

  it("same pair sent again does not reset; a new pair (even same revision) resets fully", () => {
    const { conn, store, clock } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    clock.advance(80_000);
    conn.noteSent(ready(STREAM, 1)); // repeat of the same sent state
    clock.advance(9_999);
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    clock.advance(1);
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");

    // Fresh ready connection state, then a new sequence with same revision/page.
    const rig = readyRig();
    rig.conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    rig.conn.noteSent(ready(STREAM, 2));
    expect(rig.store.getSnapshot().connections[0]).toMatchObject({
      status: "unknown",
      widgets: [],
    });
    // Old-pair packets are now foreign.
    rig.conn.handleSnapshot(snapshotMsg(PAIR, 2, [widgetRecord()]));
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("unknown");
    rig.conn.handleSnapshot(snapshotMsg({ streamId: STREAM, displaySequence: 2 }, 1, []));
    expect(rig.store.getSnapshot().connections[0]).toMatchObject({ status: "ready", widgets: [] });
    conn.destroy();
    rig.conn.destroy();
  });

  it("sent recovery clears state and stops all expectations", () => {
    const { conn, store, clock, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    conn.noteSent(recovery(STREAM, 2));
    expect(store.getSnapshot().connections[0]).toMatchObject({ status: "recovery", widgets: [] });
    expect(clock.pending).toBe(0);
    conn.handleSnapshot(snapshotMsg({ streamId: STREAM, displaySequence: 2 }, 1, [widgetRecord()]));
    conn.handleHeartbeat({ streamId: STREAM, displaySequence: 2, diagnosticsSequence: 1 });
    clock.advance(600_000);
    expect(store.getSnapshot().connections[0]?.status).toBe("recovery");
    expect(resyncs).toEqual([]);
    conn.destroy();
  });

  it("failed send rolls the expected pair back to the previous page", () => {
    const { conn, store } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    const next = ready(STREAM, 2);
    conn.noteSent(next);
    conn.noteSentFailed(next);
    // Previous pair is authoritative again.
    conn.handleChanged(
      changedMsg(PAIR, 2, [widgetRecord({ health: "warning", code: "data-stale" })], []),
    );
    expect(store.getSnapshot().connections[0]?.widgets[0]?.code).toBe("data-stale");
    conn.handleSnapshot(snapshotMsg({ streamId: STREAM, displaySequence: 2 }, 5, []));
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    conn.destroy();
  });
});

describe("MC-003H3 store: page authority", () => {
  it("rejects foreign/hidden UUIDs, type mismatches and duplicates atomically", () => {
    const rig = makeRig();
    const conn = rig.connect();
    conn.noteSent(
      ready(STREAM, 1, [
        pageWidget(W1, "miroli.clock"),
        pageWidget(W2, "miroli.calendar"),
        pageWidget(W3, "miroli.hidden", false),
      ]),
    );
    const notificationsBefore = rig.notifications.length;
    // One good + one foreign record: nothing is applied, one resync.
    conn.handleSnapshot(
      snapshotMsg(PAIR, 1, [
        widgetRecord(),
        widgetRecord({ instanceId: "c07ad522-7a8a-4043-829d-e40c4e6d2299", type: "miroli.clock" }),
      ]),
    );
    expect(rig.store.getSnapshot().connections[0]).toMatchObject({
      status: "unknown",
      widgets: [],
    });
    expect(rig.resyncs).toHaveLength(1);
    expect(rig.notifications.length).toBeGreaterThan(notificationsBefore);

    // Type mismatch for a known UUID also rejects the whole package.
    conn.handleSnapshot(snapshotMsg(PAIR, 2, [widgetRecord({ type: "miroli.calendar" })]));
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("unknown");
    // Hidden widget UUID is not authoritative.
    conn.handleSnapshot(
      snapshotMsg(PAIR, 3, [widgetRecord({ instanceId: W3, type: "miroli.hidden" })]),
    );
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("unknown");
    // Unknown registry type is fine when it matches the page exactly.
    conn.handleChanged(changedMsg(PAIR, 2, [widgetRecord()], [])); // no base yet: still unknown
    conn.handleSnapshot(
      snapshotMsg(PAIR, 4, [
        widgetRecord(),
        widgetRecord({
          instanceId: W2,
          type: "miroli.future-widget",
          state: "unavailable",
          health: null,
          code: "widget-type-unavailable",
        }),
      ]),
    );
    // W2 on the page is miroli.calendar, so the mismatched package above stays rejected;
    // a subset with only the correct record recovers.
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("unknown");
    conn.handleSnapshot(snapshotMsg(PAIR, 5, [widgetRecord()]));
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("ready");
    conn.destroy();
  });

  it("allows subsets (other orientation), empty snapshots and rejects oversized deltas", () => {
    const { conn, store } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, []));
    expect(store.getSnapshot().connections[0]).toMatchObject({ status: "ready", widgets: [] });
    // Subset: only one of two page widgets.
    conn.handleChanged(
      changedMsg(PAIR, 2, [widgetRecord({ instanceId: W2, type: "miroli.calendar" })], []),
    );
    expect(store.getSnapshot().connections[0]?.widgets).toHaveLength(1);
    // Removed UUID outside the page rejects the whole delta.
    conn.handleChanged(
      changedMsg(PAIR, 3, [widgetRecord()], ["c07ad522-7a8a-4043-829d-e40c4e6d2299"]),
    );
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    conn.destroy();
  });

  it("a damaged current packet drops ready and starts one bounded resync chain", () => {
    const { conn, store, resyncs, clock } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    conn.handleChanged({
      ...PAIR,
      diagnosticsSequence: 2,
      upserted: [{ broken: true }],
      removed: [],
    });
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    expect(resyncs).toHaveLength(1);
    // Flood of bad current packets: no acceleration, no extra resyncs.
    for (let i = 0; i < 50; i++) {
      conn.handleChanged({ ...PAIR, diagnosticsSequence: 99, upserted: "x", removed: [] });
      conn.handleSnapshot({ ...PAIR, diagnosticsSequence: 99, widgets: [{ nope: 1 }] });
    }
    expect(resyncs).toHaveLength(1);
    expect(clock.pending).toBe(1);
    conn.destroy();
  });
});

describe("MC-003H3 store: deadlines and recovery chain", () => {
  it("first-snapshot deadline at exactly 10s, then resyncs at 10/50/180/310s", () => {
    const { conn, clock, resyncs, store } = readyRig();
    expect(clock.pending).toBe(1);
    clock.advance(9_999);
    expect(resyncs).toEqual([]);
    clock.advance(1); // t=10s: first resync
    expect(resyncs).toHaveLength(1);
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    clock.advance(39_999); // 10s window + 30s pause not yet complete
    expect(resyncs).toHaveLength(1);
    clock.advance(1); // t=50s
    expect(resyncs).toHaveLength(2);
    clock.advance(129_999);
    expect(resyncs).toHaveLength(2);
    clock.advance(1); // t=180s
    expect(resyncs).toHaveLength(3);
    clock.advance(129_999);
    expect(resyncs).toHaveLength(3);
    clock.advance(1); // t=310s
    expect(resyncs).toHaveLength(4);
    expect(resyncs.every((r) => r.streamId === STREAM && r.displaySequence === 1)).toBe(true);
    conn.destroy();
    expect(clock.pending).toBe(0);
  });

  it("a valid snapshot cancels the chain and resets the stage; stale callbacks stay inert", () => {
    const { conn, clock, resyncs, store } = readyRig();
    clock.advance(10_000); // resync 1 sent, window running
    expect(resyncs).toHaveLength(1);
    const staleCallbacks = clock.callbacks();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    for (const cb of staleCallbacks) cb(); // cancelled window timer fired late
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    clock.advance(89_999);
    expect(resyncs).toHaveLength(1);
    clock.advance(1); // validity expiry: fresh chain, first pause ahead
    expect(resyncs).toHaveLength(2);
    clock.advance(39_999);
    expect(resyncs).toHaveLength(2);
    clock.advance(1); // 10s window + 30s first pause
    expect(resyncs).toHaveLength(3);
    conn.destroy();
  });

  it("recovery during a pause cancels the chain; pair change cancels everything", () => {
    const { conn, clock, resyncs, store } = readyRig();
    clock.advance(50_000); // two resyncs sent
    expect(resyncs).toHaveLength(2);
    conn.noteSent(recovery(STREAM, 2));
    expect(clock.pending).toBe(0);
    clock.advance(600_000);
    expect(resyncs).toHaveLength(2);
    expect(store.getSnapshot().connections[0]?.status).toBe("recovery");

    conn.noteSent(ready(STREAM, 3));
    expect(clock.pending).toBe(1);
    clock.advance(5_000);
    conn.noteSent(ready(STREAM, 4));
    clock.advance(9_999);
    expect(resyncs).toHaveLength(2);
    clock.advance(1);
    expect(resyncs).toHaveLength(3);
    expect(resyncs.at(-1)).toEqual({ streamId: STREAM, displaySequence: 4 });
    conn.destroy();
  });

  it("system-clock jumps do not drive expiry (monotonic injected clock only)", () => {
    const { conn, clock, store } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60_000;
    try {
      clock.advance(1_000);
      expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    } finally {
      Date.now = realNow;
    }
    conn.destroy();
  });
});

describe("MC-003H3 store: subscribers, isolation and load", () => {
  it("snapshot+subscribe are consistent; subscriber errors and mid-delivery unsubscribe are isolated", () => {
    const { conn, store } = readyRig();
    const seen: string[] = [];
    const unsubscribeBadRef: { fn: (() => void) | undefined } = { fn: undefined };
    unsubscribeBadRef.fn = store.subscribe(() => {
      unsubscribeBadRef.fn?.();
      throw new Error("subscriber boom");
    });
    const unsubscribe = store.subscribe((n) => {
      seen.push(n.type === "removed" ? "removed" : `${n.type}:${n.status}:${n.widgets.length}`);
    });
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    expect(seen).toContain("changed:ready:1");
    // Returned data is independent of later store changes.
    const before = store.getSnapshot();
    conn.handleChanged(
      changedMsg(PAIR, 2, [widgetRecord({ health: "warning", code: "data-stale" })], []),
    );
    expect(before.connections[0]?.widgets[0]?.health).toBe("ok");
    expect(Object.isFrozen(before.connections[0]?.widgets[0])).toBe(true);
    unsubscribe();
    unsubscribe(); // idempotent
    conn.handleChanged(changedMsg(PAIR, 3, [widgetRecord()], []));
    expect(seen.filter((s) => s.includes("ready")).length).toBe(2);
    const seenCount = seen.length;
    conn.destroy();
    expect(seen).toHaveLength(seenCount); // unsubscribed before removal: no "removed" either
  });

  it("two connections keep independent health for the same UUID; removal notifies", () => {
    const rig = makeRig();
    const a = rig.connect();
    const b = rig.connect();
    a.noteSent(ready(STREAM, 1));
    b.noteSent(ready(STREAM, 1));
    a.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    b.handleSnapshot(
      snapshotMsg(PAIR, 1, [widgetRecord({ health: "error", code: "widget-error" })]),
    );
    const connections = rig.store.getSnapshot().connections;
    expect(connections).toHaveLength(2);
    expect(new Set(connections.map((c) => c.key)).size).toBe(2);
    expect(connections.find((c) => c.key === a.key)?.widgets[0]?.health).toBe("ok");
    expect(connections.find((c) => c.key === b.key)?.widgets[0]?.health).toBe("error");

    const bKey = b.key;
    b.destroy();
    b.destroy();
    expect(rig.store.getSnapshot().connections.map((c) => c.key)).toEqual([a.key]);
    expect(rig.notifications.at(-1)).toEqual({ type: "removed", connectionKey: bKey });
    // Destroyed connection handlers are inert.
    b.handleSnapshot(snapshotMsg(PAIR, 9, [widgetRecord()]));
    expect(rig.store.getSnapshot().connections).toHaveLength(1);
    a.destroy();
    expect(rig.store.getSnapshot().connections).toEqual([]);
  });

  it("a connection without participation permission is fully inert", () => {
    const rig = makeRig();
    let allowed = true;
    const conn = rig.connect(() => allowed);
    conn.noteSent(ready(STREAM, 1));
    allowed = false;
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    expect(rig.store.getSnapshot().connections).toEqual([]);
    expect(rig.clock.pending).toBe(0);
    rig.clock.advance(10_000);
    expect(rig.resyncs).toEqual([]); // resync requires participation too
    conn.destroy();
  });

  it("survives 100 connect/disconnect cycles and 1000 changes with no leftover timers", () => {
    const rig = makeRig();
    for (let cycle = 0; cycle < 100; cycle++) {
      const conn = rig.connect();
      conn.noteSent(ready(STREAM, 1));
      conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
      conn.destroy();
      expect(rig.store.getSnapshot().connections).toEqual([]);
      expect(rig.clock.pending).toBe(0);
    }
    const conn = rig.connect();
    conn.noteSent(ready(STREAM, 1));
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    for (let i = 2; i <= 1001; i++) {
      conn.handleChanged(
        changedMsg(
          PAIR,
          i,
          [widgetRecord(i % 2 === 0 ? { health: "warning", code: "data-stale" } : {})],
          [],
        ),
      );
    }
    const widgets = rig.store.getSnapshot().connections[0]?.widgets ?? [];
    expect(widgets).toHaveLength(1);
    expect(widgets[0]?.health).toBe("ok"); // i=1001 odd
    expect(rig.clock.pending).toBe(1); // single validity timer
    conn.destroy();
    expect(rig.clock.pending).toBe(0);
    rig.store.destroy();
    expect(rig.store.getSnapshot().connections).toEqual([]);
  });

  it("store.destroy cancels every connection timer and subscription effect", () => {
    const rig = makeRig();
    const a = rig.connect();
    const b = rig.connect();
    a.noteSent(ready(STREAM, 1));
    b.noteSent(ready(STREAM, 1));
    a.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    expect(rig.clock.pending).toBe(2);
    rig.store.destroy();
    expect(rig.clock.pending).toBe(0);
    expect(rig.store.getSnapshot().connections).toEqual([]);
    rig.clock.advance(600_000);
    expect(rig.resyncs).toEqual([]);
    a.handleSnapshot(snapshotMsg(PAIR, 2, [widgetRecord()])); // inert after destroy
    expect(rig.store.getSnapshot().connections).toEqual([]);
  });

  it("attachDisplayDiagnostics binds the three events and removes them on cleanup", () => {
    const rig = makeRig();
    const conn = rig.connect();
    conn.noteSent(ready(STREAM, 1));
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const socket = {
      connected: true,
      on(event: string, listener: (...args: unknown[]) => void): void {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      },
      off(event: string, listener: (...args: unknown[]) => void): void {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((l) => l !== listener),
        );
      },
      emit: (): void => undefined,
    };
    const cleanup = attachDisplayDiagnostics(socket, conn);
    for (const event of [
      SOCKET_EVENTS.displayDiagnosticsSnapshot,
      SOCKET_EVENTS.displayDiagnosticsChanged,
      SOCKET_EVENTS.displayDiagnosticsHeartbeat,
    ]) {
      expect(listeners.get(event)).toHaveLength(1);
    }
    listeners.get(SOCKET_EVENTS.displayDiagnosticsSnapshot)?.[0]?.(
      snapshotMsg(PAIR, 1, [widgetRecord()]),
    );
    expect(rig.store.getSnapshot().connections[0]?.status).toBe("ready");
    cleanup();
    cleanup();
    for (const event of [
      SOCKET_EVENTS.displayDiagnosticsSnapshot,
      SOCKET_EVENTS.displayDiagnosticsChanged,
      SOCKET_EVENTS.displayDiagnosticsHeartbeat,
    ]) {
      expect(listeners.get(event)).toHaveLength(0);
    }
    expect(rig.store.getSnapshot().connections).toEqual([]);
    expect(rig.clock.pending).toBe(0);
  });
});

describe("H3 publication and recovery boundaries", () => {
  it("ignores damaged stale bodies without resetting the validity deadline", () => {
    const { conn, store, clock, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 2, [widgetRecord()]));
    clock.advance(50000);
    conn.handleSnapshot({ ...PAIR, diagnosticsSequence: 1, widgets: null });
    conn.handleChanged({ ...PAIR, diagnosticsSequence: 2, removed: null });
    conn.handleHeartbeat({ ...PAIR, diagnosticsSequence: 1, extra: true });
    expect(store.getSnapshot().connections[0]?.status).toBe("ready");
    expect(resyncs).toHaveLength(0);
    clock.advance(40000);
    expect(resyncs).toHaveLength(1);
    store.destroy();
  });

  it("rejects extra arguments on an attributable current packet", () => {
    const { conn, store, resyncs } = readyRig();
    conn.handleSnapshot(snapshotMsg(PAIR, 1, []));
    conn.handleChanged(changedMsg(PAIR, 2, [widgetRecord()], []), "extra");
    expect(store.getSnapshot().connections[0]?.status).toBe("unknown");
    expect(resyncs).toHaveLength(1);
    store.destroy();
  });

  it("checks page bounds before visiting snapshot or delta elements", () => {
    const { conn, store, resyncs } = readyRig();
    let reads = 0;
    const entries = [widgetRecord(), widgetRecord()];
    Object.defineProperty(entries, 0, {
      get() {
        reads++;
        return widgetRecord();
      },
    });
    conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
    conn.handleChanged(changedMsg(PAIR, 2, entries, [W2]));
    entries.push(widgetRecord());
    conn.handleSnapshot(snapshotMsg(PAIR, 3, entries));
    expect(reads).toBe(0);
    expect(resyncs).toHaveLength(1);
    store.destroy();
  });

  it("keeps a second subscriber in sync when the first removes the connection", () => {
    const { conn, store } = readyRig();
    const seen: string[] = [];
    store.subscribe((n) => {
      if (n.type === "changed") conn.destroy();
    });
    store.subscribe((n) => {
      seen.push(n.type);
    });
    conn.handleSnapshot(snapshotMsg(PAIR, 1, []));
    expect(seen).toEqual(["changed", "removed"]);
    expect(store.getSnapshot().connections).toHaveLength(0);
    store.destroy();
  });

  it("keeps the validity timer when resync is answered synchronously", () => {
    const { store, clock } = makeRig();
    let count = 0;
    const conn: DisplayDiagnosticsConnection = store.createConnection({
      canParticipate: () => true,
      sendResync() {
        conn.handleSnapshot(snapshotMsg(PAIR, ++count, []));
      },
    });
    conn.noteSent(ready(STREAM, 1));
    clock.advance(10000);
    expect(count).toBe(1);
    clock.advance(89999);
    expect(count).toBe(1);
    clock.advance(1);
    expect(count).toBe(2);
    store.destroy();
  });
});

it("blocks a restart at the validity deadline before a delayed timer fires", () => {
  const { conn, clock, store } = readyRig();
  conn.handleSnapshot(snapshotMsg(PAIR, 1, [widgetRecord()]));
  clock.time = 89_999;
  expect(store.getRestartTarget(conn.key, W1)?.status).toBe("ready");
  clock.time++;
  expect(store.getRestartTarget(conn.key, W1)?.status).toBe("unknown");
  store.destroy();
});
