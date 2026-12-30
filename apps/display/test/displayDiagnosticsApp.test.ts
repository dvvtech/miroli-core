import {
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  SOCKET_EVENTS,
  type DisplayReadyState,
  type DisplayWidget,
} from "@miroli/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountDisplay, type MountedDisplay } from "../src/displayApp";
import type { WidgetContext, WidgetDefinition } from "../src/runtime/contracts";
import { createWidgetRuntime } from "../src/runtime/runtime";
import type { DisplaySyncSocketLike } from "../src/sync/displaySyncClient";

const STREAM = "11111111-1111-4111-8111-111111111111";
const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";

const STYLE = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  borderColor: "#FFFFFF",
  padding: 0,
  rotation: 0,
} as const;

function manifest(id: string) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1 });
  if (!parsed.success) throw new Error("bad manifest");
  return parsed.value;
}

const SCHEMA = { label: { type: "string", label: "Label", default: "Widget" } } as const;

type Ctx = WidgetContext<{ label: string }>;

function displayWidget(overrides: Partial<DisplayWidget> = {}): DisplayWidget {
  return {
    id: W1,
    type: "miroli.clock",
    settingsVersion: 1,
    visible: true,
    layouts: { landscape: { x: 10, y: 20, width: 440, height: 240, zIndex: 0 } },
    style: { ...STYLE },
    settings: { label: "One" },
    ...overrides,
  };
}

function ready(sequence: number, pageId: string, widgets: DisplayWidget[]): DisplayReadyState {
  return {
    status: "ready",
    streamId: STREAM,
    sequence,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: pageId, background: { color: "#112233" }, widgets },
  };
}

type Handler = (...args: unknown[]) => void;

class FakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  readonly emitted: { event: string; payload: Record<string, unknown> }[] = [];
  disconnectCalls = 0;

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
  disconnect(): void {
    this.disconnectCalls += 1;
  }
  handlers(event: string): Handler[] {
    return [...(this.listeners.get(event) ?? [])];
  }
  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers(event)) handler(...args);
  }
  serverConnect(): void {
    this.fire("connect");
  }
  send(state: unknown): void {
    this.fire(SOCKET_EVENTS.displayState, state);
  }
  diagnostics(): { event: string; payload: Record<string, unknown> }[] {
    return this.emitted.filter((e) => e.event.startsWith("display:diagnostics:"));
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

let roCallbacks: ResizeObserverCallback[] = [];
let runtimeFrames = new Map<number, FrameRequestCallback>();
let frameSeq = 0;

function runRuntimeFrames(): void {
  const cbs = [...runtimeFrames.values()];
  runtimeFrames.clear();
  for (const cb of cbs) cb(0);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

interface Rig {
  root: HTMLElement;
  harness: Harness;
  sockets: FakeSocket[];
  contexts: Ctx[];
  app: MountedDisplay;
}

let rig: Rig | undefined;

function makeRig(options: { mountThrows?: boolean } = {}): Rig {
  const harness = new Harness();
  const sockets: FakeSocket[] = [];
  const contexts: Ctx[] = [];
  const root = document.createElement("div");
  document.body.append(root);
  const env = harness.environment();
  const registry = createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: SCHEMA },
  ]);
  const definition: WidgetDefinition<{ label: string }> = {
    mount(context) {
      contexts.push(context);
      if (options.mountThrows) throw new Error("mount boom SECRET");
      context.container.textContent = context.settings.label;
      return {};
    },
  };
  const app = mountDisplay(root, {
    syncOptions: {
      environment: env,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    },
    placementDependencies: {
      registry,
      createRuntime: () =>
        createWidgetRuntime({
          registry,
          getLoader: () => async () => ({ definition, css: undefined }),
        }),
    },
    now: env.now,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    onVisibilityChange: env.onVisibilityChange,
  });
  const pageEl = root.querySelector<HTMLElement>(".display-page")!;
  Object.defineProperty(pageEl, "clientWidth", { value: 1920, configurable: true });
  Object.defineProperty(pageEl, "clientHeight", { value: 1080, configurable: true });
  return { root, harness, sockets, contexts, app };
}

beforeEach(() => {
  roCallbacks = [];
  runtimeFrames = new Map();
  frameSeq = 1;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = frameSeq++;
    runtimeFrames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => runtimeFrames.delete(id));
});

afterEach(() => {
  rig?.app.destroy();
  rig = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("MC-003H3 through mountDisplay with the real Placement/Runtime", () => {
  it("snapshot -> active changed -> health changed; resync re-snapshots without reapplying", async () => {
    rig = makeRig();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    runRuntimeFrames();
    await flush();

    const events = socket.diagnostics();
    expect(events[0]?.event).toBe(SOCKET_EVENTS.displayDiagnosticsSnapshot);
    expect(events[0]?.payload).toMatchObject({
      streamId: STREAM,
      displaySequence: 1,
      diagnosticsSequence: 1,
      widgets: [{ instanceId: W1, type: "miroli.clock", state: "loading" }],
    });
    const active = events.find(
      (e) =>
        e.event === SOCKET_EVENTS.displayDiagnosticsChanged &&
        (e.payload.upserted as Record<string, unknown>[] | undefined)?.[0]?.state === "active",
    );
    expect(active?.payload.diagnosticsSequence).toBe(2);
    expect(rig.contexts).toHaveLength(1);

    // Widget health flows as the next numbered change.
    rig.contexts[0]!.health.setWarning("data-stale");
    await flush();
    const warn = socket.diagnostics().at(-1)!;
    expect(warn.event).toBe(SOCKET_EVENTS.displayDiagnosticsChanged);
    expect(warn.payload).toMatchObject({
      diagnosticsSequence: 3,
      upserted: [{ instanceId: W1, state: "active", health: "warning", code: "data-stale" }],
    });

    // Ordinary passage of (virtual) time with no changes: no packages.
    const count = socket.diagnostics().length;
    rig.harness.advance(10_000);
    await flush();
    expect(socket.diagnostics()).toHaveLength(count);

    // Resync: a fresh full snapshot, next number, widgets not re-applied.
    socket.fire(SOCKET_EVENTS.displayDiagnosticsResync, { streamId: STREAM, displaySequence: 1 });
    await flush();
    const resnap = socket.diagnostics().at(-1)!;
    expect(resnap.event).toBe(SOCKET_EVENTS.displayDiagnosticsSnapshot);
    expect(resnap.payload).toMatchObject({
      diagnosticsSequence: 4,
      widgets: [{ instanceId: W1, health: "warning", code: "data-stale" }],
    });
    expect(rig.contexts).toHaveLength(1);
    expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(1);
  });

  it("page switch starts a new pair at 1 (empty page included); recovery stops publication", async () => {
    rig = makeRig();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();

    socket.send(ready(2, PAGE_B, []));
    rig.harness.runFrames();
    await flush();
    const snaps = socket
      .diagnostics()
      .filter((e) => e.event === SOCKET_EVENTS.displayDiagnosticsSnapshot);
    expect(snaps.at(-1)?.payload).toMatchObject({
      displaySequence: 2,
      diagnosticsSequence: 1,
      widgets: [],
    });
    expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(0);

    socket.send({ status: "recovery", streamId: STREAM, sequence: 3 });
    const count = socket.diagnostics().length;
    rig.harness.advance(90_000);
    await flush();
    expect(socket.diagnostics()).toHaveLength(count); // no heartbeats for the dead pair
  });

  it("mount failure publishes the H1 error record with its pending retry, neighbour-safe", async () => {
    rig = makeRig({ mountThrows: true });
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    const errorEvent = socket
      .diagnostics()
      .find(
        (e) =>
          (e.payload.upserted as Record<string, unknown>[] | undefined)?.[0]?.code ===
          "widget-mount-failed",
      );
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.payload.upserted).toEqual([
      expect.objectContaining({
        instanceId: W1,
        state: "error",
        health: null,
        retryAttempt: 1,
      }),
    ]);
    expect(JSON.stringify(socket.diagnostics())).not.toContain("SECRET");
  });

  it("hidden tab: nothing is published until the page is applied on return", async () => {
    rig = makeRig();
    rig.harness.hidden = true;
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.advance(5_000);
    await flush();
    expect(socket.diagnostics()).toEqual([]);
    rig.harness.setHidden(false);
    rig.harness.runFrames();
    await flush();
    expect(socket.diagnostics()[0]?.payload).toMatchObject({
      displaySequence: 1,
      diagnosticsSequence: 1,
    });
  });

  it("reconnect with the same pair renumbers on the new socket; destroy leaves no timers", async () => {
    rig = makeRig();
    const first = rig.sockets[0]!;
    first.serverConnect();
    first.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    runRuntimeFrames();
    await flush();
    const firstCount = first.diagnostics().length;
    expect(firstCount).toBeGreaterThan(0);

    first.fire("disconnect", "transport close");
    rig.harness.advance(1_000);
    const second = rig.sockets[1]!;
    second.serverConnect();
    second.send(ready(1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect(second.diagnostics()[0]?.event).toBe(SOCKET_EVENTS.displayDiagnosticsSnapshot);
    expect(second.diagnostics()[0]?.payload).toMatchObject({
      displaySequence: 1,
      diagnosticsSequence: 1,
    });
    expect(first.diagnostics()).toHaveLength(firstCount);
    expect(rig.contexts).toHaveLength(1); // same DOM instance kept, no remount

    rig.app.destroy();
    rig.app.destroy();
    expect(rig.harness.pendingTimers).toBe(0);
    void roCallbacks;
  });
});
