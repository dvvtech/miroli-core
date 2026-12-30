import {
  SOCKET_EVENTS,
  type DisplayReadyState,
  type DisplayState,
  type DisplayWidgetDiagnostic,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDisplaySyncClient,
  type DisplaySyncClient,
  type DisplaySyncSocketLike,
} from "../src/sync/displaySyncClient";
import type {
  DisplayDiagnosticsChangePackage,
  DisplayDiagnosticsRecord,
  DisplayDiagnosticsSource,
} from "../src/sync/diagnosticsPublisher";

const STREAM = "11111111-1111-4111-8111-111111111111";
const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const AT = "2026-01-15T10:00:05.000Z";

function record(overrides: Partial<DisplayDiagnosticsRecord> = {}): DisplayDiagnosticsRecord {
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

type Handler = (...args: unknown[]) => void;

class FakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  readonly emitted: {
    event: string;
    payload: DisplayWidgetDiagnostic[] | Record<string, unknown>;
  }[] = [];

  on(event: string, listener: Handler): void {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: Handler): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, payload?: unknown): void {
    this.emitted.push({ event, payload: payload as never });
  }
  connect(): void {}
  disconnect(): void {}
  handlers(event: string): Handler[] {
    return [...(this.listeners.get(event) ?? [])];
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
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
  diagnosticsEvents(): { event: string; payload: never }[] {
    return this.emitted.filter((e) => e.event.startsWith("display:diagnostics:")) as never;
  }
}

class Harness {
  time = 0;
  hidden = false;
  #timers: { id: number; at: number; cb: () => void }[] = [];
  #frames = new Map<number, () => void>();
  #visibility = new Set<() => void>();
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
      onVisibilityChange: (cb: () => void) => {
        this.#visibility.add(cb);
        return () => {
          this.#visibility.delete(cb);
        };
      },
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
  runFrames(): void {
    const cbs = [...this.#frames.values()];
    this.#frames.clear();
    for (const cb of cbs) cb();
  }
  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    for (const cb of [...this.#visibility]) cb();
  }
  get pendingTimers(): number {
    return this.#timers.length;
  }
}

class FakeSource implements DisplayDiagnosticsSource {
  records = new Map<string, DisplayDiagnosticsRecord>();
  subscribeCalls = 0;
  #listeners = new Set<(change: DisplayDiagnosticsChangePackage) => void>();

  getDiagnosticsSnapshot(): readonly DisplayDiagnosticsRecord[] {
    return [...this.records.values()];
  }
  subscribeDiagnostics(listener: (change: DisplayDiagnosticsChangePackage) => void): () => void {
    this.subscribeCalls += 1;
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  set(rec: DisplayDiagnosticsRecord): void {
    this.records.set(rec.instanceId, rec);
    this.#notify({ upserted: [rec], removed: [] });
  }
  remove(id: string): void {
    this.records.delete(id);
    this.#notify({ upserted: [], removed: [id] });
  }
  #notify(change: DisplayDiagnosticsChangePackage): void {
    for (const listener of [...this.#listeners]) listener(change);
  }
  get listenerCount(): number {
    return this.#listeners.size;
  }
}

interface Rig {
  harness: Harness;
  sockets: FakeSocket[];
  source: FakeSource;
  client: DisplaySyncClient;
  applied: DisplayReadyState[];
  failNextApply: boolean;
}

function makeRig(): Rig {
  const harness = new Harness();
  const sockets: FakeSocket[] = [];
  const source = new FakeSource();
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
    diagnosticsSource: source,
    onPage: (page) => {
      if (rig.failNextApply) throw new Error("apply failed");
      applied.push(page);
    },
  });
  return rig;
}

function payloads(socket: FakeSocket): Record<string, unknown>[] {
  return socket.diagnosticsEvents().map((e) => e.payload as Record<string, unknown>);
}

describe("MC-003H3 publisher inside the G4 sync client", () => {
  it("sends snapshot 1 after apply, then increments on changes and resync", () => {
    const rig = makeRig();
    rig.source.set(record()); // before any subscription: only in the snapshot
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1));
    expect(socket.diagnosticsEvents()).toEqual([]); // not applied yet (no frame)
    rig.harness.runFrames();
    expect(payloads(socket)).toEqual([
      {
        streamId: STREAM,
        displaySequence: 1,
        diagnosticsSequence: 1,
        widgets: [record()],
      },
    ]);

    rig.source.set(record({ health: "warning", code: "data-stale" }));
    expect(payloads(socket).at(-1)).toMatchObject({
      diagnosticsSequence: 2,
      upserted: [record({ health: "warning", code: "data-stale" })],
    });
    expect(socket.diagnosticsEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayDiagnosticsChanged);

    rig.source.remove(W1);
    expect(payloads(socket).at(-1)).toMatchObject({ diagnosticsSequence: 3, removed: [W1] });

    // Ordinary time passing produces nothing before the 30s idle point.
    rig.harness.advance(29_999);
    expect(payloads(socket)).toHaveLength(3);
    rig.harness.advance(1); // heartbeat at 30s of silence, same number
    expect(socket.diagnosticsEvents().at(-1)?.event).toBe(
      SOCKET_EVENTS.displayDiagnosticsHeartbeat,
    );
    expect(payloads(socket).at(-1)).toEqual({
      streamId: STREAM,
      displaySequence: 1,
      diagnosticsSequence: 3,
    });
    rig.harness.advance(30_000);
    expect(payloads(socket)).toHaveLength(5);

    // A matching resync sends a fresh snapshot with the next number.
    rig.source.set(record()); // a changed package first (number 4)...
    expect(payloads(socket).at(-1)).toMatchObject({ diagnosticsSequence: 4 });
    socket.fire(SOCKET_EVENTS.displayDiagnosticsResync, { streamId: STREAM, displaySequence: 1 });
    expect(socket.diagnosticsEvents().at(-1)?.event).toBe(SOCKET_EVENTS.displayDiagnosticsSnapshot);
    expect(payloads(socket).at(-1)).toMatchObject({ diagnosticsSequence: 5, widgets: [record()] });

    // Foreign or malformed resyncs are ignored.
    const count = socket.diagnosticsEvents().length;
    socket.fire(SOCKET_EVENTS.displayDiagnosticsResync, { streamId: STREAM, displaySequence: 9 });
    socket.fire(SOCKET_EVENTS.displayDiagnosticsResync, { nope: true });
    socket.fire(SOCKET_EVENTS.displayDiagnosticsResync);
    expect(socket.diagnosticsEvents()).toHaveLength(count);
    rig.client.stop();
    expect(rig.harness.pendingTimers).toBe(0);
    expect(rig.source.listenerCount).toBe(0);
  });

  it("publishes nothing for a pending-frame page superseded before apply", () => {
    const rig = makeRig();
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1, PAGE_A));
    socket.sendState(ready(2, PAGE_B));
    rig.harness.runFrames();
    expect(rig.applied.map((p) => p.sequence)).toEqual([2]);
    expect(payloads(socket)).toEqual([
      { streamId: STREAM, displaySequence: 2, diagnosticsSequence: 1, widgets: [] },
    ]);
    rig.client.stop();
  });

  it("defers the first snapshot while hidden until the page is applied", () => {
    const rig = makeRig();
    rig.harness.hidden = true;
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1));
    rig.harness.advance(60_000);
    expect(socket.diagnosticsEvents()).toEqual([]);
    rig.harness.setHidden(false);
    rig.harness.runFrames();
    expect(payloads(socket)).toMatchObject([{ displaySequence: 1, diagnosticsSequence: 1 }]);
    rig.client.stop();
  });

  it("stops publication on accept of recovery and on a newer ready pair", () => {
    const rig = makeRig();
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1));
    rig.harness.runFrames();
    rig.source.set(record());

    // Newer ready accepted but not yet applied: old pair stops at once.
    socket.sendState(ready(2, PAGE_B));
    const count = socket.diagnosticsEvents().length;
    rig.source.set(record({ health: "error", code: "widget-error" }));
    expect(socket.diagnosticsEvents()).toHaveLength(count);
    rig.harness.runFrames(); // applies pair 2 -> fresh snapshot numbered 1 with current records
    expect(payloads(socket).at(-1)).toMatchObject({
      displaySequence: 2,
      diagnosticsSequence: 1,
      widgets: [record({ health: "error", code: "widget-error" })],
    });

    socket.sendState({ status: "recovery", streamId: STREAM, sequence: 3 });
    const afterRecovery = socket.diagnosticsEvents().length;
    rig.source.set(record());
    rig.harness.advance(120_000);
    expect(socket.diagnosticsEvents()).toHaveLength(afterRecovery);
    rig.client.stop();
    expect(rig.source.listenerCount).toBe(0);
  });

  it("does not publish when applying the page throws", () => {
    const rig = makeRig();
    rig.failNextApply = true;
    rig.client.start();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendState(ready(1));
    rig.harness.runFrames();
    expect(socket.diagnosticsEvents()).toEqual([]);
    rig.failNextApply = false;
    socket.sendState(ready(2));
    rig.harness.runFrames();
    expect(payloads(socket)).toMatchObject([{ displaySequence: 2, diagnosticsSequence: 1 }]);
    rig.client.stop();
  });

  it("renumbers from 1 after reconnect and never emits on the old socket", () => {
    const rig = makeRig();
    rig.source.set(record());
    rig.client.start();
    const first = rig.sockets[0]!;
    first.serverConnect();
    first.sendState(ready(1));
    rig.harness.runFrames();
    expect(first.diagnosticsEvents()).toHaveLength(1);
    const staleResync = first.handlers(SOCKET_EVENTS.displayDiagnosticsResync)[0]!;

    first.fire("disconnect", "transport close");
    rig.source.set(record({ health: "warning", code: "data-stale" })); // while offline: dropped, not queued
    rig.harness.advance(999);
    expect(rig.sockets).toHaveLength(1);
    rig.harness.advance(1);
    const second = rig.sockets[1]!;
    second.serverConnect();
    second.sendState(ready(1)); // same pair, new connection
    rig.harness.runFrames();
    expect(payloads(second)).toMatchObject([
      {
        displaySequence: 1,
        diagnosticsSequence: 1,
        widgets: [record({ health: "warning", code: "data-stale" })],
      },
    ]);
    expect(first.diagnosticsEvents()).toHaveLength(1);
    staleResync({ streamId: STREAM, displaySequence: 1 });
    expect(first.diagnosticsEvents()).toHaveLength(1);
    expect(second.diagnosticsEvents()).toHaveLength(1);

    rig.client.stop();
    expect(rig.harness.pendingTimers).toBe(0);
    expect(first.listenerCount(SOCKET_EVENTS.displayDiagnosticsResync)).toBe(0);
    expect(second.listenerCount(SOCKET_EVENTS.displayDiagnosticsResync)).toBe(0);
  });
});

it("repairs a failed delta before heartbeat can confirm stale state", () => {
  const rig = makeRig();
  rig.source.set(record());
  rig.client.start();
  const socket = rig.sockets[0]!;
  socket.serverConnect();
  socket.sendState(ready(1));
  rig.harness.runFrames();
  const emit = socket.emit.bind(socket);
  socket.emit = (event, payload) => {
    if (event === SOCKET_EVENTS.displayDiagnosticsChanged) throw new Error("transport");
    emit(event, payload);
  };
  const latest = record({ health: "warning", code: "data-stale" });
  rig.source.set(latest);
  expect(payloads(socket).at(-1)).toMatchObject({ diagnosticsSequence: 3, widgets: [latest] });
  rig.harness.advance(30000);
  expect(payloads(socket).at(-1)?.diagnosticsSequence).toBe(3);
  rig.client.stop();
});
