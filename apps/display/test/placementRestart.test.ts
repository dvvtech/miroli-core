import {
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  type PageConfiguration,
  type WidgetInstance,
  type WidgetLayout,
  type WidgetStyle,
} from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WidgetContext } from "../src/runtime/contracts";
import { createWidgetPlacementLayer } from "../src/placement/widgetPlacement";

type Settings = { label: string };
type Ctx = WidgetContext<Settings>;

function manifest(id: string) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1 });
  if (!parsed.success) throw new Error("bad manifest");
  return parsed.value;
}

const SCHEMA = { label: { type: "string", label: "Label", default: "W" } } as const;
const STYLE: WidgetStyle = {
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
    name: "W",
    visible: true,
    layouts: { landscape: layout(), portrait: layout({ width: 240, height: 440 }) },
    style: { ...STYLE },
    settings: { label: "One" },
    ...overrides,
  };
}

function page(id: string, widgets: WidgetInstance[]): PageConfiguration {
  return {
    id,
    name: id,
    background: { color: "#000000" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets,
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function setup(loader: () => Promise<{ definition: unknown; css: undefined }>) {
  const mounts: Ctx[] = [];
  let destroys = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const registry = createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: SCHEMA },
  ]);
  const layer = createWidgetPlacementLayer(container, {
    observeResize: false,
    runtimeDependencies: {
      registry,
      getLoader: () => loader as never,
    },
  });
  void mounts;
  return { layer, container, mounts, destroys: () => destroys, bumpDestroy: () => (destroys += 1) };
}

function recordingLoader(record: { mounts: Ctx[]; destroys: number }) {
  return async (): Promise<{ definition: never; css: undefined }> =>
    ({
      definition: {
        mount(ctx: Ctx) {
          record.mounts.push(ctx);
          return {
            destroy() {
              record.destroys += 1;
            },
          };
        },
      },
      css: undefined,
    }) as never;
}

const SIZE = { width: 1920, height: 1080 } as const;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("MC-003H4 Placement restart eligibility", () => {
  it("allows a placed active instance and restarts only it through the layer", async () => {
    const record = { mounts: [] as Ctx[], destroys: 0 };
    const { layer } = setup(recordingLoader(record));
    const target = widget();
    const neighbour = widget({ settings: { label: "Two" } });
    layer.apply({
      page: page("page-1", [target, neighbour]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    await flush();
    expect(record.mounts).toHaveLength(2);
    expect(layer.checkRestartInstance(target.id)).toBeNull();

    // Incoming restart attempts from elsewhere are just method calls on
    // this layer; a second, foreign UUID is never eligible.
    expect(layer.checkRestartInstance("00000000-0000-4000-8000-999999999999")).toBe(
      "instance-not-visible",
    );
    expect(layer.restartInstance("00000000-0000-4000-8000-999999999999")).toBe(false);
    expect(record.mounts).toHaveLength(2);

    expect(layer.restartInstance(target.id)).toBe(true);
    await flush();
    expect(record.mounts).toHaveLength(3);
    expect(record.destroys).toBe(1); // only the target's first generation
    expect(record.mounts[2]!.instanceId).toBe(target.id);
    expect(record.mounts[1]!.signal.aborted).toBe(false); // neighbour untouched
    layer.destroy();
  });

  it("refuses hidden, zero-inner-area and wrong-orientation instances", async () => {
    const record = { mounts: [] as Ctx[], destroys: 0 };
    const { layer } = setup(recordingLoader(record));
    const hidden = widget({ visible: false });
    const cramped = widget({ style: { ...STYLE, padding: 500 } });
    const portraitOnly = widget({ layouts: { portrait: layout({ width: 240, height: 440 }) } });
    layer.apply({
      page: page("page-1", [hidden, cramped, portraitOnly]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    await flush();
    for (const w of [hidden, cramped, portraitOnly]) {
      expect(layer.checkRestartInstance(w.id), w.id).toBe("instance-not-visible");
      expect(layer.restartInstance(w.id)).toBe(false);
    }
    expect(record.mounts).toHaveLength(0);
    layer.destroy();
  });

  it("follows the currently applied page only and dies with the layer", async () => {
    const record = { mounts: [] as Ctx[], destroys: 0 };
    const { layer } = setup(recordingLoader(record));
    const target = widget();
    layer.apply({
      page: page("page-1", [target]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    await flush();
    expect(layer.checkRestartInstance(target.id)).toBeNull();

    layer.apply({
      page: page("page-2", []),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    expect(layer.checkRestartInstance(target.id)).toBe("instance-not-visible");

    // The same UUID on a later page is a fresh placement, not a revival.
    layer.apply({
      page: page("page-1", [target]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    await flush();
    expect(layer.checkRestartInstance(target.id)).toBeNull();

    layer.destroy();
    expect(layer.checkRestartInstance(target.id)).toBe("instance-not-visible");
    expect(layer.restartInstance(target.id)).toBe(false);
  });

  it("reports loading as unsupported-state and error as restartable", async () => {
    const record = { mounts: [] as Ctx[], destroys: 0 };
    let mode: "gate" | "reject" = "gate";
    let release!: (v: { definition: never; css: undefined }) => void;
    const gate = new Promise<{ definition: never; css: undefined }>((res) => (release = res));
    const { layer } = setup(async () => {
      if (mode === "gate") return gate;
      throw new Error("load boom");
    });
    const target = widget();
    layer.apply({
      page: page("page-1", [target]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    expect(layer.checkRestartInstance(target.id)).toBe("unsupported-state");
    expect(layer.restartInstance(target.id)).toBe(false);

    release({
      definition: {
        mount(ctx: Ctx) {
          record.mounts.push(ctx);
          return {
            destroy() {
              record.destroys += 1;
            },
          };
        },
      } as never,
      css: undefined,
    });
    await flush();
    expect(layer.checkRestartInstance(target.id)).toBeNull();

    // Force an error via a failing loader on a fresh placement.
    mode = "reject";
    const failing = widget();
    layer.apply({
      page: page("page-1", [failing]),
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      rotation: 0,
      size: SIZE,
    });
    await flush();
    expect(layer.checkRestartInstance(failing.id)).toBeNull(); // error is restartable
    layer.destroy();
  });
});
