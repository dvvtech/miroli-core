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

const STREAM_S = "11111111-1111-4111-8111-111111111111";
const STREAM_T = "22222222-2222-4222-8222-222222222222";
const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W_CLOCK = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const W_NEIGHBOR = "c07ad522-7a8a-4043-829d-e40c4e6d2235";

const BASE_STYLE = {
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
  if (!parsed.success) throw new Error("bad test manifest");
  return parsed.value;
}

const SCHEMA = { label: { type: "string", label: "Label", default: "Widget" } } as const;

type Ctx = WidgetContext<{ label: string }>;

interface Recorded {
  contexts: Ctx[];
  updates: Ctx[];
  destroys: number;
}

function recordingDefinition(rec: Recorded): WidgetDefinition<{ label: string }> {
  return {
    mount(context) {
      rec.contexts.push(context);
      context.container.textContent = context.settings.label;
      return {
        update(next) {
          rec.updates.push(next);
        },
        destroy() {
          rec.destroys += 1;
        },
      };
    },
  };
}

function displayWidget(overrides: Partial<DisplayWidget> = {}): DisplayWidget {
  return {
    id: W_CLOCK,
    type: "miroli.clock",
    settingsVersion: 1,
    visible: true,
    layouts: {
      landscape: { x: 10, y: 20, width: 440, height: 240, zIndex: 0 },
      portrait: { x: 30, y: 40, width: 240, height: 440, zIndex: 0 },
    },
    style: { ...BASE_STYLE },
    settings: { label: "One" },
    ...overrides,
  };
}

function ready(
  streamId: string,
  sequence: number,
  pageId: string,
  widgets: DisplayWidget[],
  extra: Partial<DisplayReadyState> = {},
): DisplayReadyState {
  return {
    status: "ready",
    streamId,
    sequence,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: pageId, background: { color: "#112233" }, widgets },
    ...extra,
  };
}

type Handler = (...args: unknown[]) => void;

class FakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  disconnectCalls = 0;

  on(event: string, listener: Handler): void {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: Handler): void {
    this.listeners.get(event)?.delete(listener);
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
  sendScreenTest(): void {
    this.fire(SOCKET_EVENTS.screenTest, { requestedAt: 1 });
  }
}

/** Minimal controllable environment for the real G4 client. */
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
  get visibilityListeners(): number {
    return this.#visibility.size;
  }
  get pendingTimers(): number {
    return this.#timers.length;
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

interface Rig {
  root: HTMLElement;
  harness: Harness;
  sockets: FakeSocket[];
  rec: Recorded;
  otherRec: Recorded;
  app: MountedDisplay;
  screenTestTimers: Map<number, () => void>;
  resolveDeferred(value: {
    definition: WidgetDefinition<{ label: string }>;
    css: string | undefined;
  }): void;
  runScreenTestTimers(): void;
  pageEl(): HTMLElement;
  setSize(width: number, height: number): void;
  reportSize(width: number, height: number): void;
  canvasEl(): HTMLElement;
  outer(id: string): HTMLElement | undefined;
}

let roCallbacks: ResizeObserverCallback[] = [];
let runtimeFrames = new Map<number, FrameRequestCallback>();
let frameSeq = 0;

function runRuntimeFrames(): void {
  const cbs = [...runtimeFrames.values()];
  runtimeFrames.clear();
  for (const cb of cbs) cb(0);
}

function makeRig(options: { realClock?: boolean; deferredLoader?: boolean } = {}): Rig {
  const harness = new Harness();
  const sockets: FakeSocket[] = [];
  const rec: Recorded = { contexts: [], updates: [], destroys: 0 };
  const otherRec: Recorded = { contexts: [], updates: [], destroys: 0 };
  const root = document.createElement("div");
  document.body.append(root);

  const screenTestTimers = new Map<number, () => void>();
  let timerSeq = 0;

  let resolveDeferred:
    | ((v: { definition: WidgetDefinition<{ label: string }>; css: string | undefined }) => void)
    | undefined;
  const deferred = options.deferredLoader
    ? new Promise<{ definition: WidgetDefinition<{ label: string }>; css: string | undefined }>(
        (res) => {
          resolveDeferred = res;
        },
      )
    : undefined;

  const placementDependencies = options.realClock
    ? {}
    : (() => {
        const registry = createBuiltinWidgetRegistry([
          { manifest: manifest("miroli.clock"), settings: SCHEMA },
          { manifest: manifest("miroli.other"), settings: SCHEMA },
        ]);
        const clockDef = recordingDefinition(rec);
        const otherDef = recordingDefinition(otherRec);
        return {
          registry,
          createRuntime: () =>
            createWidgetRuntime({
              registry,
              getLoader: (type: string) => {
                if (type === "miroli.clock") {
                  return deferred
                    ? () => deferred
                    : async () => ({ definition: clockDef, css: undefined });
                }
                if (type === "miroli.other") {
                  return async () => ({ definition: otherDef, css: undefined });
                }
                return undefined;
              },
            }),
        };
      })();

  const app = mountDisplay(root, {
    syncOptions: {
      environment: harness.environment(),
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    },
    placementDependencies,
    setTimeout: (cb) => {
      const id = ++timerSeq;
      screenTestTimers.set(id, cb);
      return id;
    },
    clearTimeout: (handle) => {
      screenTestTimers.delete(handle as number);
    },
  });

  const pageEl = () => {
    const el = root.querySelector<HTMLElement>(".display-page");
    if (!el) throw new Error("no page container");
    return el;
  };
  const setSize = (width: number, height: number) => {
    Object.defineProperty(pageEl(), "clientWidth", { value: width, configurable: true });
    Object.defineProperty(pageEl(), "clientHeight", { value: height, configurable: true });
  };
  setSize(1920, 1080);

  return {
    root,
    harness,
    sockets,
    rec,
    otherRec,
    app,
    screenTestTimers,
    runScreenTestTimers() {
      const cbs = [...screenTestTimers.values()];
      screenTestTimers.clear();
      for (const cb of cbs) cb();
    },
    pageEl,
    setSize,
    reportSize(width, height) {
      setSize(width, height);
      for (const cb of roCallbacks) {
        cb([{ contentRect: { width, height } } as unknown as ResizeObserverEntry], {} as never);
      }
    },
    canvasEl: () => pageEl().lastElementChild?.firstElementChild as HTMLElement,
    outer: (id) => root.querySelector<HTMLElement>(`[data-instance-id="${id}"]`) ?? undefined,
    resolveDeferred: (value) => resolveDeferred?.(value),
  };
}

let rig: Rig | undefined;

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
      observe() {}
      unobserve() {}
      disconnect() {}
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

describe("working page (G5) — control sequence", () => {
  it("steps 1–8: shown, preserved, updated, guarded, emptied, offline, reconnected, destroyed", async () => {
    rig = makeRig();
    const { sockets, harness, rec } = rig;
    const neighborCtxId = W_NEIGHBOR;
    const aWidgets = () => [
      displayWidget(),
      displayWidget({ id: neighborCtxId, settings: { label: "Neighbor" } }),
    ];

    // Step 1: S/1 revision 8, page A with a clock (+ neighbour).
    expect(sockets).toHaveLength(1); // exactly one client/socket
    sockets[0]!.serverConnect();
    sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, aWidgets()));
    harness.runFrames();
    await flush();
    runRuntimeFrames();
    expect(rec.contexts).toHaveLength(2);
    expect(rig.outer(W_CLOCK)).toBeDefined();
    expect((rig.root.querySelector(".display-splash") as HTMLElement).hidden).toBe(true);
    const clockCtx = rec.contexts[0] as Ctx;
    const neighborCtx = rec.contexts[1] as Ctx;
    const clockHost = rig.outer(W_CLOCK)?.firstElementChild;
    expect(clockCtx.signal.aborted).toBe(false);

    // Step 2: S/2 same stream — move + opacity only.
    sockets[0]!.send(
      ready(STREAM_S, 2, PAGE_A, [
        displayWidget({
          layouts: { landscape: { x: 111, y: 222, width: 440, height: 240, zIndex: 0 } },
          style: { ...BASE_STYLE, opacity: 0.25 },
        }),
        aWidgets()[1]!,
      ]),
    );
    harness.runFrames();
    await flush();
    runRuntimeFrames();
    expect(rec.contexts).toHaveLength(2);
    expect(rec.updates).toHaveLength(0);
    expect(rec.destroys).toBe(0);
    expect(clockCtx.signal.aborted).toBe(false);
    expect(rig.outer(W_CLOCK)?.firstElementChild).toBe(clockHost);
    expect(rig.outer(W_CLOCK)?.style.left).toBe("111px");
    expect(rig.outer(W_CLOCK)?.style.opacity).toBe("0.25");

    // Step 3: S/3 language + time zone change reaches update, no recreate.
    sockets[0]!.send(
      ready(STREAM_S, 3, PAGE_A, aWidgets(), { language: "en-US", timeZone: "UTC" }),
    );
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(2);
    expect(rec.destroys).toBe(0);
    const clockUpdate = rec.updates.find((u) => u.instanceId === W_CLOCK) as Ctx;
    expect(clockUpdate.locale).toBe("en-US");
    expect(clockUpdate.timeZone).toBe("UTC");
    expect(clockUpdate.signal).toBe(clockCtx.signal);
    expect(clockUpdate.container).toBe(clockCtx.container);

    // Step 4: S/4 page B queued, then S/5 recovery before the frame.
    // B must never appear; A and its timers stay; screen test works.
    sockets[0]!.send(
      ready(STREAM_S, 4, PAGE_B, [], {
        page: { id: PAGE_B, background: { color: "#FF0000" }, widgets: [] },
      } as Partial<DisplayReadyState>),
    );
    sockets[0]!.send({ status: "recovery", streamId: STREAM_S, sequence: 5 });
    harness.runFrames();
    await flush();
    expect(rig.canvasEl().style.backgroundColor).not.toBe("rgb(255, 0, 0)");
    expect(rig.outer(W_CLOCK)).toBeDefined();
    expect(clockCtx.signal.aborted).toBe(false);
    expect(rec.destroys).toBe(0);
    sockets[0]!.sendScreenTest();
    const testEl = rig.root.querySelector<HTMLElement>(".display-screen-test")!;
    expect(testEl.hidden).toBe(false);
    rig.runScreenTestTimers();
    expect(testEl.hidden).toBe(true);
    expect(rig.outer(W_CLOCK)).toBeDefined(); // expiry restores nothing over the page

    // Step 5: S/6 empty B with a different background. Only the background.
    sockets[0]!.send(
      ready(STREAM_S, 6, PAGE_B, [], {
        page: { id: PAGE_B, background: { color: "#FF0000" }, widgets: [] },
      } as Partial<DisplayReadyState>),
    );
    harness.runFrames();
    await flush();
    expect(clockCtx.signal.aborted).toBe(true);
    expect(neighborCtx.signal.aborted).toBe(true);
    expect(rec.destroys).toBe(2);
    expect(rig.canvasEl().style.backgroundColor).toBe("rgb(255, 0, 0)");
    expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(0);

    // Step 6: S/7 page A with the clock again, then disconnect.
    // The widget keeps running; container resize/orientation still apply.
    sockets[0]!.send(ready(STREAM_S, 7, PAGE_A, aWidgets()));
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(4);
    const clockCtx2 = rec.contexts[2] as Ctx;
    const oldSocket = sockets[0]!;
    const staleDisplayHandler = oldSocket.handlers(SOCKET_EVENTS.displayState)[0]!;
    oldSocket.fire("disconnect", "transport close");
    expect(clockCtx2.signal.aborted).toBe(false);
    rig.reportSize(1080, 1920);
    await flush();
    runRuntimeFrames();
    expect(rig.canvasEl().style.width).toBe("1080px"); // logical canvas swapped
    expect(rig.outer(W_CLOCK)?.style.left).toBe("30px"); // portrait layout
    expect(clockCtx2.signal.aborted).toBe(false);
    expect(rec.destroys).toBe(2);

    // Step 7: new connection T/1 with the same visible composition.
    // No remount; damaged and stale messages change nothing.
    harness.advance(1000); // G4 retry delay
    expect(sockets).toHaveLength(2);
    const newSocket = sockets[1]!;
    newSocket.serverConnect();
    newSocket.send(ready(STREAM_T, 1, PAGE_A, aWidgets()));
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(4);
    expect(clockCtx2.signal.aborted).toBe(false);
    newSocket.send({ nonsense: true });
    staleDisplayHandler(
      ready(STREAM_S, 99, PAGE_B, [], {
        page: { id: PAGE_B, background: { color: "#FF0000" }, widgets: [] },
      }),
    );
    harness.runFrames();
    await flush();
    expect(rig.outer(W_CLOCK)).toBeDefined();
    expect(rec.contexts).toHaveLength(4);
    expect(rec.destroys).toBe(2);

    // Step 8: destroy twice, then a fresh mount on the same root.
    rig.app.destroy();
    rig.app.destroy();
    expect(clockCtx2.signal.aborted).toBe(true);
    expect(rec.destroys).toBe(4);
    expect(rig.root.querySelector(".display-app")).toBeNull();
    expect(harness.visibilityListeners).toBe(0);
    expect(newSocket.disconnectCalls).toBeGreaterThan(0);

    const remounted = makeRigOn(rig.root, harness, sockets, rec, rig);
    rig = remounted;
    sockets[sockets.length - 1]!.serverConnect();
    sockets[sockets.length - 1]!.send(ready(STREAM_T, 1, PAGE_A, aWidgets()));
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(6); // clock + neighbour mount fresh
    expect(rig.outer(W_CLOCK)).toBeDefined();
  });

  it("first recovery shows the splash note, then a ready page replaces it", async () => {
    rig = makeRig();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send({ status: "recovery", streamId: STREAM_S, sequence: 1 });
    const splashMsg = rig.root.querySelector<HTMLElement>(".display-splash-message")!;
    expect(splashMsg.hidden).toBe(false);
    expect(splashMsg.textContent).toContain("панель управления");

    // Screen test is visible already in recovery, before any page.
    socket.sendScreenTest();
    const testEl = rig.root.querySelector<HTMLElement>(".display-screen-test")!;
    expect(testEl.hidden).toBe(false);
    rig.runScreenTestTimers();
    expect(testEl.hidden).toBe(true);
    expect(splashMsg.hidden).toBe(false);

    socket.send(ready(STREAM_S, 2, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect((rig.root.querySelector(".display-splash") as HTMLElement).hidden).toBe(true);
    expect(rig.rec.contexts).toHaveLength(1);

    // Later disconnect/recovery never covers the shown page again.
    socket.fire("disconnect", "gone");
    expect((rig.root.querySelector(".display-splash") as HTMLElement).hidden).toBe(true);
    expect(rig.outer(W_CLOCK)).toBeDefined();
  });

  it("page change releases the old controller even when the widget UUID collides", async () => {
    rig = makeRig();
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    const first = rig.rec.contexts[0] as Ctx;
    const firstHost = rig.outer(W_CLOCK)?.firstElementChild;

    rig.sockets[0]!.send(
      ready(STREAM_S, 2, PAGE_B, [displayWidget({ settings: { label: "B-side" } })]),
    );
    rig.harness.runFrames();
    await flush();
    expect(first.signal.aborted).toBe(true);
    expect(rig.rec.destroys).toBe(1);
    expect(rig.rec.contexts).toHaveLength(2);
    const second = rig.rec.contexts[1] as Ctx;
    expect(second.signal).not.toBe(first.signal);
    expect(second.container).not.toBe(first.container);
    expect(rig.outer(W_CLOCK)?.firstElementChild).not.toBe(firstHost);
    expect(second.container.textContent).toBe("B-side");
  });

  it("same-page type change recreates only that instance", async () => {
    rig = makeRig();
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(
      ready(STREAM_S, 1, PAGE_A, [
        displayWidget(),
        displayWidget({ id: W_NEIGHBOR, settings: { label: "Neighbor" } }),
      ]),
    );
    rig.harness.runFrames();
    await flush();
    const neighbor = rig.rec.contexts[1] as Ctx;

    rig.sockets[0]!.send(
      ready(STREAM_S, 2, PAGE_A, [
        displayWidget({ type: "miroli.other" }),
        displayWidget({ id: W_NEIGHBOR, settings: { label: "Neighbor" } }),
      ]),
    );
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.destroys).toBe(1);
    expect(rig.otherRec.contexts).toHaveLength(1);
    expect(neighbor.signal.aborted).toBe(false);
    expect(rig.rec.contexts).toHaveLength(2);
  });

  it("unknown type, future version and invalid settings do not disturb neighbours", async () => {
    rig = makeRig();
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(
      ready(STREAM_S, 1, PAGE_A, [
        displayWidget({ id: "c07ad522-7a8a-4043-829d-e40c4e6d2237", type: "miroli.unknown" }),
        displayWidget({ id: "c07ad522-7a8a-4043-829d-e40c4e6d2238", settingsVersion: 99 }),
        displayWidget({
          id: "c07ad522-7a8a-4043-829d-e40c4e6d2239",
          settings: { label: 42 },
        }),
        displayWidget({ id: W_NEIGHBOR, settings: { label: "Good" } }),
      ]),
    );
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.contexts.map((c) => c.instanceId)).toEqual([W_NEIGHBOR]);
    const neighborHost = rig.outer(W_NEIGHBOR)?.firstElementChild as HTMLElement;
    expect(neighborHost.firstElementChild?.shadowRoot?.textContent).toContain("Good");
  });

  it("zero container size defers the page until a usable size arrives", async () => {
    rig = makeRig();
    rig.setSize(0, 0);
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.contexts).toHaveLength(0);

    rig.reportSize(1920, 1080);
    await flush();
    expect(rig.rec.contexts).toHaveLength(1);
    expect(rig.outer(W_CLOCK)).toBeDefined();
  });

  it("mounts only the final A when a shared loader resolves after A → B → A", async () => {
    rig = makeRig({ deferredLoader: true });
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    const oldHost = rig.outer(W_CLOCK);
    socket.send(ready(STREAM_S, 2, PAGE_B, []));
    rig.harness.runFrames();
    socket.send(ready(STREAM_S, 3, PAGE_A, [displayWidget({ settings: { label: "Latest" } })]));
    rig.harness.runFrames();
    await flush();
    expect(oldHost?.isConnected).toBe(false);
    rig.resolveDeferred({ definition: recordingDefinition(rig.rec), css: undefined });
    await flush();
    expect(rig.rec.contexts).toHaveLength(1);
    expect(rig.rec.contexts[0]?.container.textContent).toBe("Latest");
    expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(1);
  });

  it("late loader settlement after A→B and after destroy mounts nothing", async () => {
    rig = makeRig({ deferredLoader: true });
    const resolveDeferred = rig.resolveDeferred;
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.contexts).toHaveLength(0); // still loading

    // A → B (empty) before the loader settles: the late result is dropped.
    rig.sockets[0]!.send(
      ready(STREAM_S, 2, PAGE_B, [], {
        page: { id: PAGE_B, background: { color: "#FF0000" }, widgets: [] },
      } as Partial<DisplayReadyState>),
    );
    rig.harness.runFrames();
    await flush();
    resolveDeferred({ definition: recordingDefinition(rig.rec), css: undefined });
    await flush();
    expect(rig.rec.contexts).toHaveLength(0);
    expect(rig.outer(W_CLOCK)).toBeUndefined();

    // Back to A: the (now resolved) loader mounts fresh.
    rig.sockets[0]!.send(ready(STREAM_S, 3, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.contexts).toHaveLength(1);

    // Destroy while a load is pending in a second rig: late settle is inert.
    const rig2 = makeRig({ deferredLoader: true });
    const resolve2 = rig2.resolveDeferred;
    rig2.sockets[0]!.serverConnect();
    rig2.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    rig2.harness.runFrames();
    await flush();
    rig2.app.destroy();
    resolve2({ definition: recordingDefinition(rig2.rec), css: undefined });
    await flush();
    expect(rig2.rec.contexts).toHaveLength(0);
    rig2.app.destroy();
  });

  it("renders the built-in clock through the real registry and generated loader", async () => {
    // jsdom has no canvas metrics; the clock layout falls back to a
    // deterministic measurer (same approach as clock.test.ts).
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
      font: "",
      fontVariantNumeric: "",
      measureText(text: string) {
        const size = Number.parseFloat(/([\d.]+)px/.exec(this.font)?.[1] ?? "16");
        let units = 0;
        for (const char of text) units += char === "1" ? 0.3 : char === ":" ? 0.32 : 0.65;
        return {
          width: units * size,
          fontBoundingBoxAscent: size * 0.92,
          fontBoundingBoxDescent: size * 0.28,
          actualBoundingBoxAscent: size * 0.8,
          actualBoundingBoxDescent: size * 0.2,
        };
      },
    })) as never);
    rig = makeRig({ realClock: true });
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(
      ready(STREAM_S, 1, PAGE_A, [displayWidget({ settings: { showSeconds: true } })]),
    );
    rig.harness.runFrames();
    await flush();
    await flush();
    const host = rig.outer(W_CLOCK)?.firstElementChild as HTMLElement;
    expect(host).toBeDefined();
    await vi.waitFor(() => {
      const shadow = host.firstElementChild?.shadowRoot;
      expect(shadow?.querySelector(".clock-second")?.textContent).toMatch(/^\d{2}$/);
    });
  });

  it("keeps the last screen test active across a page change and an expired callback", async () => {
    rig = makeRig();
    const socket = rig.sockets[0]!;
    socket.serverConnect();
    socket.sendScreenTest();
    const expired = [...rig.screenTestTimers.values()][0]!;
    socket.sendScreenTest();
    expect(rig.screenTestTimers.size).toBe(1);
    socket.send(ready(STREAM_S, 1, PAGE_B, []));
    rig.harness.runFrames();
    await flush();
    const overlay = rig.root.querySelector<HTMLElement>(".display-screen-test")!;
    expired();
    expect(overlay.hidden).toBe(false);
    rig.runScreenTestTimers();
    expect(overlay.hidden).toBe(true);
    expect(rig.root.querySelector<HTMLElement>(".display-splash")!.hidden).toBe(true);
    socket.sendScreenTest();
    rig.app.destroy();
    expect(rig.screenTestTimers.size).toBe(0);
  });

  it("suppresses the context menu in the work area", async () => {
    rig = makeRig();
    const appEl = rig.root.querySelector(".display-app")!;
    const event = new Event("contextmenu", { cancelable: true });
    appEl.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});

/** Second mount on an existing root, reusing the same harness/recorder. */
function makeRigOn(
  root: HTMLElement,
  harness: Harness,
  sockets: FakeSocket[],
  rec: Recorded,
  previous: Rig,
): Rig {
  void previous;
  const registry = createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: SCHEMA },
  ]);
  const def = recordingDefinition(rec);
  const app = mountDisplay(root, {
    syncOptions: {
      environment: harness.environment(),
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
          getLoader: () => async () => ({ definition: def, css: undefined }),
        }),
    },
  });
  const pageEl = () => {
    const el = root.querySelector<HTMLElement>(".display-page");
    if (!el) throw new Error("no page container after remount");
    return el;
  };
  Object.defineProperty(pageEl(), "clientWidth", { value: 1920, configurable: true });
  Object.defineProperty(pageEl(), "clientHeight", { value: 1080, configurable: true });
  return {
    ...previous,
    app,
    pageEl,
    setSize: (w, h) => {
      Object.defineProperty(pageEl(), "clientWidth", { value: w, configurable: true });
      Object.defineProperty(pageEl(), "clientHeight", { value: h, configurable: true });
    },
    canvasEl: () => pageEl().lastElementChild?.firstElementChild as HTMLElement,
    outer: (id) => root.querySelector<HTMLElement>(`[data-instance-id="${id}"]`) ?? undefined,
  };
}
