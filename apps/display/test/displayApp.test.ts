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
  readonly emitted: { event: string; payload: unknown }[] = [];
  disconnectCalls = 0;

  emit(event: string, payload?: unknown): void {
    this.emitted.push({ event, payload });
  }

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
  /** Pending timer entries (for capturing a soon-to-be-replaced callback). */
  timerEntries(): { id: number; at: number; cb: () => void }[] {
    return [...this.#timers];
  }
  /** Jump time without firing timers (delayed timers in a hidden tab). */
  jump(ms: number): void {
    this.time += ms;
  }
  emitVisibility(): void {
    for (const cb of [...this.#visibility]) cb();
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
  resolveDeferred(value: {
    definition: WidgetDefinition<{ label: string }>;
    css: string | undefined;
  }): void;
  pageEl(): HTMLElement;
  prePageEl(): HTMLElement;
  screenTestEl(): HTMLElement;
  disconnectedIconEl(): HTMLElement;
  warningIconEl(): HTMLElement;
  serviceCanvasEl(): HTMLElement;
  captionText(): string;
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

function makeRig(
  options: { realClock?: boolean; deferredLoader?: boolean; startTime?: number } = {},
): Rig {
  const harness = new Harness();
  harness.time = options.startTime ?? 0;
  const sockets: FakeSocket[] = [];
  const rec: Recorded = { contexts: [], updates: [], destroys: 0 };
  const otherRec: Recorded = { contexts: [], updates: [], destroys: 0 };
  const root = document.createElement("div");
  document.body.append(root);

  const env = harness.environment();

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
      environment: env,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    },
    placementDependencies,
    // One fake clock/timer set for the sync client and the service layer.
    now: env.now,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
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
    pageEl,
    prePageEl: () => root.querySelector<HTMLElement>(".display-service-prepage")!,
    screenTestEl: () => root.querySelector<HTMLElement>(".display-screen-test")!,
    disconnectedIconEl: () =>
      root.querySelector<HTMLElement>(".display-service-indicator-disconnected")!,
    warningIconEl: () => root.querySelector<HTMLElement>(".display-service-indicator-warning")!,
    serviceCanvasEl: () => root.querySelector<HTMLElement>(".display-service-canvas")!,
    captionText: () =>
      [...root.querySelectorAll<HTMLElement>(".display-service-caption-line")]
        .filter((el) => !el.hidden)
        .map((el) => el.textContent)
        .join("|"),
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
    expect(rig.prePageEl().hidden).toBe(true);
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
    // Recovery after a shown page: single yellow warning (G6), page kept.
    expect(rig.warningIconEl().hidden).toBe(false);
    expect(rig.disconnectedIconEl().hidden).toBe(true);
    sockets[0]!.sendScreenTest();
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.advance(3000);
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.warningIconEl().hidden).toBe(false);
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
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.captionText()).toBe(
      "Не удалось загрузить настройки зеркала.|Откройте панель управления для восстановления.",
    );
    expect(rig.root.querySelector(".display-service-logo")!.textContent).toBe("Miroli");

    // Screen test is visible already in recovery, before any page, and
    // visually replaces the splash without changing its state.
    socket.sendScreenTest();
    expect(rig.screenTestEl().hidden).toBe(false);
    expect(rig.prePageEl().hidden).toBe(true);
    rig.harness.advance(3000);
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.captionText()).toContain("панель управления");

    socket.send(ready(STREAM_S, 2, PAGE_A, [displayWidget()]));
    rig.harness.runFrames();
    await flush();
    expect(rig.prePageEl().hidden).toBe(true);
    expect(rig.rec.contexts).toHaveLength(1);

    // Later disconnect/recovery never covers the shown page again.
    socket.fire("disconnect", "gone");
    expect(rig.prePageEl().hidden).toBe(true);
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
    // The screen-test timer is due at 3 000 ms (the G4 snapshot timer at
    // 10 000 ms is also pending); capture its callback before repeating.
    const expiredEntry = rig.harness.timerEntries().find((t) => t.at === 3000);
    expect(expiredEntry).toBeDefined();
    const expired = expiredEntry!.cb;
    socket.sendScreenTest();
    socket.send(ready(STREAM_S, 1, PAGE_B, []));
    rig.harness.runFrames();
    await flush();
    expired(); // stale callback must not end the repeated confirmation
    expect(rig.screenTestEl().hidden).toBe(false);
    rig.harness.advance(2999);
    expect(rig.screenTestEl().hidden).toBe(false);
    rig.harness.advance(1);
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(true);
    socket.sendScreenTest();
    rig.app.destroy();
    expect(rig.harness.pendingTimers).toBe(0);
  });

  it("G6: startup captions follow startedAt across reconnects and invalid data", async () => {
    rig = makeRig({ startTime: 4000 });
    const { harness, sockets } = rig;
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.captionText()).toBe("");
    sockets[0]!.serverConnect();
    harness.advance(9000);
    sockets[0]!.send({ nonsense: true }); // invalid: must not restart anything
    harness.advance(999);
    expect(rig.captionText()).toBe("");
    harness.advance(1); // 10 000 ms after the non-zero startedAt
    expect(rig.captionText()).toBe("Подключение…");
    harness.advance(19_999);
    expect(rig.captionText()).toBe("Подключение…");
    harness.advance(1); // 30 000 ms
    expect(rig.captionText()).toBe("Ожидание подключения к зеркалу");
    expect(rig.prePageEl().hidden).toBe(false);
  });

  it("G6: returning from a hidden tab lands on the current phase, ready stays neutral", async () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    harness.hidden = true;
    sockets[0]!.serverConnect();
    sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    // Frame is pending for the hidden tab: neutral logo, no timeout caption.
    harness.jump(40_000);
    harness.hidden = false; // the tab becomes visible again
    harness.emitVisibility();
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.captionText()).toBe("");
    harness.runFrames();
    await flush();
    expect(rig.prePageEl().hidden).toBe(true);
    // And without a ready snapshot, a late return shows the waiting phase directly.
    const rig2 = makeRig();
    rig2.harness.jump(35_000);
    rig2.harness.emitVisibility();
    expect(rig2.captionText()).toBe("Ожидание подключения к зеркалу");
    rig2.app.destroy();
    rig2.root.remove();
  });

  it("G6: first recovery survives disconnect and handshake, empty page clears it", async () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.send({ status: "recovery", streamId: STREAM_S, sequence: 1 });
    expect(rig.captionText()).toContain("Не удалось загрузить настройки");
    sockets[0]!.fire("disconnect", "gone");
    harness.advance(1000); // retry attempt
    sockets[sockets.length - 1]!.serverConnect(); // handshake without a snapshot
    expect(rig.captionText()).toContain("Не удалось загрузить настройки");
    sockets[sockets.length - 1]!.send(ready(STREAM_T, 1, PAGE_B, []));
    harness.runFrames();
    await flush();
    expect(rig.prePageEl().hidden).toBe(true);
    expect(rig.captionText()).toBe("");
    expect(rig.disconnectedIconEl().hidden).toBe(true);
    expect(rig.warningIconEl().hidden).toBe(true);
    harness.advance(5000); // the splash never returns
    expect(rig.prePageEl().hidden).toBe(true);
  });

  it("G6: grey icon at exactly 30 s without sync, cleared on confirmed ready", async () => {
    rig = makeRig();
    const { harness, sockets, rec } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(1);
    const ctx = rec.contexts[0] as Ctx;
    const host = rig.outer(W_CLOCK)?.firstElementChild;
    sockets[0]!.fire("disconnect", "gone");
    harness.advance(1000);
    sockets[sockets.length - 1]!.serverConnect(); // handshake alone does not resync
    harness.advance(28_999);
    expect(rig.disconnectedIconEl().hidden).toBe(true);
    harness.advance(1);
    expect(rig.disconnectedIconEl().hidden).toBe(false);
    expect(rig.warningIconEl().hidden).toBe(true);
    expect(rig.root.querySelectorAll(".display-service-indicator:not([hidden])")).toHaveLength(1);
    // Reconnect with the same stream/sequence pair on the new connection.
    harness.advance(6000);
    const socket = sockets[sockets.length - 1]!;
    socket.serverConnect();
    socket.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    expect(rig.disconnectedIconEl().hidden).toBe(true); // cleared at confirmation
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(1);
    expect(ctx.signal.aborted).toBe(false);
    expect(rig.outer(W_CLOCK)?.firstElementChild).toBe(host);
  });

  it("G6: recovery warning outranks a long disconnect; pending page and rotation kept", async () => {
    rig = makeRig();
    const { harness, sockets, rec } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()], { rotation: 90 }));
    harness.runFrames();
    await flush();
    const ctx = rec.contexts[0] as Ctx;
    sockets[0]!.send(
      ready(STREAM_S, 2, PAGE_B, [], {
        rotation: 0,
        page: { id: PAGE_B, background: { color: "#FF0000" }, widgets: [] },
      } as Partial<DisplayReadyState>),
    );
    sockets[0]!.send({ status: "recovery", streamId: STREAM_S, sequence: 3 });
    harness.runFrames();
    await flush();
    expect(rig.warningIconEl().hidden).toBe(false);
    expect(rig.serviceCanvasEl().style.transform).toContain("rotate(90deg)");
    sockets[0]!.fire("disconnect", "gone");
    harness.advance(60_000);
    expect(rig.warningIconEl().hidden).toBe(false);
    expect(rig.disconnectedIconEl().hidden).toBe(true);
    expect(rig.canvasEl().style.backgroundColor).not.toBe("rgb(255, 0, 0)");
    expect(ctx.signal.aborted).toBe(false);
    harness.advance(6000);
    const socket = sockets[sockets.length - 1]!;
    socket.serverConnect();
    socket.send(ready(STREAM_T, 1, PAGE_A, [displayWidget()], { rotation: 90 }));
    expect(rig.warningIconEl().hidden).toBe(true); // gone at confirmation, before the frame
    harness.runFrames();
    await flush();
    expect(rig.outer(W_CLOCK)).toBeDefined();
    expect(ctx.signal.aborted).toBe(false);
    expect(rig.serviceCanvasEl().style.transform).toContain("rotate(90deg)");
  });

  it("G6: an erroring widget does not trigger the general indicator", async () => {
    rig = makeRig();
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(
      ready(STREAM_S, 1, PAGE_A, [
        displayWidget({ id: "c07ad522-7a8a-4043-829d-e40c4e6d2237", type: "miroli.unknown" }),
        displayWidget({ id: W_NEIGHBOR, settings: { label: "Good" } }),
      ]),
    );
    rig.harness.runFrames();
    await flush();
    expect(rig.rec.contexts.map((c) => c.instanceId)).toEqual([W_NEIGHBOR]);
    expect(rig.disconnectedIconEl().hidden).toBe(true);
    expect(rig.warningIconEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(true);
  });

  it("G6: expires a delayed confirmation on visibility return before its timer runs", () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    const socket = sockets[0]!;
    socket.serverConnect();
    socket.send({ status: "recovery", streamId: STREAM_S, sequence: 1 });
    socket.sendScreenTest();
    const late = harness.timerEntries().find((t) => t.at === 3000)!.cb;
    harness.hidden = true;
    harness.jump(40_000);
    harness.hidden = false;
    harness.emitVisibility();
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.captionText()).toContain("Не удалось загрузить настройки");
    expect(harness.pendingTimers).toBe(0);
    socket.sendScreenTest();
    late();
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.advance(3000);
    expect(rig.screenTestEl().hidden).toBe(true);
  });

  it("G6: a snapshot at the extended deadline clears the test even with timers suspended", () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    const socket = sockets[0]!;
    socket.serverConnect();
    socket.sendScreenTest();
    harness.jump(2000);
    socket.sendScreenTest();
    harness.jump(2999);
    harness.emitVisibility();
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.jump(1);
    socket.send({ status: "recovery", streamId: STREAM_S, sequence: 1 });
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(false);
    expect(harness.pendingTimers).toBe(0);
  });

  it("G6: top-level clock and visibility overrides are shared with G4", () => {
    const harness = new Harness();
    harness.time = 100_000;
    const env = harness.environment();
    const root = document.createElement("div");
    const app = mountDisplay(root, {
      syncOptions: { createSocket: () => new FakeSocket(), environment: { now: () => 0 } },
      now: env.now,
      setTimeout: env.setTimeout,
      clearTimeout: env.clearTimeout,
      onVisibilityChange: env.onVisibilityChange,
    });
    try {
      const state = () => root.querySelector<HTMLElement>(".display-service")!.dataset.state;
      expect(state()).toBe("pre-page-logo");
      expect(harness.visibilityListeners).toBe(2);
      harness.advance(9999);
      expect(state()).toBe("pre-page-logo");
      harness.advance(1);
      expect(state()).toBe("pre-page-connecting");
    } finally {
      app.destroy();
    }
    expect(harness.visibilityListeners).toBe(0);
    expect(harness.pendingTimers).toBe(0);
  });

  it("G6: screen test repeats extend to 5 s from the first event and never reapplies the page", async () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.sendScreenTest();
    const firstEntry = harness.timerEntries().find((t) => t.at === 3000);
    expect(firstEntry).toBeDefined();
    const firstTimer = firstEntry!.cb;
    harness.advance(2000);
    sockets[0]!.sendScreenTest();
    firstTimer(); // forced stale callback: must not hide the new confirmation
    expect(rig.screenTestEl().hidden).toBe(false);
    expect(rig.prePageEl().hidden).toBe(true); // single "Miroli" while testing
    harness.advance(2999); // 4 999 ms from the first command
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.advance(1); // 5 000 ms from the first command
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.prePageEl().hidden).toBe(false);
    expect(rig.rec.contexts).toHaveLength(0); // the test itself applied nothing
  });

  it("G6: crossing the 30 s threshold under the confirmation applies only after it ends", async () => {
    rig = makeRig();
    const { harness, sockets, rec } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    harness.runFrames();
    await flush();
    const host = rig.outer(W_CLOCK)?.firstElementChild;
    sockets[0]!.fire("disconnect", "gone");
    harness.advance(28_000);
    const socket = sockets[sockets.length - 1]!;
    socket.serverConnect(); // transport up, no snapshot: syncLostAt is preserved
    harness.advance(1000);
    socket.sendScreenTest();
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.advance(1000); // the 30 s threshold passes underneath
    expect(rig.screenTestEl().hidden).toBe(false);
    harness.advance(2000); // confirmation ends 30+2 s after the loss
    expect(rig.screenTestEl().hidden).toBe(true);
    expect(rig.disconnectedIconEl().hidden).toBe(false);
    expect(rec.contexts).toHaveLength(1);
    expect(rig.outer(W_CLOCK)?.firstElementChild).toBe(host);
  });

  it("G6: geometry follows the logical canvas at every rotation, zero area and resize", async () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const current = makeRig();
      rig = current;
      current.setSize(1280, 720);
      current.sockets[0]!.serverConnect();
      current.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, [], { rotation }));
      current.harness.runFrames();
      await flush();
      const transform = current.serviceCanvasEl().style.transform;
      expect(transform).toContain(`rotate(${rotation}deg)`);
      expect(transform).toContain("scale(0.6666666666666666)");
      current.sockets[0]!.fire("disconnect", "gone");
      current.harness.advance(30_000);
      const icon = current.disconnectedIconEl();
      expect(icon.hidden).toBe(false);
      // 24 logical px with 24 logical px offsets, scaled by the canvas.
      expect(icon.style.width).toBe("24px");
      expect(icon.style.height).toBe("24px");
      expect(icon.style.right).toBe("24px");
      expect(icon.style.bottom).toBe("24px");
      // Zero area, then back, without any Backend traffic.
      current.reportSize(0, 0);
      expect(current.serviceCanvasEl().style.visibility).toBe("hidden");
      current.reportSize(1280, 720);
      expect(current.serviceCanvasEl().style.visibility).not.toBe("hidden");
      expect(current.disconnectedIconEl().hidden).toBe(false);
      current.app.destroy();
      current.root.remove();
    }
    // Fractional scale in portrait.
    rig = makeRig();
    rig.setSize(720, 1280);
    rig.sockets[0]!.serverConnect();
    rig.sockets[0]!.send(ready(STREAM_S, 1, PAGE_A, []));
    rig.harness.runFrames();
    await flush();
    expect(rig.serviceCanvasEl().style.transform).toContain("scale(0.6666666666666666)");
    expect(rig.serviceCanvasEl().style.width).toBe("1080px");
    expect(rig.serviceCanvasEl().style.height).toBe("1920px");
  });

  it("G6: destroy cancels timers and subscriptions; late events are inert; remount is single", async () => {
    rig = makeRig();
    const { harness, sockets } = rig;
    sockets[0]!.serverConnect();
    sockets[0]!.sendScreenTest();
    const captured = harness.timerEntries().map((t) => t.cb);
    const staleHandlers = sockets[0]!.handlers(SOCKET_EVENTS.displayState);
    rig.app.destroy();
    rig.app.destroy();
    expect(rig.root.querySelector(".display-service")).toBeNull();
    expect(harness.pendingTimers).toBe(0);
    expect(harness.visibilityListeners).toBe(0);
    for (const cb of captured) cb();
    for (const handler of staleHandlers) handler(ready(STREAM_S, 9, PAGE_A, []));
    harness.runFrames();
    await flush();
    expect(rig.rec.contexts).toHaveLength(0);
    const remounted = makeRigOn(rig.root, harness, sockets, rig.rec, rig);
    rig = remounted;
    expect(rig.root.querySelectorAll(".display-service")).toHaveLength(1);
    sockets[sockets.length - 1]!.serverConnect();
    sockets[sockets.length - 1]!.send(ready(STREAM_S, 1, PAGE_A, [displayWidget()]));
    harness.runFrames();
    await flush();
    expect(rig.rec.contexts).toHaveLength(1);
    expect(rig.prePageEl().hidden).toBe(true);
  });

  it("G7 load: 1000 real page switches leave exactly one live page and no leaked controllers/nodes", async () => {
    rig = makeRig();
    const { sockets, harness, rec } = rig;
    const socket = sockets[0]!;
    socket.serverConnect();
    const pageA = () => [displayWidget()];
    const pageB = () => [displayWidget({ id: W_NEIGHBOR, settings: { label: "B" } })];
    socket.send(ready(STREAM_S, 1, PAGE_A, pageA()));
    harness.runFrames();
    await flush();
    expect(rec.contexts).toHaveLength(1);

    for (let i = 0; i < 1000; i++) {
      const toB = i % 2 === 0;
      socket.send(ready(STREAM_S, i + 2, toB ? PAGE_B : PAGE_A, toB ? pageB() : pageA()));
      harness.runFrames();
      await flush();
      // Each switch is fully applied before the next is counted.
      expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(1);
      expect(rig.outer(toB ? W_NEIGHBOR : W_CLOCK)).toBeDefined();
    }
    // 1 initial + 1000 switches = 1001 mounts; all but the last destroyed/aborted.
    expect(rec.contexts).toHaveLength(1001);
    expect(rec.destroys).toBe(1000);
    const live = rec.contexts.filter((c) => !c.signal.aborted);
    expect(live).toHaveLength(1);
    expect(live[0]?.instanceId).toBe(W_CLOCK); // i=999 -> PAGE_A
    expect(rig.root.querySelectorAll("[data-instance-id]")).toHaveLength(1);
    expect(rig.outer(W_CLOCK)).toBeDefined();
    expect(rig.outer(W_NEIGHBOR)).toBeUndefined();

    rig.app.destroy();
    expect(rec.destroys).toBe(1001);
    expect(rec.contexts.every((c) => c.signal.aborted)).toBe(true);
    expect(harness.pendingTimers).toBe(0);
    expect(harness.visibilityListeners).toBe(0);
    expect(rig.root.querySelector(".display-app")).toBeNull();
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
