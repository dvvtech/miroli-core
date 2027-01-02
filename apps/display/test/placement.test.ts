import {
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  type PageConfiguration,
  type WidgetInstance,
  type WidgetLayout,
  type WidgetStyle,
} from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WidgetContext, WidgetDefinition, WidgetSize } from "../src/runtime/contracts";
import {
  createWidgetPlacementLayer,
  type WidgetPlacementLayer,
} from "../src/placement/widgetPlacement";
import { createWidgetRuntime } from "../src/runtime/runtime";

type Settings = { label: string };
type Ctx = WidgetContext<Settings>;

const SCHEMA = { label: { type: "string", label: "Label", default: "Widget" } } as const;

function manifest(id: string, overrides: Record<string, unknown> = {}) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1, ...overrides });
  if (!parsed.success) throw new Error("bad test manifest");
  return parsed.value;
}

interface Recorded {
  contexts: Ctx[];
  updates: Ctx[];
  resizes: { instanceId: string; size: WidgetSize }[];
  destroys: number;
}

function definition(rec: Recorded): WidgetDefinition<Settings> {
  return {
    mount(context) {
      rec.contexts.push(context);
      context.container.textContent = context.settings.label;
      return {
        update(next) {
          rec.updates.push(next);
        },
        resize(size) {
          rec.resizes.push({ instanceId: context.instanceId, size });
        },
        destroy() {
          rec.destroys += 1;
        },
      };
    },
  };
}

const BASE_STYLE: WidgetStyle = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  borderColor: "#FFFFFF",
  padding: 0,
  rotation: 0,
};

function layout(overrides: Partial<WidgetLayout> = {}): WidgetLayout {
  return {
    x: 10,
    y: 20,
    width: 440,
    height: 240,
    zIndex: 0,
    locked: false,
    source: "user",
    ...overrides,
  };
}

let seq = 0;
function widget(overrides: Partial<WidgetInstance> = {}): WidgetInstance {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    type: "miroli.clock",
    settingsVersion: 1,
    name: "Widget",
    visible: true,
    layouts: { landscape: layout(), portrait: layout({ x: 30, y: 40, width: 240, height: 440 }) },
    style: { ...BASE_STYLE },
    settings: { label: "One" },
    ...overrides,
  };
}

function page(widgets: WidgetInstance[], color = "#112233"): PageConfiguration {
  return {
    id: "page-1",
    name: "Main",
    background: { color },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function installFrames() {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  return {
    runFrames() {
      const cbs = [...queue.values()];
      queue.clear();
      for (const cb of cbs) cb(0);
    },
  };
}

interface Setup {
  container: HTMLElement;
  foreign: HTMLElement;
  layer: WidgetPlacementLayer;
  rec: Recorded;
  scaledRec: Recorded;
  canvas: () => HTMLElement;
  outer: (id: string) => HTMLElement | undefined;
  runtimeHostOf: (id: string) => HTMLElement;
}

function setup(
  options: { deferredClock?: Promise<unknown>; loaderFor?: (type: string) => unknown } = {},
): Setup {
  const rec: Recorded = { contexts: [], updates: [], resizes: [], destroys: 0 };
  const scaledRec: Recorded = { contexts: [], updates: [], resizes: [], destroys: 0 };
  const registry = createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: SCHEMA },
    {
      manifest: manifest("miroli.scaled", {
        layout: { resizeMode: "scale", defaultWidth: 400, defaultHeight: 150 },
      }),
      settings: SCHEMA,
    },
  ]);
  const clockDef = definition(rec);
  const scaledDef = definition(scaledRec);
  const container = document.createElement("div");
  const foreign = document.createElement("span");
  foreign.textContent = "keep me";
  container.append(foreign);
  document.body.append(container);

  const getLoader = (type: string) => {
    if (options.loaderFor) return options.loaderFor(type) as never;
    if (type === "miroli.clock") {
      return options.deferredClock
        ? () =>
            options.deferredClock as Promise<{
              definition: WidgetDefinition<Settings>;
              css: string | undefined;
            }>
        : async () => ({ definition: clockDef, css: undefined });
    }
    if (type === "miroli.scaled") return async () => ({ definition: scaledDef, css: undefined });
    return undefined;
  };

  const layer = createWidgetPlacementLayer(container, {
    observeResize: false,
    registry,
    createRuntime: () => createWidgetRuntime({ registry, getLoader }),
  });

  const canvas = () => container.lastElementChild?.firstElementChild as HTMLElement;
  return {
    container,
    foreign,
    layer,
    rec,
    scaledRec,
    canvas,
    outer: (id) => canvas().querySelector<HTMLElement>(`[data-instance-id="${id}"]`) ?? undefined,
    runtimeHostOf: (id) => {
      const el = canvas().querySelector<HTMLElement>(`[data-instance-id="${id}"] > div`);
      if (el === null) throw new Error(`no runtime host for ${id}`);
      return el;
    },
  };
}

function applyPage(
  layer: WidgetPlacementLayer,
  widgets: WidgetInstance[],
  extra: Record<string, unknown> = {},
) {
  layer.apply({
    page: page(widgets),
    locale: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    size: { width: 1920, height: 1080 },
    ...extra,
  } as never);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("placement geometry on the canvas element", () => {
  it("sizes, rotates and backgrounds the logical canvas", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w], { rotation: 90, size: { width: 1920, height: 1080 } });
    await flush();
    const c = s.canvas();
    expect(c.style.width).toBe("1080px");
    expect(c.style.height).toBe("1920px");
    expect(c.style.backgroundColor).toBeTruthy();
    expect(c.style.transform).toContain("rotate(90deg)");
    expect(c.style.transform).toContain("scale(1)");
    // Portrait (after the swap) layout is used: x=30 from the portrait entry.
    expect(s.outer(w.id)?.style.left).toBe("30px");
    s.layer.destroy();
  });

  it("applies all seven WidgetStyle fields to the outer rectangle", async () => {
    const s = setup();
    const w = widget({
      style: {
        opacity: 0.5,
        backgroundColor: "#FF0000",
        borderRadius: 12,
        borderWidth: 5,
        borderColor: "#00FF00",
        padding: 15,
        rotation: 33,
      },
    });
    applyPage(s.layer, [w]);
    await flush();
    const outer = s.outer(w.id) as HTMLElement;
    expect(outer.style.left).toBe("10px");
    expect(outer.style.top).toBe("20px");
    expect(outer.style.width).toBe("440px");
    expect(outer.style.height).toBe("240px");
    expect(outer.style.opacity).toBe("0.5");
    expect(outer.style.backgroundColor).toBe("rgb(255, 0, 0)");
    expect(outer.style.borderRadius).toBe("12px");
    expect(outer.style.borderWidth).toBe("5px");
    expect(outer.style.borderColor).toBe("rgb(0, 255, 0)");
    expect(outer.style.padding).toBe("15px");
    expect(outer.style.transform).toBe("rotate(33deg)");
    expect(outer.style.overflow).toBe("hidden");
    expect(outer.style.boxSizing).toBe("border-box");
    s.layer.destroy();
  });
});

describe("responsive and scale content sizing", () => {
  it("responsive: control example receives 400x200 (440x240, border 5 + padding 15)", async () => {
    const s = setup();
    const w = widget({
      style: { ...BASE_STYLE, borderWidth: 5, padding: 15 },
    });
    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(1);
    const ctx = s.rec.contexts[0] as unknown as Ctx;
    expect(ctx.size).toEqual({ width: 400, height: 200 });
    expect(s.rec.resizes).toEqual([{ instanceId: w.id, size: { width: 400, height: 200 } }]);
    const host = s.runtimeHostOf(w.id);
    expect(host.style.width).toBe("400px");
    expect(host.style.height).toBe("200px");
    // Runtime wrapper and Shadow-DOM container agree at 100%.
    const wrapper = host.firstElementChild as HTMLElement;
    expect(wrapper.style.width).toBe("100%");
    expect(wrapper.style.height).toBe("100%");
    const containerEl = [...(wrapper.shadowRoot?.children ?? [])].find(
      (n) => n.tagName === "DIV",
    ) as HTMLElement;
    expect(containerEl.style.width).toBe("100%");
    expect(containerEl.style.height).toBe("100%");
    expect(containerEl).toBe(ctx.container);
    s.layer.destroy();
  });

  it("scale: base 400x150 is fit (factor 1) into 400x200 inner, no resize/update on outer change", async () => {
    const frames = installFrames();
    const s = setup();
    const w = widget({
      type: "miroli.scaled",
      style: { ...BASE_STYLE, borderWidth: 5, padding: 15 },
    });
    applyPage(s.layer, [w]);
    await flush();
    expect(s.scaledRec.contexts).toHaveLength(1);
    const ctx = s.scaledRec.contexts[0] as unknown as Ctx;
    expect(ctx.size).toEqual({ width: 400, height: 150 });
    expect(s.scaledRec.resizes).toHaveLength(0);
    const host = s.runtimeHostOf(w.id);
    expect(host.style.width).toBe("400px");
    expect(host.style.height).toBe("150px");
    expect(host.style.transform).toBe("scale(1)");

    // Shrink the outer box: scale mode must not call update/resize.
    applyPage(s.layer, [
      widget({
        id: w.id,
        type: "miroli.scaled",
        layouts: { landscape: layout({ width: 240, height: 140 }) },
        style: { ...BASE_STYLE, borderWidth: 5, padding: 15 },
      }),
    ]);
    await flush();
    frames.runFrames();
    expect(s.scaledRec.contexts).toHaveLength(1);
    expect(s.scaledRec.updates).toHaveLength(0);
    expect(s.scaledRec.resizes).toHaveLength(0);
    // Inner is now 200x100: factor min(200/400, 100/150) = 0.5.
    expect(s.runtimeHostOf(w.id).style.transform).toBe("scale(0.5)");
    s.layer.destroy();
  });

  it("zero inner size frees the instance and restores it when space returns", async () => {
    const s = setup();
    const style = { ...BASE_STYLE, borderWidth: 5, padding: 15 };
    const w = widget({ style });
    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(1);
    const first = s.rec.contexts[0] as unknown as Ctx;

    // Padding now eats the whole 440x240 rectangle.
    applyPage(s.layer, [widget({ id: w.id, style: { ...BASE_STYLE, padding: 300 } })]);
    await flush();
    expect(first.signal.aborted).toBe(true);
    expect(s.rec.destroys).toBe(1);
    expect(s.runtimeHostOf(w.id).childNodes).toHaveLength(0);

    // Space returns: a fresh instance is mounted on the same host node.
    const hostBefore = s.runtimeHostOf(w.id);
    applyPage(s.layer, [widget({ id: w.id, style })]);
    await flush();
    expect(s.rec.contexts).toHaveLength(2);
    expect(s.runtimeHostOf(w.id)).toBe(hostBefore);
    expect((s.rec.contexts[1] as unknown as Ctx).signal.aborted).toBe(false);
    s.layer.destroy();
  });
});

describe("instance preservation", () => {
  it("two UUIDs of one type run independently; hiding one frees only it", async () => {
    const s = setup();
    const a = widget({ settings: { label: "A" } });
    const b = widget({ settings: { label: "B" }, layouts: { landscape: layout({ x: 600 }) } });
    applyPage(s.layer, [a, b]);
    await flush();
    expect(s.rec.contexts.map((c) => c.instanceId)).toEqual([a.id, b.id]);
    const [ca, cb] = s.rec.contexts as unknown as [Ctx, Ctx];
    expect(ca.container).not.toBe(cb.container);

    applyPage(s.layer, [widget({ ...b })]);
    await flush();
    expect(ca.signal.aborted).toBe(true);
    expect(cb.signal.aborted).toBe(false);
    expect(s.outer(a.id)).toBeUndefined();
    expect(s.outer(b.id)).toBeDefined();
    s.layer.destroy();
  });

  it("move, style-only change, repeat and 180-degree screen turn do not call the widget", async () => {
    const frames = installFrames();
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    const ctx = s.rec.contexts[0] as unknown as Ctx;
    const hostNode = s.runtimeHostOf(w.id);
    expect(s.rec.resizes).toHaveLength(1); // initial responsive notification

    // Repeat of the same input.
    applyPage(s.layer, [widget({ id: w.id })]);
    // Move only.
    applyPage(s.layer, [widget({ id: w.id, layouts: { landscape: layout({ x: 111, y: 222 }) } })]);
    // Style-only change (opacity/background/widget rotation), same size.
    applyPage(s.layer, [
      widget({
        id: w.id,
        layouts: { landscape: layout({ x: 111, y: 222 }) },
        style: { ...BASE_STYLE, opacity: 0.25, backgroundColor: "#0000FF", rotation: 45 },
      }),
    ]);
    // Screen rotation 0 -> 180 keeps landscape geometry and inner size.
    applyPage(
      s.layer,
      [
        widget({
          id: w.id,
          layouts: { landscape: layout({ x: 111, y: 222 }) },
          style: { ...BASE_STYLE, opacity: 0.25, backgroundColor: "#0000FF", rotation: 45 },
        }),
      ],
      { rotation: 180 },
    );
    await flush();
    frames.runFrames();

    expect(s.rec.contexts).toHaveLength(1);
    expect(s.rec.updates).toHaveLength(0);
    expect(s.rec.resizes).toHaveLength(1);
    expect(s.rec.destroys).toBe(0);
    expect(ctx.signal.aborted).toBe(false);
    expect(s.runtimeHostOf(w.id)).toBe(hostNode);
    expect(s.outer(w.id)?.style.left).toBe("111px");
    expect(s.outer(w.id)?.style.opacity).toBe("0.25");
    s.layer.destroy();
  });

  it("settings change still reaches update with the same container and signal", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    const first = s.rec.contexts[0] as unknown as Ctx;
    applyPage(s.layer, [widget({ id: w.id, settings: { label: "Changed" } })]);
    await flush();
    expect(s.rec.updates).toHaveLength(1);
    const next = s.rec.updates[0] as unknown as Ctx;
    expect(next.container).toBe(first.container);
    expect(next.signal).toBe(first.signal);
    expect(next.settings.label).toBe("Changed");
    s.layer.destroy();
  });

  it("zIndex order with index tie-break is kept after reordering the page array", async () => {
    const s = setup();
    const a = widget({ layouts: { landscape: layout({ zIndex: 1 }) } });
    const b = widget({ layouts: { landscape: layout({ zIndex: 1, x: 500 }) } });
    const c = widget({ layouts: { landscape: layout({ zIndex: 5, x: 900 }) } });
    applyPage(s.layer, [a, b, c]);
    await flush();
    const order = () =>
      [...s.canvas().children].map((el) => (el as HTMLElement).dataset.instanceId);
    expect(order()).toEqual([a.id, b.id, c.id]); // b above a (later), c top (zIndex 5)

    const ctxA = s.rec.contexts.find((x) => x.instanceId === a.id) as unknown as Ctx;
    // Reorder the array: b before a now wins the tie.
    applyPage(s.layer, [b, a, c]);
    await flush();
    expect(order()).toEqual([b.id, a.id, c.id]);
    expect(s.rec.contexts).toHaveLength(3); // nothing recreated
    expect(ctxA.signal.aborted).toBe(false);
    s.layer.destroy();
  });
});

describe("visibility, layouts and unknown types", () => {
  it("skips invisible widgets and widgets without the needed layout", async () => {
    const s = setup();
    const hidden = widget({ visible: false });
    const portraitOnly = widget({ layouts: { portrait: layout() } });
    const normal = widget();
    // 1920x1080 @0 is landscape: portraitOnly has no usable layout here.
    applyPage(s.layer, [hidden, portraitOnly, normal]);
    await flush();
    expect(s.rec.contexts.map((c) => c.instanceId)).toEqual([normal.id]);
    expect(s.outer(hidden.id)).toBeUndefined();
    expect(s.outer(portraitOnly.id)).toBeUndefined();

    // Rotating to portrait makes the portrait layout available again.
    applyPage(s.layer, [hidden, portraitOnly, normal], { rotation: 90 });
    await flush();
    expect(s.outer(portraitOnly.id)).toBeDefined();
    expect(s.rec.contexts.map((c) => c.instanceId)).toEqual(
      expect.arrayContaining([normal.id, portraitOnly.id]),
    );
    s.layer.destroy();
  });

  it("square area uses landscape when both layouts exist, portrait alone also works", async () => {
    const s = setup();
    const both = widget({
      layouts: {
        landscape: layout({ x: 1 }),
        portrait: layout({ x: 2 }),
      },
    });
    const portraitOnly = widget({ layouts: { portrait: layout({ x: 3 }) } });
    applyPage(s.layer, [both, portraitOnly], { size: { width: 1000, height: 1000 } });
    await flush();
    expect(s.outer(both.id)?.style.left).toBe("1px");
    expect(s.outer(portraitOnly.id)?.style.left).toBe("3px");
    s.layer.destroy();
  });

  it("unknown type does not break neighbours and does not throw", async () => {
    const s = setup();
    const unknown = widget({ type: "miroli.unknown" });
    const normal = widget();
    expect(() => applyPage(s.layer, [unknown, normal])).not.toThrow();
    await flush();
    expect(s.rec.contexts.map((c) => c.instanceId)).toEqual([normal.id]);
    expect(s.outer(unknown.id)).toBeDefined(); // styled empty box, no content
    expect(s.runtimeHostOf(unknown.id).childNodes).toHaveLength(0);
    s.layer.destroy();
  });
});

describe("zero size deferral and loading races", () => {
  it("zero available size defers without touching the Runtime, then restores", async () => {
    const frames = installFrames();
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w], { size: { width: 0, height: 0 } });
    await flush();
    expect(s.rec.contexts).toHaveLength(0); // nothing mounted with invalid size

    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(1);
    const ctx = s.rec.contexts[0] as unknown as Ctx;

    // Hide the container (zero size): the live instance is left alone.
    s.layer.resize({ width: 0, height: 0 });
    await flush();
    frames.runFrames();
    expect(ctx.signal.aborted).toBe(false);
    expect(s.rec.destroys).toBe(0);

    // Size returns: same input re-applied, instance preserved.
    s.layer.resize({ width: 1920, height: 1080 });
    await flush();
    frames.runFrames();
    expect(s.rec.contexts).toHaveLength(1);
    expect(s.rec.updates).toHaveLength(0);
    expect(ctx.signal.aborted).toBe(false);
    s.layer.destroy();
  });

  it("hiding during loading discards the late load; re-showing mounts fresh", async () => {
    let resolveLoad:
      | ((v: { definition: WidgetDefinition<Settings>; css: string | undefined }) => void)
      | undefined;
    const gate = new Promise<{ definition: WidgetDefinition<Settings>; css: string | undefined }>(
      (res) => {
        resolveLoad = res;
      },
    );
    const earlyRec: Recorded = { contexts: [], updates: [], resizes: [], destroys: 0 };
    void earlyRec;
    const s = setup({ deferredClock: gate });
    const w = widget();

    applyPage(s.layer, [w]);
    expect(s.rec.contexts).toHaveLength(0); // still loading

    // Hide before the loader settles, then let it settle late.
    applyPage(s.layer, []);
    resolveLoad?.({ definition: definition(s.rec), css: undefined });
    await flush();
    expect(s.rec.contexts).toHaveLength(0);
    expect(s.outer(w.id)).toBeUndefined();

    // Show again: the (already resolved) loader mounts a new instance.
    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(1);
    expect(s.outer(w.id)).toBeDefined();
    s.layer.destroy();
  });
});

describe("ResizeObserver and destroy", () => {
  it("observes the container, applies reported sizes and disconnects on destroy", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    let disconnected = false;
    class FakeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    }
    vi.stubGlobal("ResizeObserver", FakeObserver);

    const rec: Recorded = { contexts: [], updates: [], resizes: [], destroys: 0 };
    const registry = createBuiltinWidgetRegistry([
      { manifest: manifest("miroli.clock"), settings: SCHEMA },
    ]);
    const container = document.createElement("div");
    document.body.append(container);
    const layer = createWidgetPlacementLayer(container, {
      registry,
      createRuntime: () =>
        createWidgetRuntime({
          registry,
          getLoader: () => async () => ({ definition: definition(rec), css: undefined }),
        }),
    });
    const w = widget();
    layer.apply({
      page: page([w]),
      locale: "ru",
      timeZone: "UTC",
      rotation: 0,
      size: { width: 800, height: 600 },
    });
    await flush();
    expect(rec.contexts).toHaveLength(1);

    const cb = callbacks[0] as ResizeObserverCallback;
    cb([{ contentRect: { width: 1920, height: 1080 } } as never], {} as never);
    await flush();
    const canvasEl = container.lastElementChild?.firstElementChild as HTMLElement;
    expect(canvasEl.style.width).toBe("1920px");

    layer.destroy();
    expect(disconnected).toBe(true);
  });

  it("destroy releases everything, keeps foreign nodes, and is idempotent", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    const ctx = s.rec.contexts[0] as unknown as Ctx;

    s.layer.destroy();
    s.layer.destroy(); // safe repeat
    expect(ctx.signal.aborted).toBe(true);
    expect(s.rec.destroys).toBe(1);
    expect(s.container.contains(s.foreign)).toBe(true);
    expect(s.container.childNodes).toHaveLength(1); // only the foreign node remains
    expect(s.container.style.position).toBe("");

    // Applying after destroy is a no-op.
    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(1);
    expect(s.container.childNodes).toHaveLength(1);
  });

  it("leaving the page frees instances and removes only owned nodes", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    const ctx = s.rec.contexts[0] as unknown as Ctx;
    applyPage(s.layer, []);
    await flush();
    expect(ctx.signal.aborted).toBe(true);
    expect(s.canvas().childNodes).toHaveLength(0);
    expect(s.container.contains(s.foreign)).toBe(true);
    s.layer.destroy();
  });
});

describe("placement isolation (MC-003E-R1)", () => {
  it("applies the newest deferred page when the observer reports the same size again", async () => {
    let report!: (width: number) => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          report = (width) =>
            cb([{ contentRect: { width, height: 1080 } } as ResizeObserverEntry], this);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const container = document.createElement("div");
    const layer = createWidgetPlacementLayer(container);
    const a = widget();
    const b = widget();
    applyPage(layer, [a]);
    report(0);
    applyPage(layer, [b], { size: { width: 0, height: 0 } });
    expect(container.querySelector("[data-instance-id]")?.getAttribute("data-instance-id")).toBe(
      a.id,
    );
    report(1920);
    await flush();
    expect(container.querySelector("[data-instance-id]")?.getAttribute("data-instance-id")).toBe(
      b.id,
    );
    layer.destroy();
  });

  it("sizes the container before mount and preserves widget-owned display across updates", async () => {
    const initial: string[] = [];
    let grid!: HTMLElement;
    const def: WidgetDefinition<Settings> = {
      mount(ctx) {
        grid = ctx.container;
        const wrapper = (grid.getRootNode() as ShadowRoot).host as HTMLElement;
        initial.push(
          wrapper.style.width,
          wrapper.style.height,
          grid.style.width,
          grid.style.height,
        );
        grid.style.display = "grid";
      },
    };
    const s = setup({ loaderFor: () => async () => ({ definition: def }) });
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    applyPage(s.layer, [w]);
    expect(initial).toEqual(["100%", "100%", "100%", "100%"]);
    expect(grid.style.display).toBe("grid");
    s.layer.destroy();
  });

  it("keeps live DOM connected for identical pages, moves and style changes", async () => {
    const s = setup();
    const a = widget(),
      b = widget();
    applyPage(s.layer, [a, b]);
    await flush();
    const observer = new MutationObserver(() => {});
    observer.observe(s.canvas(), { childList: true });
    applyPage(s.layer, [a, b]);
    applyPage(s.layer, [
      { ...a, layouts: { landscape: layout({ x: 89 }) } },
      { ...b, style: { ...BASE_STYLE, opacity: 0.6 } },
    ]);
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
    s.layer.destroy();
  });

  it("bounds decorations when padding or borders would expand the box", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    for (const borderWidth of [5, 500]) {
      applyPage(s.layer, [{ ...w, style: { ...BASE_STYLE, borderWidth, padding: 300 } }]);
      const el = s.outer(w.id)!;
      expect(parseFloat(el.style.borderWidth) + parseFloat(el.style.padding)).toBeLessThanOrEqual(
        120,
      );
      expect(el.style.width).toBe("440px");
      expect(el.style.height).toBe("240px");
      expect(s.rec.destroys).toBe(1);
    }
    applyPage(s.layer, [w]);
    await flush();
    expect(s.rec.contexts).toHaveLength(2);
    s.layer.destroy();
  });

  it("does not override a stylesheet-positioned parent and restores inline static", () => {
    const css = document.createElement("style");
    css.textContent = ".placement-host { position: absolute; }";
    document.body.append(css);
    const host = document.createElement("div");
    host.className = "placement-host";
    document.body.append(host);
    const layer = createWidgetPlacementLayer(host);
    expect(getComputedStyle(host).position).toBe("absolute");
    layer.destroy();
    host.style.position = "static";
    const next = createWidgetPlacementLayer(host);
    expect(host.style.position).toBe("relative");
    next.destroy();
    expect(host.style.position).toBe("static");
  });

  it("does not carry a controller across pages even when the widget UUID collides (G5)", async () => {
    const s = setup();
    const w = widget();
    applyPage(s.layer, [w]);
    await flush();
    const first = s.rec.contexts[0] as unknown as Ctx;
    const firstHost = s.runtimeHostOf(w.id);

    // Same widget UUID, different page id: previous instance is released
    // and a fresh one mounts on a new host instead of being reused.
    s.layer.apply({
      page: { ...page([widget({ id: w.id, settings: { label: "Other page" } })]), id: "page-2" },
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: { width: 1920, height: 1080 },
    });
    await flush();
    expect(first.signal.aborted).toBe(true);
    expect(s.rec.destroys).toBe(1);
    expect(s.rec.contexts).toHaveLength(2);
    expect(s.runtimeHostOf(w.id)).not.toBe(firstHost);
    expect((s.rec.contexts[1] as unknown as Ctx).signal).not.toBe(first.signal);

    // Re-applying the same (second) page preserves the new instance.
    s.layer.apply({
      page: { ...page([widget({ id: w.id, settings: { label: "Other page" } })]), id: "page-2" },
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: { width: 1920, height: 1080 },
    });
    await flush();
    expect(s.rec.contexts).toHaveLength(2);
    expect(s.rec.destroys).toBe(1);
    s.layer.destroy();
  });

  it("finishes releasing every old UUID when abort re-enters the new page", async () => {
    const a = widget(),
      b = widget();
    const s = setup();
    const showB = (color: string) =>
      s.layer.apply({
        page: { ...page([b], color), id: "page-2" },
        locale: "ru-RU",
        timeZone: "Europe/Moscow",
        rotation: 0,
        size: { width: 1920, height: 1080 },
      });
    applyPage(s.layer, [a, b]);
    await flush();
    const first = s.rec.contexts.find((c) => c.instanceId === a.id)!;
    const second = s.rec.contexts.find((c) => c.instanceId === b.id)!;
    const oldHost = s.runtimeHostOf(b.id);
    first.signal.addEventListener("abort", () => showB("#445566"));
    showB("#123456");
    await flush();
    expect(second.signal.aborted).toBe(true);
    expect(s.rec.destroys).toBe(2);
    expect(s.rec.contexts).toHaveLength(3);
    expect(s.runtimeHostOf(b.id)).not.toBe(oldHost);
    expect(s.canvas().style.backgroundColor).toBe("rgb(68, 85, 102)");
    s.layer.destroy();
  });

  it("keeps the most recent page applied synchronously during teardown", async () => {
    const a = widget(),
      b = widget(),
      c = widget();
    const def: WidgetDefinition<Settings> = {
      mount(ctx) {
        if (ctx.instanceId === a.id)
          ctx.signal.addEventListener("abort", () => applyPage(s.layer, [c]));
      },
    };
    const s = setup({ loaderFor: () => async () => ({ definition: def }) });
    applyPage(s.layer, [a]);
    await flush();
    applyPage(s.layer, [b]);
    await flush();
    expect([...s.canvas().children].map((el) => el.getAttribute("data-instance-id"))).toEqual([
      c.id,
    ]);
    s.layer.destroy();
  });
});

describe("automatic recovery through placement (MC-003H1)", () => {
  function failingSetup(badId: string) {
    const attempts: string[] = [];
    const goodContexts: Ctx[] = [];
    const def: WidgetDefinition<Settings> = {
      mount(ctx) {
        attempts.push(ctx.instanceId);
        ctx.container.textContent = ctx.settings.label;
        if (ctx.instanceId === badId) throw new Error("mount boom");
        goodContexts.push(ctx);
        return {
          destroy() {},
        };
      },
    };
    const s = setup({ loaderFor: () => async () => ({ definition: def }) });
    return { s, attempts, goodContexts };
  }

  it("a repeated snapshot does not shift the deadline; hiding cancels; the neighbour stays", async () => {
    vi.useFakeTimers();
    const bad = widget({ settings: { label: "Bad" } });
    const good = widget({ settings: { label: "Good" } });
    const { s, attempts, goodContexts } = failingSetup(bad.id);

    applyPage(s.layer, [bad, good]);
    await flush();
    expect(attempts).toEqual([bad.id, good.id]);
    expect(s.runtimeHostOf(bad.id).childNodes).toHaveLength(0); // failed mount cleaned up
    expect(s.runtimeHostOf(good.id).childNodes).toHaveLength(1);
    const goodCtx = goodContexts[0] as unknown as Ctx;

    // Repeat the identical snapshot at t=2000: the 5s deadline from the
    // first failure (t=0) must not move.
    vi.advanceTimersByTime(2_000);
    applyPage(s.layer, [bad, good]);
    await flush();
    expect(attempts).toEqual([bad.id, good.id]);
    vi.advanceTimersByTime(2_999);
    await flush();
    expect(attempts).toEqual([bad.id, good.id]);
    vi.advanceTimersByTime(1);
    await flush();
    expect(attempts).toEqual([bad.id, good.id, bad.id]);

    // Hiding the failing instance cancels its pending retry for good; the
    // neighbour stays visible on the same page throughout.
    applyPage(s.layer, [good]);
    await flush();
    expect(s.outer(bad.id)).toBeUndefined();
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(attempts).toEqual([bad.id, good.id, bad.id]);
    expect(goodContexts).toHaveLength(1); // neighbour never restarted
    expect(goodCtx.signal.aborted).toBe(false);
    expect(s.runtimeHostOf(good.id).childNodes).toHaveLength(1);
    s.layer.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("changing the page cancels the pending retry of the previous page", async () => {
    vi.useFakeTimers();
    const bad = widget({ settings: { label: "Bad" } });
    const good = widget({ settings: { label: "Good" } });
    const { s, attempts, goodContexts } = failingSetup(bad.id);

    applyPage(s.layer, [bad, good]);
    await flush();
    expect(attempts).toEqual([bad.id, good.id]);

    // New page id with only the neighbour (same UUID): placement releases
    // the whole previous page, including the failing instance's wait.
    s.layer.apply({
      page: { ...page([good]), id: "page-2" },
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: { width: 1920, height: 1080 },
    });
    await flush();
    expect(goodContexts).toHaveLength(2);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(attempts).toEqual([bad.id, good.id, good.id]); // bad never retried
    s.layer.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});
