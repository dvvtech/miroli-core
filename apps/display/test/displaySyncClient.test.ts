import {
  parseDisplayState,
  SOCKET_EVENTS,
  type DisplayReadyState,
  type DisplayState,
  type ScreenTestPayload,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDisplaySyncClient,
  isLoopbackHostname,
  selectTransportsForHostname,
  type DisplaySyncClient,
  type DisplaySyncSnapshot,
  type DisplaySyncSocketLike,
  type DisplaySyncSocketOptions,
} from "../src/sync/displaySyncClient";

const STREAM_S = "11111111-1111-4111-8111-111111111111";
const STREAM_T = "22222222-2222-4222-8222-222222222222";
const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const PAGE_C = "83bf1634-35fe-4fd7-9523-65b0617d0188";
const PAGE_D = "83bf1634-35fe-4fd7-9523-65b0617d0189";

function ready(
  streamId: string,
  sequence: number,
  pageId: string,
  revision = 8,
): DisplayReadyState {
  return {
    status: "ready",
    streamId,
    sequence,
    revision,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: pageId, background: { color: "#000000" }, widgets: [] },
  };
}

function recovery(streamId: string, sequence: number): DisplayState {
  return { status: "recovery", streamId, sequence };
}

type Handler = (...args: unknown[]) => void;

class FakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  readonly emitted: { event: string; payload: unknown }[] = [];
  readonly frameCallbacks: Handler[] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  connected = false;

  on(event: string, listener: Handler): void {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(listener);
    this.listeners.set(event, set);
  }

  off(event: string, listener: Handler): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string, payload?: unknown): void {
    this.emitted.push({ event, payload });
  }

  connect(): void {
    this.connectCalls += 1;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    this.connected = false;
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  handlers(event: string): Handler[] {
    return [...(this.listeners.get(event) ?? [])];
  }

  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers(event)) handler(...args);
  }

  serverConnect(): void {
    this.connected = true;
    this.fire("connect");
  }

  serverDisconnect(reason = "transport close"): void {
    this.connected = false;
    this.fire("disconnect", reason);
  }

  serverConnectError(): void {
    this.fire("connect_error", new Error("refused"));
  }

  sendState(...args: unknown[]): void {
    this.fire(SOCKET_EVENTS.displayState, ...args);
  }

  sendGoodState(state: DisplayState): void {
    this.sendState(state);
  }
}

interface TimerEntry {
  id: number;
  at: number;
  callback: () => void;
}

class Harness {
  time = 0;
  hidden = false;
  maxPendingFrames = 0;
  readonly timerHistory: (() => void)[] = [];
  readonly frameHistory: (() => void)[] = [];
  #timers: TimerEntry[] = [];
  #frames = new Map<number, () => void>();
  #visibility = new Set<() => void>();
  #nextId = 1;

  now = (): number => this.time;

  setTimeout = (callback: () => void, delayMs: number): number => {
    const id = this.#nextId++;
    this.timerHistory.push(callback);
    this.#timers.push({ id, at: this.time + delayMs, callback });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.#timers = this.#timers.filter((timer) => timer.id !== handle);
  };

  requestFrame = (callback: () => void): number => {
    const id = this.#nextId++;
    this.#frames.set(id, callback);
    this.frameHistory.push(callback);
    this.maxPendingFrames = Math.max(this.maxPendingFrames, this.#frames.size);
    return id;
  };

  cancelFrame = (handle: unknown): void => {
    this.#frames.delete(handle as number);
  };

  isHidden = (): boolean => this.hidden;

  onVisibilityChange = (callback: () => void): (() => void) => {
    this.#visibility.add(callback);
    return () => {
      this.#visibility.delete(callback);
    };
  };

  environment() {
    return {
      now: this.now,
      setTimeout: this.setTimeout,
      clearTimeout: this.clearTimeout,
      requestFrame: this.requestFrame,
      cancelFrame: this.cancelFrame,
      isHidden: this.isHidden,
      onVisibilityChange: this.onVisibilityChange,
    };
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.#timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) break;
      this.#timers = this.#timers.filter((timer) => timer.id !== due.id);
      this.time = due.at;
      due.callback();
    }
    this.time = target;
  }

  runFrames(): void {
    const callbacks = [...this.#frames.values()];
    this.#frames.clear();
    for (const callback of callbacks) callback();
  }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    for (const callback of [...this.#visibility]) callback();
  }

  get pendingTimers(): number {
    return this.#timers.length;
  }

  get pendingFrames(): number {
    return this.#frames.size;
  }

  get visibilityListeners(): number {
    return this.#visibility.size;
  }
}

interface Rig {
  harness: Harness;
  socket: FakeSocket;
  client: DisplaySyncClient;
  pages: DisplayReadyState[];
  snapshots: DisplaySyncSnapshot[];
  screenTests: ScreenTestPayload[];
  socketOptions: DisplaySyncSocketOptions[];
}

function makeRig(
  overrides: {
    url?: string;
    onPage?: (page: DisplayReadyState) => void;
    onStateChange?: (snapshot: DisplaySyncSnapshot) => void;
  } = {},
): Rig {
  const harness = new Harness();
  const socket = new FakeSocket();
  const pages: DisplayReadyState[] = [];
  const snapshots: DisplaySyncSnapshot[] = [];
  const screenTests: ScreenTestPayload[] = [];
  const socketOptions: DisplaySyncSocketOptions[] = [];
  const client = createDisplaySyncClient({
    url: overrides.url ?? "http://127.0.0.1:3000",
    createSocket: (options) => {
      socketOptions.push(options);
      return socket;
    },
    environment: harness.environment(),
    onPage: (page) => {
      pages.push(page);
      overrides.onPage?.(page);
    },
    onStateChange: (snapshot) => {
      snapshots.push(snapshot);
      overrides.onStateChange?.(snapshot);
    },
    onScreenTest: (payload) => screenTests.push(payload),
  });
  return { harness, socket, client, pages, snapshots, screenTests, socketOptions };
}

/** Connects the transport and delivers the first snapshot of the attempt. */
function syncWith(rig: Rig, state: DisplayState): void {
  rig.socket.serverConnect();
  rig.socket.sendGoodState(state);
}

describe("transport selection", () => {
  it("starts polling-then-websocket only for loopback hosts", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]", "::1"]) {
      expect(isLoopbackHostname(host)).toBe(true);
      expect(selectTransportsForHostname(host)).toEqual(["polling", "websocket"]);
    }
    for (const host of ["192.168.0.112", "10.0.0.5", "miroli.local", "example.com"]) {
      expect(isLoopbackHostname(host)).toBe(false);
      expect(selectTransportsForHostname(host)).toEqual(["websocket"]);
    }
  });

  it("creates one socket with a single display kind and own retries", () => {
    const rig = makeRig({ url: "http://192.168.0.112:3000" });
    expect(rig.socket.connectCalls).toBe(0);
    rig.client.start();
    expect(rig.socketOptions).toHaveLength(1);
    expect(rig.socketOptions[0]).toMatchObject({
      path: "/socket.io",
      query: { kind: "display" },
      transports: ["websocket"],
      autoConnect: false,
      reconnection: false,
    });
    expect(rig.socket.connectCalls).toBe(1);
    rig.client.stop();
  });
});

describe("mandatory control sequence", () => {
  it("follows steps 1-8 exactly", () => {
    const rig = makeRig();
    const { client, harness, socket, pages } = rig;
    const shown = (): string[] => pages.map((page) => `${page.page.id}/${page.sequence}`);

    // Step 1: first snapshot on a fresh connection.
    client.start();
    expect(client.getSnapshot().status).toBe("connecting");
    socket.serverConnect();
    expect(client.getSnapshot().status).toBe("synchronizing");
    socket.sendGoodState(ready(STREAM_S, 1, PAGE_A, 8));
    expect(pages).toEqual([]);
    harness.runFrames();
    expect(shown()).toEqual([`${PAGE_A}/1`]);
    expect(client.getSnapshot()).toMatchObject({
      status: "ready",
      hasShownPage: true,
      lastConfirmedRevision: 8,
      confirmedStatus: "ready",
      lastAcceptedState: { streamId: STREAM_S, sequence: 1 },
      lastShownReadyState: { page: { id: PAGE_A } },
    });

    // Step 2: coalescing to the newest accepted, revision unchanged.
    socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    socket.sendGoodState(ready(STREAM_S, 5, PAGE_C));
    socket.sendGoodState(ready(STREAM_S, 4, PAGE_A));
    socket.sendGoodState(ready(STREAM_S, 5, PAGE_C));
    expect(harness.pendingFrames).toBe(1);
    harness.runFrames();
    expect(shown()).toEqual([`${PAGE_A}/1`, `${PAGE_C}/5`]);
    expect(client.getSnapshot().lastConfirmedRevision).toBe(8);

    // Step 3: a damaged sequence 9 is not accepted.
    const damaged = { ...ready(STREAM_S, 9, PAGE_C), rotation: 45 } as unknown;
    expect(parseDisplayState(damaged).success).toBe(false);
    socket.sendGoodState(damaged as DisplayState);
    socket.sendGoodState(ready(STREAM_S, 6, PAGE_B));
    // B is accepted and waits for its frame; nothing delivered yet.
    expect(pages).toHaveLength(2);
    expect(harness.pendingFrames).toBe(1);

    // Step 4: recovery applies immediately and cancels the pending B frame.
    const staleFrame = harness.frameHistory[harness.frameHistory.length - 1]!;
    socket.sendGoodState(recovery(STREAM_S, 7));
    expect(client.getSnapshot().status).toBe("recovery");
    expect(client.getSnapshot().lastShownReadyState?.page.id).toBe(PAGE_C);
    expect(harness.pendingFrames).toBe(0);
    staleFrame();
    socket.sendGoodState(ready(STREAM_S, 6, PAGE_B));
    harness.runFrames();
    expect(shown()).toEqual([`${PAGE_A}/1`, `${PAGE_C}/5`]);

    // Step 5: next ready on the same connection is delivered.
    socket.sendGoodState(ready(STREAM_S, 8, PAGE_A, 7));
    harness.runFrames();
    expect(shown()).toEqual([`${PAGE_A}/1`, `${PAGE_C}/5`, `${PAGE_A}/8`]);
    expect(client.getSnapshot()).toMatchObject({ status: "ready", lastConfirmedRevision: 7 });

    // Step 6: disconnect keeps the page; same pair on a new connection resyncs.
    socket.serverDisconnect();
    expect(client.getSnapshot()).toMatchObject({
      status: "disconnected",
      lastShownReadyState: { page: { id: PAGE_A } },
    });
    expect(client.getSnapshot().syncLostAt).toBeDefined();
    harness.advance(999);
    expect(socket.connectCalls).toBe(1);
    harness.advance(1);
    expect(socket.connectCalls).toBe(2);
    syncWith(rig, ready(STREAM_S, 8, PAGE_A, 7));
    harness.runFrames();
    expect(client.getSnapshot()).toMatchObject({
      status: "ready",
      syncLostAt: undefined,
      lastAcceptedState: { streamId: STREAM_S, sequence: 8 },
    });
    expect(shown().at(-1)).toBe(`${PAGE_A}/8`);

    const oldState = socket.handlers(SOCKET_EVENTS.displayState)[0]!;
    // Step 7: a foreign stream inside the connection is never shown.
    const pageCount = pages.length;
    socket.sendGoodState(ready(STREAM_T, 1, PAGE_B));
    harness.runFrames();
    expect(pages).toHaveLength(pageCount);
    expect(client.getSnapshot().status).toBe("disconnected");
    expect(harness.pendingTimers).toBe(1);

    // Step 8: new connection accepts the new stream; a late old-generation
    // event afterwards neither shows nor replaces the current pair.
    harness.advance(1000);
    expect(socket.connectCalls).toBe(3);
    syncWith(rig, ready(STREAM_T, 1, PAGE_B));
    harness.runFrames();
    expect(shown().at(-1)).toBe(`${PAGE_B}/1`);
    expect(client.getSnapshot().lastAcceptedState).toMatchObject({
      streamId: STREAM_T,
      sequence: 1,
    });
    oldState(ready(STREAM_S, 100, PAGE_C));
    expect(client.getSnapshot().status).toBe("ready");
    expect(harness.pendingTimers).toBe(0);
    harness.runFrames();
    expect(pages).toHaveLength(pageCount + 1);
    expect(client.getSnapshot().lastAcceptedState).toMatchObject({
      streamId: STREAM_T,
      sequence: 1,
    });

    client.stop();
    expect(harness.pendingTimers).toBe(0);
    expect(harness.pendingFrames).toBe(0);
  });

  it("applies recovery before a lower ready on the same connection (table step 4 order)", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_C));
    rig.harness.runFrames();
    rig.socket.sendGoodState(ready(STREAM_S, 6, PAGE_B));
    expect(rig.harness.pendingFrames).toBe(1);
    // Recovery seq 7: immediate, cancels the pending B frame.
    rig.socket.sendGoodState(recovery(STREAM_S, 7));
    expect(rig.client.getSnapshot().status).toBe("recovery");
    rig.harness.runFrames();
    rig.socket.sendGoodState(ready(STREAM_S, 6, PAGE_B));
    rig.harness.runFrames();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_C]);
    rig.client.stop();
  });
});

describe("attempt timeouts", () => {
  it("bounds one connection attempt to exactly 10 seconds", () => {
    const rig = makeRig();
    rig.client.start();
    rig.harness.advance(9_999);
    expect(rig.client.getSnapshot().status).toBe("connecting");
    expect(rig.socket.connectCalls).toBe(1);
    rig.harness.advance(1);
    expect(rig.client.getSnapshot().status).toBe("disconnected");
    expect(rig.socket.disconnectCalls).toBeGreaterThan(0);
    rig.harness.advance(999);
    expect(rig.socket.connectCalls).toBe(1);
    rig.harness.advance(1);
    expect(rig.socket.connectCalls).toBe(2);
    rig.client.stop();
  });

  it("gives a separate exact 10 second window for the first snapshot after connect", () => {
    const rig = makeRig();
    rig.client.start();
    rig.harness.advance(5_000);
    rig.socket.serverConnect();
    expect(rig.client.getSnapshot().status).toBe("synchronizing");
    rig.harness.advance(9_999);
    expect(rig.client.getSnapshot().status).toBe("synchronizing");
    rig.harness.advance(1);
    expect(rig.client.getSnapshot().status).toBe("disconnected");
    rig.client.stop();
  });

  it("cancels the snapshot window immediately on the first valid recovery or ready", () => {
    for (const first of [recovery(STREAM_S, 1), ready(STREAM_S, 1, PAGE_A)]) {
      const rig = makeRig();
      rig.client.start();
      rig.socket.serverConnect();
      rig.harness.advance(9_999);
      rig.socket.sendGoodState(first);
      rig.harness.advance(60_000);
      expect(rig.socket.disconnectCalls).toBe(0);
      if (first.status === "recovery") {
        expect(rig.client.getSnapshot().status).toBe("recovery");
        expect(rig.client.getSnapshot().hasShownPage).toBe(false);
        expect(rig.pages).toEqual([]);
      } else {
        // Accepted but still waiting for a frame while time passes: no
        // false snapshot timeout may fire.
        expect(rig.client.getSnapshot().status).toBe("synchronizing");
        rig.harness.runFrames();
        expect(rig.client.getSnapshot().status).toBe("ready");
      }
      rig.client.stop();
    }
  });

  it("lets invalid data and wrong argument counts neither advance nor extend anything", () => {
    const rig = makeRig();
    rig.client.start();
    rig.socket.serverConnect();
    rig.harness.advance(5_000);
    rig.socket.sendState();
    rig.socket.sendState(ready(STREAM_S, 1, PAGE_A), recovery(STREAM_S, 2));
    rig.socket.sendGoodState({ status: "ready" } as unknown as DisplayState);
    rig.harness.advance(4_999);
    expect(rig.client.getSnapshot().status).toBe("synchronizing");
    rig.harness.advance(1);
    expect(rig.client.getSnapshot().status).toBe("disconnected");
    expect(rig.pages).toEqual([]);
    rig.client.stop();
  });

  it("ignores a snapshot arriving before transport connect", () => {
    const rig = makeRig();
    rig.client.start();
    rig.socket.sendGoodState(ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    expect(rig.pages).toEqual([]);
    rig.socket.serverConnect();
    rig.socket.sendGoodState(ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    expect(rig.pages).toHaveLength(1);
    rig.client.stop();
  });
});

describe("retries and loss accounting", () => {
  it("keeps syncLostAt continuous across handshakes without a snapshot", () => {
    const rig = makeRig();
    rig.client.start();
    const startedAt = rig.client.getSnapshot().startedAt;
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.harness.advance(2_000);
    rig.socket.serverDisconnect("io server disconnect");
    const lostAt = rig.client.getSnapshot().syncLostAt;
    expect(lostAt).toBe(rig.harness.time);
    // Several attempts: connect timeout, connect_error, snapshot timeout.
    for (let round = 0; round < 4; round += 1) {
      rig.harness.advance(5_000);
      const before = rig.socket.connectCalls;
      rig.harness.advance(60_000);
      expect(rig.socket.connectCalls).toBeGreaterThan(before);
      if (round % 2 === 0) {
        rig.socket.serverConnect();
        rig.harness.advance(10_000);
      } else {
        rig.socket.serverConnectError();
      }
      expect(rig.client.getSnapshot().syncLostAt).toBe(lostAt);
      expect(rig.client.getSnapshot().startedAt).toBe(startedAt);
      expect(rig.client.getSnapshot().lastShownReadyState?.page.id).toBe(PAGE_A);
    }
    expect(rig.harness.time - (lostAt ?? 0)).toBeGreaterThan(30_000);
    rig.client.stop();
  });

  it("backs off 1s, 2s, 4s, then caps at 5s without parallel timers", () => {
    const rig = makeRig();
    rig.client.start();
    const expectRetryAfter = (delay: number): void => {
      const calls = rig.socket.connectCalls;
      expect(rig.harness.pendingTimers).toBe(1);
      rig.harness.advance(delay - 1);
      expect(rig.socket.connectCalls).toBe(calls);
      rig.harness.advance(1);
      expect(rig.socket.connectCalls).toBe(calls + 1);
    };
    // Attempt 1 times out connecting.
    rig.harness.advance(10_000);
    expectRetryAfter(1_000);
    // Attempt 2 refused.
    rig.socket.serverConnectError();
    expectRetryAfter(2_000);
    // Attempt 3 drops during connect (disconnect without ever connecting).
    rig.socket.serverDisconnect();
    expectRetryAfter(4_000);
    // Attempt 4: capped.
    rig.socket.serverConnectError();
    expectRetryAfter(5_000);
    // Attempt 5: still capped, and simultaneous failure causes stay single.
    rig.socket.serverConnectError();
    rig.socket.serverDisconnect();
    rig.harness.advance(5_000);
    expect(rig.socket.connectCalls).toBe(6);
    expect(rig.harness.pendingTimers).toBe(1);
    rig.client.stop();
    expect(rig.harness.pendingTimers).toBe(0);
  });

  it("resets the backoff after a synchronisation", () => {
    const rig = makeRig();
    rig.client.start();
    rig.harness.advance(10_000);
    rig.harness.advance(1_000);
    rig.socket.serverConnectError();
    rig.harness.advance(2_000);
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.socket.serverDisconnect();
    const calls = rig.socket.connectCalls;
    rig.harness.advance(999);
    expect(rig.socket.connectCalls).toBe(calls);
    rig.harness.advance(1);
    expect(rig.socket.connectCalls).toBe(calls + 1);
    rig.client.stop();
  });

  it("keeps the confirmed recovery visible for indicator priority after a disconnect", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.socket.sendGoodState(recovery(STREAM_S, 2));
    expect(rig.client.getSnapshot().confirmedStatus).toBe("recovery");
    rig.socket.serverDisconnect();
    expect(rig.client.getSnapshot()).toMatchObject({
      status: "disconnected",
      confirmedStatus: "recovery",
      lastShownReadyState: { page: { id: PAGE_A } },
      lastConfirmedRevision: 8,
    });
    rig.client.stop();
  });
});

describe("hidden tab and frames", () => {
  it("defers delivery while hidden and delivers only the freshest on return", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.harness.setHidden(true);
    rig.socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    rig.socket.sendGoodState(ready(STREAM_S, 3, PAGE_C));
    rig.harness.advance(20_000);
    expect(rig.pages).toHaveLength(1);
    expect(rig.harness.pendingFrames).toBe(0);
    rig.harness.setHidden(false);
    expect(rig.harness.pendingFrames).toBe(1);
    rig.harness.runFrames();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_A, PAGE_C]);
    rig.client.stop();
  });

  it("applies recovery immediately while hidden and never resurrects the cancelled page", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.harness.setHidden(true);
    rig.socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    rig.socket.sendGoodState(recovery(STREAM_S, 3));
    expect(rig.client.getSnapshot().status).toBe("recovery");
    rig.harness.setHidden(false);
    rig.harness.runFrames();
    for (const callback of rig.harness.frameHistory) callback();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_A]);
    // The next ready on the same connection is shown normally.
    rig.socket.sendGoodState(ready(STREAM_S, 4, PAGE_D));
    rig.harness.runFrames();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_A, PAGE_D]);
    rig.client.stop();
  });

  it("does not deliver a frame scheduled before hiding when it fires while hidden", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    const scheduled = rig.harness.frameHistory.at(-1)!;
    rig.harness.setHidden(true);
    scheduled();
    expect(rig.pages).toEqual([]);
    rig.harness.setHidden(false);
    rig.harness.runFrames();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_A]);
    rig.client.stop();
  });

  it("cancels an unconfirmed frame on disconnect", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    const scheduled = rig.harness.frameHistory.at(-1)!;
    rig.socket.serverDisconnect();
    scheduled();
    rig.harness.runFrames();
    expect(rig.pages.map((page) => page.page.id)).toEqual([PAGE_A]);
    rig.client.stop();
  });
});

describe("screen:test", () => {
  it("only receives tests before the first page, in ready and recovery", () => {
    const { client, socket, screenTests, harness } = makeRig();
    client.start();
    socket.serverConnect();
    socket.fire(SOCKET_EVENTS.screenTest, { requestedAt: 1 });
    expect(harness.pendingTimers).toBe(1);
    socket.sendState(ready(STREAM_S, 1, PAGE_A));
    harness.runFrames();
    socket.sendState(ready(STREAM_S, 2, PAGE_B));
    const before = client.getSnapshot();
    socket.fire(SOCKET_EVENTS.screenTest, { requestedAt: 2 });
    expect(client.getSnapshot()).toEqual(before);
    expect(harness.pendingFrames).toBe(1);
    socket.sendState(recovery(STREAM_S, 3));
    socket.fire(SOCKET_EVENTS.screenTest, { requestedAt: 3 });
    socket.fire(SOCKET_EVENTS.screenTest, "garbage");
    expect(client.getSnapshot().status).toBe("recovery");
    client.stop();
    socket.fire(SOCKET_EVENTS.screenTest, { requestedAt: 4 });
    expect(screenTests).toEqual([{ requestedAt: 1 }, { requestedAt: 2 }, { requestedAt: 3 }]);
    expect(socket.emitted).toEqual([]);
  });
});

describe("start/stop lifecycle", () => {
  it("ignores repeated starts and removes every owned handler on stop", () => {
    const rig = makeRig();
    rig.client.start();
    rig.client.start();
    rig.client.start();
    expect(rig.socket.connectCalls).toBe(1);
    for (const event of [
      "connect",
      "disconnect",
      "connect_error",
      SOCKET_EVENTS.displayState,
      SOCKET_EVENTS.screenTest,
    ]) {
      expect(rig.socket.listenerCount(event)).toBe(1);
    }
    expect(rig.harness.visibilityListeners).toBe(1);
    rig.client.stop();
    rig.client.close();
    for (const event of [
      "connect",
      "disconnect",
      "connect_error",
      SOCKET_EVENTS.displayState,
      SOCKET_EVENTS.screenTest,
    ]) {
      expect(rig.socket.listenerCount(event)).toBe(0);
    }
    expect(rig.harness.visibilityListeners).toBe(0);
    expect(rig.harness.pendingTimers).toBe(0);
    expect(rig.harness.pendingFrames).toBe(0);
  });

  it("makes no delayed call after stop during connect wait, retry wait or frame wait", () => {
    // During the connect attempt.
    const a = makeRig();
    a.client.start();
    a.client.stop();
    a.harness.advance(120_000);
    a.harness.runFrames();
    expect(a.socket.connectCalls).toBe(1);
    expect(a.pages).toEqual([]);
    expect(a.client.getSnapshot().status).toBe("disconnected");

    // During the retry wait.
    const b = makeRig();
    b.client.start();
    b.harness.advance(10_000);
    b.client.stop();
    b.harness.advance(120_000);
    expect(b.socket.connectCalls).toBe(1);

    // During the snapshot window.
    const c = makeRig();
    c.client.start();
    c.socket.serverConnect();
    c.client.stop();
    c.harness.advance(120_000);
    expect(c.socket.connectCalls).toBe(1);

    // While a frame is pending; even a forcibly invoked stale callback is inert.
    const d = makeRig();
    d.client.start();
    syncWith(d, ready(STREAM_S, 1, PAGE_A));
    const stale = d.harness.frameHistory.at(-1)!;
    d.client.stop();
    d.client.stop();
    stale();
    d.harness.runFrames();
    d.harness.advance(120_000);
    expect(d.pages).toEqual([]);
    expect(d.harness.pendingTimers).toBe(0);
  });

  it("stays disconnected when the consumer stops from inside onPage", () => {
    const rig = makeRig({ onPage: () => rigRef.client.stop() });
    const rigRef = rig;
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    expect(rig.pages).toHaveLength(1);
    expect(rig.client.getSnapshot()).toMatchObject({ status: "disconnected", running: false });
    rig.harness.advance(60_000);
    expect(rig.socket.connectCalls).toBe(1);
  });

  it("stays stopped when the consumer stops from a state-change listener", () => {
    const rig = makeRig({
      onStateChange: (snapshot) => {
        if (snapshot.status === "synchronizing") rigRef?.client.stop();
      },
    });
    const rigRef = rig;
    rig.client.start();
    rig.socket.serverConnect();
    expect(rig.client.getSnapshot().running).toBe(false);
    rig.socket.sendGoodState(ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.harness.advance(60_000);
    expect(rig.pages).toEqual([]);
    expect(rig.socket.connectCalls).toBe(1);
  });

  it("does not let a stale failure touch a restarted attempt from a listener", () => {
    let restarted = false;
    let disconnectCallsAtRestart = -1;
    const rig = makeRig({
      onStateChange: (snapshot) => {
        if (snapshot.status === "disconnected" && !restarted) {
          restarted = true;
          rig.client.stop();
          rig.client.start();
          disconnectCallsAtRestart = rig.socket.disconnectCalls;
        }
      },
    });
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    rig.socket.serverDisconnect();
    expect(restarted).toBe(true);
    // The original failure added no disconnect and no second retry timer:
    // only the restarted attempt's connect timeout is pending.
    expect(rig.socket.disconnectCalls).toBe(disconnectCallsAtRestart);
    expect(rig.socket.connectCalls).toBe(2);
    expect(rig.client.getSnapshot().status).toBe("connecting");
    expect(rig.harness.pendingTimers).toBe(1);
    rig.client.stop();
  });

  it("protects internal state from mutated snapshots and delivered pages", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    const delivered = rig.pages[0]!;
    delivered.sequence = 999;
    delivered.page.id = PAGE_B;
    const snapshot = rig.client.getSnapshot();
    snapshot.lastAcceptedState!.sequence = 555;
    snapshot.lastShownReadyState!.page.background.color = "#ffffff";
    const fresh = rig.client.getSnapshot();
    expect(fresh.lastAcceptedState?.sequence).toBe(1);
    expect(fresh.lastShownReadyState?.sequence).toBe(1);
    expect(fresh.lastShownReadyState?.page.id).toBe(PAGE_A);
    expect(fresh.lastShownReadyState?.page.background.color).toBe("#000000");
    // The next accepted sequence is judged against the untampered number.
    rig.socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    rig.harness.runFrames();
    expect(rig.pages.at(-1)?.page.id).toBe(PAGE_B);
    rig.client.stop();
  });

  it("does not let a throwing consumer break synchronisation or other listeners", () => {
    const harness = new Harness();
    const socket = new FakeSocket();
    const seen: DisplaySyncSnapshot[] = [];
    const client = createDisplaySyncClient({
      url: "http://127.0.0.1:3000",
      createSocket: () => socket,
      environment: harness.environment(),
      onPage: () => {
        throw new Error("consumer boom");
      },
      onStateChange: () => {
        throw new Error("listener boom");
      },
    });
    client.subscribe((snapshot) => seen.push(snapshot));
    client.start();
    socket.serverConnect();
    socket.sendGoodState(ready(STREAM_S, 1, PAGE_A));
    harness.runFrames();
    expect(client.getSnapshot().status).toBe("ready");
    expect(seen.at(-1)?.status).toBe("ready");
    client.stop();
  });
});

describe("load cycles", () => {
  it("survives 100 reconnect cycles with stable listeners and no leftover timers", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    for (let cycle = 0; cycle < 100; cycle += 1) {
      rig.socket.serverDisconnect();
      rig.harness.advance(1_000);
      syncWith(rig, ready(STREAM_S, 1, PAGE_A));
      rig.harness.runFrames();
      expect(rig.client.getSnapshot().status).toBe("ready");
    }
    expect(rig.pages).toHaveLength(101);
    expect(rig.pages.every((page) => page.sequence === 1)).toBe(true);
    for (const event of [
      "connect",
      "disconnect",
      "connect_error",
      SOCKET_EVENTS.displayState,
      SOCKET_EVENTS.screenTest,
    ]) {
      expect(rig.socket.listenerCount(event)).toBe(1);
    }
    expect(rig.harness.visibilityListeners).toBe(1);
    expect(rig.harness.maxPendingFrames).toBeLessThanOrEqual(1);
    const stale = rig.harness.frameHistory.at(-1)!;
    rig.client.stop();
    stale();
    expect(rig.harness.pendingTimers).toBe(0);
    expect(rig.harness.pendingFrames).toBe(0);
    expect(rig.socket.listenerCount(SOCKET_EVENTS.displayState)).toBe(0);
  });

  it("coalesces 20 snapshots per second over 60 virtual seconds to the final sequence", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    let sequence = 1;
    for (let second = 0; second < 60; second += 1) {
      for (let burst = 0; burst < 20; burst += 1) {
        sequence += 1;
        rig.socket.sendGoodState(ready(STREAM_S, sequence, PAGE_B));
        rig.harness.advance(50);
      }
      rig.harness.runFrames();
    }
    expect(sequence).toBe(1201);
    expect(rig.client.getSnapshot().lastAcceptedState?.sequence).toBe(1201);
    expect(rig.client.getSnapshot().lastShownReadyState?.sequence).toBe(1201);
    expect(rig.harness.maxPendingFrames).toBe(1);
    expect(rig.pages).toHaveLength(61);
    rig.client.stop();
    expect(rig.harness.pendingTimers).toBe(0);
    expect(rig.harness.pendingFrames).toBe(0);
  });
});

describe("MC-003G4-R1 generation isolation", () => {
  it("ignores an old listener even when the new connection has the same stream", () => {
    const { client, socket, harness, pages, screenTests } = makeRig();
    client.start();
    socket.serverConnect();
    socket.sendState(ready(STREAM_S, 1, PAGE_A));
    harness.runFrames();
    const oldState = socket.handlers(SOCKET_EVENTS.displayState)[0]!;
    const oldTest = socket.handlers(SOCKET_EVENTS.screenTest)[0]!;
    const oldDisconnect = socket.handlers("disconnect")[0]!;
    socket.serverDisconnect();
    harness.advance(1000);
    socket.serverConnect();
    socket.sendGoodState(ready(STREAM_S, 2, PAGE_B));
    oldState(ready(STREAM_S, 100, PAGE_C));
    oldTest({ requestedAt: 1 });
    harness.runFrames();
    oldDisconnect();
    expect(pages.map((p) => p.page.id)).toEqual([PAGE_A, PAGE_B]);
    expect(screenTests).toEqual([]);
    expect(client.getSnapshot().status).toBe("ready");
    expect(harness.pendingTimers).toBe(0);
    client.stop();
  });

  it("ignores a previous connect during a new attempt", () => {
    const { client, socket, harness } = makeRig();
    client.start();
    const connect = socket.handlers("connect")[0]!;
    socket.serverConnectError();
    harness.advance(1000);
    connect();
    expect(client.getSnapshot().status).toBe("connecting");
    client.stop();
  });

  it.each(["connect", "snapshot", "retry"])(
    "a stale %s timer cannot orphan its successor",
    (phase) => {
      const { client, socket, harness } = makeRig();
      client.start();
      if (phase === "snapshot") socket.serverConnect();
      if (phase === "retry") socket.serverConnectError();
      const stale = harness.timerHistory.at(-1)!;
      if (phase !== "retry") socket.serverDisconnect();
      harness.advance(1000);
      if (phase === "snapshot") socket.serverConnect();
      if (phase === "retry") socket.serverConnectError();
      stale();
      client.stop();
      expect(harness.pendingTimers).toBe(0);
    },
  );

  it("preserves recovery accepted during onPage", () => {
    const rig = makeRig({ onPage: () => rig.socket.sendState(recovery(STREAM_S, 2)) });
    rig.client.start();
    syncWith(rig, ready(STREAM_S, 1, PAGE_A));
    rig.harness.runFrames();
    expect(rig.client.getSnapshot()).toMatchObject({
      status: "recovery",
      confirmedStatus: "recovery",
      lastShownReadyState: { sequence: 1 },
    });
    rig.client.stop();
  });

  it("reports restored synchronisation without waiting for a visible frame", () => {
    const rig = makeRig();
    rig.client.start();
    syncWith(rig, recovery(STREAM_S, 1));
    rig.socket.serverDisconnect();
    rig.harness.advance(1000);
    rig.harness.setHidden(true);
    syncWith(rig, ready(STREAM_S, 2, PAGE_A));
    expect(rig.snapshots.at(-1)).toMatchObject({
      status: "synchronizing",
      confirmedStatus: "ready",
      syncLostAt: undefined,
      hasShownPage: false,
    });
    expect(rig.harness.pendingTimers).toBe(0);
    expect(rig.pages).toEqual([]);
    rig.client.stop();
  });

  it("arms the first-snapshot timer before notifying synchronous listeners", () => {
    const rig = makeRig({
      onStateChange: (s) => {
        if (s.status === "synchronizing" && !s.confirmedStatus)
          rig.socket.sendState(recovery(STREAM_S, 1));
      },
    });
    rig.client.start();
    rig.socket.serverConnect();
    expect(rig.client.getSnapshot().status).toBe("recovery");
    expect(rig.harness.pendingTimers).toBe(0);
    rig.client.stop();
  });

  it("does not continue a stale notification after a synchronous stop", () => {
    const seen: string[] = [];
    const rig = makeRig({
      onStateChange: (s) => {
        if (s.status === "synchronizing") rig.client.stop();
      },
    });
    rig.client.subscribe((s) => seen.push(s.status));
    rig.client.start();
    rig.socket.serverConnect();
    expect(seen).toEqual(["connecting"]);
  });
});

it("releases the previous connection before creating a new transport", () => {
  const sockets: FakeSocket[] = [];
  const harness = new Harness();
  const client = createDisplaySyncClient({
    environment: harness.environment(),
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  client.start();
  const first = sockets[0]!;
  first.serverConnect();
  first.sendState(ready(STREAM_S, 1, PAGE_A));
  first.serverDisconnect();
  harness.advance(1000);
  expect(sockets).toHaveLength(2);
  expect(first.disconnectCalls).toBe(1);
  expect(first.listenerCount(SOCKET_EVENTS.displayState)).toBe(0);
  const second = sockets[1]!;
  second.serverConnect();
  first.sendState(ready(STREAM_S, 100, PAGE_C));
  second.sendState(ready(STREAM_T, 1, PAGE_B));
  harness.runFrames();
  expect(client.getSnapshot().lastShownReadyState?.page.id).toBe(PAGE_B);
  client.stop();
  expect(harness.visibilityListeners).toBe(0);
});
