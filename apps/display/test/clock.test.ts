import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  builtinWidgetRegistry,
  createDefaultSettings,
  type PageConfiguration,
  type WidgetInstance,
  type WidgetLayout,
  type WidgetStyle,
} from "@miroli/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import clockDefinition from "../../../widgets/clock/index";
import clockSettingsSchema, { type ClockSettings } from "../../../widgets/clock/settings";
import type {
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetSize,
} from "../src/runtime/contracts";
import { resetFontFaceCacheForTests } from "../src/fonts/fonts";
import { createWidgetRuntime } from "../src/runtime/runtime";
import { createWidgetPlacementLayer } from "../src/placement/widgetPlacement";

type Ctx = WidgetContext<ClockSettings>;

const DEFAULTS = createDefaultSettings(clockSettingsSchema);

function clockSettings(overrides: Partial<ClockSettings> = {}): ClockSettings {
  return { ...DEFAULTS, ...overrides };
}

interface DirectInstance {
  container: HTMLElement;
  controller: WidgetController<ClockSettings>;
  calls: { setTimeout: number; clearTimeout: number; errors: string[]; oks: number };
  context(overrides?: Partial<ClockSettings>, extra?: Partial<Ctx>): Ctx;
  root(): HTMLElement;
  text(selector: string): string;
  el(selector: string): HTMLElement;
}

function mountDirect(
  overrides: Partial<ClockSettings> = {},
  options: {
    locale?: string;
    timeZone?: string;
    size?: WidgetSize;
    container?: HTMLElement;
  } = {},
): DirectInstance {
  const container = options.container ?? document.createElement("div");
  document.body.append(container);
  const calls = { setTimeout: 0, clearTimeout: 0, errors: [] as string[], oks: 0 };
  const abort = new AbortController();
  const base: Partial<Ctx> = {
    instanceId: "direct-1",
    type: "miroli.clock",
    locale: options.locale ?? "ru-RU",
    timeZone: options.timeZone ?? "Europe/Moscow",
  };
  function context(over: Partial<ClockSettings> = {}, extra: Partial<Ctx> = {}): Ctx {
    return {
      instanceId: base.instanceId as string,
      type: "miroli.clock",
      container,
      settings: Object.freeze(clockSettings({ ...overrides, ...over })),
      locale: options.locale ?? "ru-RU",
      timeZone: options.timeZone ?? "Europe/Moscow",
      size: options.size ?? { width: 400, height: 150 },
      signal: abort.signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      timers: {
        setTimeout(handler, delay) {
          calls.setTimeout += 1;
          return setTimeout(handler, delay);
        },
        setInterval(handler, delay) {
          return setInterval(handler, delay);
        },
        clearTimeout(id) {
          calls.clearTimeout += 1;
          clearTimeout(id);
        },
      },
      health: {
        setOk() {
          calls.oks += 1;
        },
        setWarning() {},
        setError(code) {
          calls.errors.push(code);
        },
      },
      ...extra,
    } as Ctx;
  }
  const ctx = context();
  const mounted = clockDefinition.mount(ctx);
  if (mounted === undefined || mounted === null || typeof mounted !== "object") {
    throw new Error("clock mount returned no controller");
  }
  const instance: DirectInstance = {
    container,
    controller: mounted,
    calls,
    context,
    root: () => container.querySelector<HTMLElement>(".clock-root") as HTMLElement,
    text: (selector) => container.querySelector(selector)?.textContent ?? "",
    el: (selector) => container.querySelector<HTMLElement>(selector) as HTMLElement,
  };
  return instance;
}

const INSTANT = "2026-12-29T20:45:00Z";

/** Deterministic canvas measurer for the measured layout (MC-003F3). */
const measureCalls = { count: 0 };

class FakeCanvasContext {
  font = "";
  fontVariantNumeric = "";
  measureText(text: string) {
    measureCalls.count += 1;
    const size = Number.parseFloat(/([\d.]+)px/.exec(this.font)?.[1] ?? "16");
    let units = 0;
    for (const char of text) {
      if (char === "1") units += 0.3;
      else if (char >= "0" && char <= "9") units += 0.65;
      else if (char === ":") units += 0.32;
      else if (char === " ") units += 0.28;
      else if (char === ",") units += 0.3;
      else units += 0.52;
    }
    return {
      width: units * size,
      fontBoundingBoxAscent: size * 0.92,
      fontBoundingBoxDescent: size * 0.28,
      actualBoundingBoxAscent: size * 0.8,
      actualBoundingBoxDescent: size * 0.2,
    };
  }
}

beforeEach(() => {
  resetFontFaceCacheForTests();
  vi.useFakeTimers();
  measureCalls.count = 0;
  const fake = new FakeCanvasContext();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (() => fake) as unknown as typeof HTMLCanvasElement.prototype.getContext,
  );
  document.body.innerHTML = "";
});

afterEach(() => {
  Reflect.deleteProperty(document, "hidden");
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("clock widget rendering", () => {
  it("shows Moscow time, weekday and date at the default 400x150 size", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    expect(inst.text(".clock-hour")).toBe("23");
    expect(inst.text(".clock-minute")).toBe("45");
    expect(inst.text(".clock-weekday")).toBe("вторник");
    expect(inst.text(".clock-date")).toBe("29 декабря");
    expect(inst.root().dataset.appearance).toBe("classic");
    // Default settings hide seconds and city without reserving space.
    expect(inst.el(".clock-seconds").hidden).toBe(true);
    expect(inst.el(".clock-city").hidden).toBe(true);
    expect(inst.el(".clock-meta-sep").hidden).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders two zones side by side and destroying one leaves the other running", () => {
    vi.setSystemTime(new Date(INSTANT));
    const moscow = mountDirect();
    const tokyo = mountDirect(
      { useDeviceTimeZone: false, timeZone: "Asia/Tokyo", showCity: true, cityName: "Токио" },
      {},
    );
    void tokyo;
    expect(moscow.text(".clock-hour")).toBe("23");
    const tokyoSettings = clockSettings({
      useDeviceTimeZone: false,
      timeZone: "Asia/Tokyo",
      showCity: true,
      cityName: "Токио",
    });
    expect(tokyo.context(tokyoSettings).timeZone).toBeDefined();
    expect(tokyo.text(".clock-hour")).toBe("05");
    expect(tokyo.text(".clock-city")).toBe("Токио");
    expect(vi.getTimerCount()).toBe(2);

    moscow.controller.destroy?.();
    expect(moscow.container.querySelector(".clock-root")).toBeNull();
    expect(tokyo.text(".clock-hour")).toBe("05");
    expect(vi.getTimerCount()).toBe(1);
    vi.setSystemTime(new Date("2026-12-29T21:45:00Z"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(tokyo.text(".clock-hour")).toBe("06");
    tokyo.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows a neutral placeholder with a safe health code for a bad zone, then recovers on update", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({ useDeviceTimeZone: false, timeZone: "Nowhere/Special" });
    expect(inst.text(".clock-hour")).toBe("\u2014");
    expect(inst.text(".clock-minute")).toBe("");
    expect(inst.calls.errors).toEqual(["clock-invalid-time-zone"]);
    expect(inst.calls.errors[0]).not.toContain("Nowhere");
    expect(vi.getTimerCount()).toBe(1);

    inst.controller.update?.(inst.context({ useDeviceTimeZone: false, timeZone: "Europe/Moscow" }));
    expect(inst.text(".clock-hour")).toBe("23");
    expect(inst.calls.oks).toBe(1);
    inst.controller.destroy?.();
  });

  it("inserts the city label as text and hides blank labels", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({ showCity: true, cityName: "<b>Москва</b>" });
    const city = inst.el(".clock-city");
    expect(city.textContent).toBe("<b>Москва</b>");
    expect(city.querySelector("b")).toBeNull();
    inst.controller.update?.(inst.context({ showCity: true, cityName: "   " }));
    expect(inst.el(".clock-city").hidden).toBe(true);
    expect(inst.el(".clock-city").textContent).toBe("");
    inst.controller.destroy?.();
  });

  it("applies A/B/C appearance markers without changing the time format", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({ appearance: "classic" });
    for (const appearance of ["horizontal", "extended", "classic"] as const) {
      inst.controller.update?.(inst.context({ appearance }));
      expect(inst.root().dataset.appearance).toBe(appearance);
      expect(inst.text(".clock-hour")).toBe("23");
      expect(inst.text(".clock-minute")).toBe("45");
    }
    inst.controller.destroy?.();
  });

  it("accepts full font settings, resolves nearest weights and keeps readable fallbacks", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({
      timeFont: "digital",
      timeFontWeight: "100",
      dateFont: "montserrat",
      cityFont: "roboto-mono",
      showCity: true,
      cityName: "Дом",
      secondsFontSize: 100,
    });
    // Digital has no 100 face: nearest real weight is 300, never synthesized.
    expect(inst.el(".clock-hour").style.fontWeight).toBe("300");
    expect(inst.el(".clock-hour").style.fontFamily).toContain('"Miroli Digital 7Seg"');
    expect(inst.el(".clock-hour").style.fontFamily).toContain("monospace");
    expect(inst.el(".clock-second").style.fontFamily).toContain("Miroli Digital 7Seg");
    expect(inst.el(".clock-date").style.fontFamily).toContain('"Miroli Montserrat"');
    expect(inst.el(".clock-city").style.fontFamily).toContain('"Miroli Roboto Mono"');
    inst.controller.destroy?.();
  });
});

describe("clock scheduling (D7)", () => {
  it("schedules the next minute boundary: 12:45:37.250 waits 22750 ms", () => {
    vi.setSystemTime(new Date("2026-01-01T12:45:37.250Z"));
    const inst = mountDirect({}, { timeZone: "UTC" });
    expect(inst.text(".clock-minute")).toBe("45");
    vi.advanceTimersByTime(22749);
    expect(inst.text(".clock-minute")).toBe("45");
    vi.advanceTimersByTime(1);
    expect(inst.text(".clock-minute")).toBe("46");
    inst.controller.destroy?.();
  });

  it("schedules the next second boundary: 12:45:37.250 waits 750 ms with seconds", () => {
    vi.setSystemTime(new Date("2026-01-01T12:45:37.250Z"));
    const inst = mountDirect({ showSeconds: true }, { timeZone: "UTC" });
    expect(inst.text(".clock-second")).toBe("37");
    vi.advanceTimersByTime(749);
    expect(inst.text(".clock-second")).toBe("37");
    vi.advanceTimersByTime(1);
    expect(inst.text(".clock-second")).toBe("38");
    inst.controller.destroy?.();
  });

  it("waits a full period on an exact boundary", () => {
    vi.setSystemTime(new Date("2026-01-01T12:45:00.000Z"));
    const inst = mountDirect({}, { timeZone: "UTC" });
    vi.advanceTimersByTime(59999);
    expect(inst.text(".clock-minute")).toBe("45");
    vi.advanceTimersByTime(1);
    expect(inst.text(".clock-minute")).toBe("46");
    inst.controller.destroy?.();
  });

  it("runs 24 virtual hours in minute mode and crosses the date", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(inst.text(".clock-hour")).toBe("23");
    expect(inst.text(".clock-date")).toBe("30 декабря");
    expect(inst.text(".clock-weekday")).toBe("среда");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes immediately after forward and backward clock jumps on visibility return", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    expect(inst.text(".clock-hour")).toBe("23");
    vi.setSystemTime(new Date("2026-12-29T23:45:00Z"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(inst.text(".clock-hour")).toBe("02");
    expect(vi.getTimerCount()).toBe(1);
    vi.setSystemTime(new Date(INSTANT));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(inst.text(".clock-hour")).toBe("23");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("clears the pending timer while hidden and reschedules when visible again", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date("2026-12-29T22:45:00Z"));
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(inst.text(".clock-hour")).toBe("01");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("reschedules only when the seconds mode changes, never for color/size updates", () => {
    vi.setSystemTime(new Date("2026-01-01T12:45:37.250Z"));
    const inst = mountDirect({}, { timeZone: "UTC" });
    const setBefore = inst.calls.setTimeout;
    const clearBefore = inst.calls.clearTimeout;
    inst.controller.update?.(inst.context({ timeColor: "#FF0000" }));
    expect(inst.calls.setTimeout).toBe(setBefore);
    expect(inst.calls.clearTimeout).toBe(clearBefore);
    expect(vi.getTimerCount()).toBe(1);

    inst.controller.update?.(inst.context({ showSeconds: true }));
    expect(inst.calls.setTimeout).toBe(setBefore + 1);
    expect(inst.calls.clearTimeout).toBe(clearBefore + 1);
    expect(inst.el(".clock-seconds").hidden).toBe(false);
    vi.advanceTimersByTime(750);
    expect(inst.text(".clock-second")).toBe("38");
    inst.controller.destroy?.();
  });

  it("keeps the timer on resize and only recomputes sizes", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    const setBefore = inst.calls.setTimeout;
    const sizeBefore = inst.el(".clock-hour").style.fontSize;
    inst.controller.resize?.({ width: 800, height: 300 });
    expect(inst.calls.setTimeout).toBe(setBefore);
    expect(inst.el(".clock-hour").style.fontSize).not.toBe(sizeBefore);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("blinks separators through CSS only, with no extra timer", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({ showSeconds: true, blinkSeparator: true });
    expect(inst.root().dataset.blink).toBe("true");
    expect(inst.el(".clock-sep").className).toContain("clock-sep");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("preserves DOM nodes across 1000 updates without creating timers", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect();
    const hourEl = inst.el(".clock-hour");
    const rootEl = inst.root();
    const setBefore = inst.calls.setTimeout;
    for (let i = 0; i < 1000; i++) {
      inst.controller.update?.(inst.context({ timeColor: i % 2 === 0 ? "#FFFFFF" : "#EEEEEE" }));
    }
    expect(inst.el(".clock-hour")).toBe(hourEl);
    expect(inst.root()).toBe(rootEl);
    // Last update (i=999, odd) wins: the final colour is actually applied.
    expect(inst.el(".clock-hour").style.color).toBe("rgb(238, 238, 238)");
    expect(inst.calls.setTimeout).toBe(setBefore);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(inst.container.contains(hourEl)).toBe(false);
  });

  it("runs ten instances in ten zones and cleans every timer up", () => {
    vi.setSystemTime(new Date(INSTANT));
    const zones = [
      "Europe/Moscow",
      "Asia/Tokyo",
      "UTC",
      "Europe/London",
      "Europe/Berlin",
      "America/New_York",
      "America/Los_Angeles",
      "Asia/Shanghai",
      "Australia/Sydney",
      "Pacific/Auckland",
    ];
    const instances = zones.map((timeZone) => mountDirect({ useDeviceTimeZone: false, timeZone }));
    expect(vi.getTimerCount()).toBe(10);
    const expectedHour = (zone: string, date: Date) =>
      new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hour12: false }).format(
        date,
      );
    // Every instance shows its own zone at the shared instant.
    zones.forEach((zone, index) => {
      expect(instances[index]?.text(".clock-hour")).toBe(expectedHour(zone, new Date(INSTANT)));
    });
    expect(instances[0]?.text(".clock-hour")).toBe("23");
    expect(instances[1]?.text(".clock-hour")).toBe("05");
    // All ten keep ticking independently across a minute boundary.
    vi.advanceTimersByTime(61_000);
    expect(vi.getTimerCount()).toBe(10);
    const later = new Date(new Date(INSTANT).getTime() + 61_000);
    zones.forEach((zone, index) => {
      expect(instances[index]?.text(".clock-hour")).toBe(expectedHour(zone, later));
      expect(instances[index]?.text(".clock-minute")).toBe(
        new Intl.DateTimeFormat("en-GB", { timeZone: zone, minute: "2-digit" }).format(later),
      );
    });
    for (const instance of instances) instance.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("runtime clearTimeout (MC-003F1 contract addition)", () => {
  it("cancels only the owner's timer, is repeat/foreign safe and frees accounting", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const contexts: Ctx[] = [];
    const definition: WidgetDefinition<ClockSettings> = {
      mount(context) {
        contexts.push(context);
        return {};
      },
    };
    const loader = async () => ({ definition, css: undefined });
    const runtime = createWidgetRuntime({
      registry: builtinWidgetRegistry,
      getLoader: (type) => (type === "miroli.clock" ? loader : undefined),
    });
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const baseInput = {
      type: "miroli.clock",
      settingsVersion: 1,
      settings: {},
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      size: { width: 400, height: 150 },
    };
    runtime.upsert({ ...baseInput, instanceId: "a", host: hostA });
    runtime.upsert({ ...baseInput, instanceId: "b", host: hostB });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(contexts).toHaveLength(2);
    const [ctxA, ctxB] = contexts as unknown as [Ctx, Ctx];

    const fired: string[] = [];
    const idA = ctxA.timers.setTimeout(() => fired.push("a"), 100);
    const idB = ctxB.timers.setTimeout(() => fired.push("b"), 100);
    // Foreign identifier: B's timer must survive A's clearTimeout.
    ctxA.timers.clearTimeout(idB);
    ctxA.timers.clearTimeout(idA);
    // Repeated clear is a safe no-op and must not reach the platform again:
    // the accounting entry was already removed by the first clear.
    clearSpy.mockClear();
    ctxA.timers.clearTimeout(idA);
    expect(clearSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(fired).toEqual(["b"]);

    // Stale context after removal cannot cancel the new generation.
    runtime.remove("a");
    const stale = ctxA;
    runtime.upsert({ ...baseInput, instanceId: "a", host: hostA });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(contexts).toHaveLength(3);
    const fresh = contexts[2] as Ctx;
    const idFresh = fresh.timers.setTimeout(() => fired.push("fresh"), 50);
    stale.timers.clearTimeout(idFresh);
    vi.advanceTimersByTime(50);
    expect(fired).toContain("fresh");
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
    clearSpy.mockRestore();
  });
});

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
    width: 400,
    height: 150,
    zIndex: 0,
    locked: false,
    source: "user",
    ...overrides,
  };
}

function clockWidget(id: string, settings: Record<string, string | boolean>): WidgetInstance {
  return {
    id,
    type: "miroli.clock",
    settingsVersion: 1,
    name: "Часы",
    visible: true,
    layouts: {
      landscape: layout(),
      portrait: layout({ x: 30, y: 40 }),
    },
    style: { ...BASE_STYLE },
    settings,
  };
}

function pageOf(widgets: WidgetInstance[]): PageConfiguration {
  return {
    id: "page-1",
    name: "Main",
    background: { color: "#000000" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets,
  };
}

async function flushLoaders(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  // Give the real dynamic import a chance to settle across macrotasks too.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function shadowOf(container: HTMLElement, instanceId: string): ShadowRoot {
  const host = container.querySelector<HTMLElement>(
    `[data-instance-id="${instanceId}"] > div > div`,
  );
  const shadow = host?.shadowRoot;
  if (!shadow) throw new Error(`no shadow root for ${instanceId} yet`);
  return shadow;
}

async function waitShadow(container: HTMLElement, instanceId: string): Promise<ShadowRoot> {
  await vi.waitFor(() => shadowOf(container, instanceId), { timeout: 5000, interval: 20 });
  return shadowOf(container, instanceId);
}

describe("generated registry + Runtime + Placement integration", () => {
  it("shows two real clock instances, updates one and removes it without touching the neighbour", async () => {
    // The generated loader performs a real dynamic import; run this one
    // scenario on real timers and pin Date.now() instead of faking time.
    vi.useRealTimers();
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(INSTANT));
    const container = document.createElement("div");
    document.body.append(container);
    const layer = createWidgetPlacementLayer(container, { observeResize: false });

    const moscow = clockWidget("clock-moscow", {
      useDeviceTimeZone: false,
      timeZone: "Europe/Moscow",
      useDeviceLanguage: false,
      language: "ru-RU",
      showCity: true,
      cityName: "Москва",
    });
    const tokyo = clockWidget("clock-tokyo", {
      useDeviceTimeZone: false,
      timeZone: "Asia/Tokyo",
      useDeviceLanguage: false,
      language: "en-GB",
      showCity: true,
      cityName: "Tokyo",
    });
    layer.apply({
      page: pageOf([moscow, tokyo]),
      locale: "ru-RU",
      timeZone: "UTC",
      rotation: 0,
      size: { width: 1080, height: 1080 },
    });
    await flushLoaders();

    const moscowShadow = await waitShadow(container, "clock-moscow");
    const tokyoShadow = await waitShadow(container, "clock-tokyo");
    const moscowHour = () => moscowShadow.querySelector(".clock-hour")?.textContent;
    expect(moscowHour()).toBe("23");
    expect(moscowShadow.querySelector(".clock-weekday")?.textContent).toBe("вторник");
    expect(moscowShadow.querySelector(".clock-city")?.textContent).toBe("Москва");
    expect(tokyoShadow.querySelector(".clock-hour")?.textContent).toBe("05");
    expect(tokyoShadow.querySelector(".clock-weekday")?.textContent).toBe("Wednesday");
    // The widget stylesheet (loaded as text by the generated loader in the
    // browser build; Vitest serves CSS imports as empty) carries the blink.
    const css = readFileSync(resolve(process.cwd(), "../../widgets/clock/style.css"), "utf8");
    expect(css).toContain("clock-separator-blink");

    // Update Moscow: HTML-like city text stays text, appearance switches,
    // and the very same DOM nodes are preserved.
    const hourEl = moscowShadow.querySelector<HTMLElement>(".clock-hour");
    const updatedMoscow: WidgetInstance = {
      ...moscow,
      settings: {
        ...(moscow.settings as Record<string, string | boolean>),
        cityName: "<i>Дом</i>",
        appearance: "horizontal",
      },
    };
    layer.apply({
      page: pageOf([updatedMoscow, tokyo]),
      locale: "ru-RU",
      timeZone: "UTC",
      rotation: 0,
      size: { width: 1080, height: 1080 },
    });
    await flushLoaders();
    expect(moscowShadow.querySelector(".clock-hour")).toBe(hourEl);
    expect(moscowShadow.querySelector(".clock-city")?.textContent).toBe("<i>Дом</i>");
    expect(moscowShadow.querySelector(".clock-city")?.querySelector("i")).toBeNull();
    expect(moscowShadow.querySelector(".clock-root")?.getAttribute("data-appearance")).toBe(
      "horizontal",
    );
    expect(tokyoShadow.querySelector(".clock-hour")?.textContent).toBe("05");

    // Portrait orientation keeps the same instance alive.
    layer.apply({
      page: pageOf([updatedMoscow, tokyo]),
      locale: "ru-RU",
      timeZone: "UTC",
      rotation: 0,
      size: { width: 600, height: 1200 },
    });
    await flushLoaders();
    expect(moscowHour()).toBe("23");

    // Removing Tokyo must not disturb Moscow.
    layer.apply({
      page: pageOf([updatedMoscow]),
      locale: "ru-RU",
      timeZone: "UTC",
      rotation: 0,
      size: { width: 600, height: 1200 },
    });
    await flushLoaders();
    expect(container.querySelector('[data-instance-id="clock-tokyo"]')).toBeNull();
    expect(moscowHour()).toBe("23");

    layer.destroy();
    expect(container.querySelector('[data-instance-id="clock-moscow"]')).toBeNull();
  });
});

describe("clock regressions (MC-003F1-R1)", () => {
  it("reuses Intl formatters on ticks and color changes, then respects a new zone", () => {
    vi.setSystemTime(new Date(INSTANT));
    const build = vi.spyOn(Intl, "DateTimeFormat");
    const inst = mountDirect({ showSeconds: true });
    const first = build.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    vi.advanceTimersByTime(60000);
    inst.controller.update?.(inst.context({ timeColor: "#123456" }));
    expect(build.mock.calls).toHaveLength(first);
    inst.controller.update?.(inst.context({ useDeviceTimeZone: false, timeZone: "Asia/Tokyo" }));
    expect(inst.text(".clock-hour")).toBe("05");
    expect(inst.text(".clock-date")).toBe("30 декабря");
    expect(build.mock.calls.length).toBeGreaterThan(first);
    inst.controller.destroy?.();
  });

  it("uses the current date line on update and recalculates at local midnight", () => {
    vi.setSystemTime(new Date("2026-09-30T20:59:58Z"));
    const inst = mountDirect({ showDate: false, showWeekday: false });
    const options = {
      appearance: "horizontal",
      showWeekday: true,
      showDate: true,
      showYear: true,
    } as const;
    inst.controller.update?.(inst.context(options));
    const initial = inst.el(".clock-hour").style.fontSize;
    inst.controller.update?.(inst.context({ ...options, timeColor: "#FF0000" }));
    expect(inst.el(".clock-hour").style.fontSize).toBe(initial);
    vi.advanceTimersByTime(2000);
    expect(inst.text(".clock-date")).toBe("1 октября 2026");
    const after = inst.el(".clock-hour").style.fontSize;
    inst.controller.resize?.({ width: 400, height: 150 });
    expect(inst.el(".clock-hour").style.fontSize).toBe(after);
    inst.controller.destroy?.();
  });

  it("reserves both hour digits before 9:59 even when zero is suppressed", () => {
    vi.setSystemTime(new Date("2026-12-29T09:59:59Z"));
    const size = { width: 240, height: 200 };
    const inst = mountDirect(
      { showDate: false, showWeekday: false, showLeadingZero: false },
      { timeZone: "UTC", size },
    );
    inst.controller.resize?.(size);
    const before = inst.el(".clock-hour").style.fontSize;
    vi.advanceTimersByTime(1000);
    expect(inst.text(".clock-hour")).toBe("10");
    inst.controller.resize?.(size);
    expect(inst.el(".clock-hour").style.fontSize).toBe(before);
    inst.controller.destroy?.();
  });

  it("keeps all date punctuation hidden while the active zone is invalid", () => {
    const inst = mountDirect({ useDeviceTimeZone: false, timeZone: "Invalid/Zone" });
    expect(inst.el(".clock-meta").hidden).toBe(true);
    inst.controller.update?.(inst.context({ timeZone: "UTC" }));
    expect(inst.el(".clock-meta").hidden).toBe(false);
    expect(inst.calls.oks).toBe(1);
    inst.controller.destroy?.();
  });

  it("keeps a hidden clock paused through updates, mode changes and mounting", () => {
    const inst = mountDirect();
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event("visibilitychange"));
    inst.controller.update?.(inst.context({ showSeconds: true }));
    const other = mountDirect();
    expect(vi.getTimerCount()).toBe(0);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(2);
    inst.controller.destroy?.();
    other.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the previous period on 1000 mode changes, keeping one pending timer", () => {
    const inst = mountDirect();
    for (let i = 0; i < 1000; i++) {
      inst.controller.update?.(inst.context({ showSeconds: i % 2 === 0 }));
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(inst.calls.clearTimeout).toBe(1000);
    inst.controller.destroy?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("catches up if rendering crosses the next minute before a timer is armed", () => {
    const boundary = Date.parse("2026-01-01T12:46:00.000Z");
    vi.setSystemTime(new Date(boundary));
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(boundary - 1)
      .mockReturnValue(boundary + 1);
    const inst = mountDirect({}, { timeZone: "UTC" });
    expect(inst.text(".clock-minute")).toBe("45");
    vi.advanceTimersByTime(1);
    expect(inst.text(".clock-minute")).toBe("46");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });
});

interface ControlledFace {
  family: string;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

const controlledFaces: ControlledFace[] = [];

class ControlledFontFace {
  readonly family: string;
  loaded = false;
  private readonly promise: Promise<ControlledFontFace>;
  private readonly resolvePromise: () => void;
  private readonly rejectPromise: (reason?: unknown) => void;

  constructor(family: string) {
    this.family = family;
    let resolvePromise!: () => void;
    let rejectPromise!: (reason?: unknown) => void;
    this.promise = new Promise<ControlledFontFace>((resolve, reject) => {
      resolvePromise = () => resolve(this);
      rejectPromise = reject;
    });
    this.resolvePromise = resolvePromise;
    this.rejectPromise = rejectPromise;
    controlledFaces.push({
      family,
      resolve: () => {
        if (this.loaded) this.resolvePromise();
      },
      reject: (reason?: unknown) => {
        if (this.loaded) this.rejectPromise(reason ?? new Error("font failed"));
      },
    });
  }

  load(): Promise<ControlledFontFace> {
    this.loaded = true;
    return this.promise;
  }
}

function installControlledFonts(): ControlledFace[] {
  controlledFaces.length = 0;
  resetFontFaceCacheForTests();
  vi.stubGlobal("FontFace", ControlledFontFace);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { add: vi.fn(() => undefined) },
  });
  return controlledFaces;
}

function settleFaces(familyFragment: string, mode: "resolve" | "reject"): void {
  for (const face of controlledFaces) {
    if (face.family.includes(familyFragment)) face[mode]();
  }
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("clock local fonts (MC-003F2)", () => {
  afterEach(() => {
    Reflect.deleteProperty(document, "fonts");
  });

  it("lets the newest font switch (C) win over a late completion (B)", async () => {
    vi.setSystemTime(new Date(INSTANT));
    installControlledFonts();
    const inst = mountDirect();
    // A (Inter) is pending; switch to B (Roboto), then to C (Montserrat).
    inst.controller.update?.(inst.context({ timeFont: "roboto", dateFont: "roboto" }));
    inst.controller.update?.(inst.context({ timeFont: "montserrat", dateFont: "montserrat" }));
    expect(inst.el(".clock-hour").style.fontFamily).toContain("Miroli Montserrat");
    // B finishes late: it must not overwrite C or touch the timer.
    settleFaces("Miroli Roboto", "resolve");
    await flushPromises();
    expect(inst.el(".clock-hour").style.fontFamily).toContain("Miroli Montserrat");
    expect(vi.getTimerCount()).toBe(1);
    settleFaces("Miroli Montserrat", "resolve");
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    expect(inst.el(".clock-hour").style.fontFamily).toContain("Miroli Montserrat");
    expect(inst.text(".clock-hour")).toBe("23");
    inst.controller.destroy?.();
  });

  it("does not re-request fonts on ticks or color-only updates", async () => {
    vi.setSystemTime(new Date(INSTANT));
    const faces = installControlledFonts();
    const inst = mountDirect({ showSeconds: true });
    const afterMount = faces.length;
    expect(afterMount).toBeGreaterThan(0);
    vi.advanceTimersByTime(5000);
    inst.controller.update?.(inst.context({ timeColor: "#123456", showSeconds: true }));
    expect(faces).toHaveLength(afterMount);
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    expect(faces).toHaveLength(afterMount);
    // A real family change does request the new family exactly once.
    // (A weight change inside one variable family reuses its registration.)
    inst.controller.update?.(
      inst.context({ timeColor: "#123456", showSeconds: true, dateFont: "roboto" }),
    );
    expect(faces.length).toBeGreaterThan(afterMount);
    inst.controller.destroy?.();
  });

  it("loads new city and date subsets even when family and weight stay the same", async () => {
    vi.setSystemTime(new Date(INSTANT));
    const faces = installControlledFonts();
    const inst = mountDirect({ showCity: true, cityName: "London" }, { locale: "en-GB" });
    const count = faces.length;
    inst.controller.update?.(inst.context({ cityName: "Москва" }));
    expect(faces).toHaveLength(count + 1);
    inst.controller.update?.(inst.context({ cityName: "Łódź" }, { locale: "ru-RU" }));
    expect(faces).toHaveLength(count + 2);
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    expect(inst.text(".clock-city")).toBe("Łódź");
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("keeps working with the fallback stack when a font file fails", async () => {
    vi.setSystemTime(new Date(INSTANT));
    installControlledFonts();
    const inst = mountDirect({ useDeviceTimeZone: false, timeZone: "Nowhere/Special" });
    settleFaces("Miroli Inter", "reject");
    await flushPromises();
    expect(inst.text(".clock-hour")).toBe("\u2014");
    // Font failure must not reset or duplicate the time-zone health error.
    expect(inst.calls.errors).toEqual(["clock-invalid-time-zone"]);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("ignores a late font completion after destroy and keeps neighbours intact", async () => {
    vi.setSystemTime(new Date(INSTANT));
    installControlledFonts();
    const first = mountDirect();
    const second = mountDirect({ timeFont: "montserrat", dateFont: "montserrat" });
    first.controller.destroy?.();
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    expect(first.container.querySelector(".clock-root")).toBeNull();
    expect(second.text(".clock-hour")).toBe("23");
    expect(second.el(".clock-hour").style.fontFamily).toContain("Miroli Montserrat");
    expect(vi.getTimerCount()).toBe(1);
    second.controller.destroy?.();
  });

  it("changes only one instance's font through Runtime and survives UUID reuse", async () => {
    vi.setSystemTime(new Date(INSTANT));
    installControlledFonts();
    const runtime = createWidgetRuntime({
      registry: builtinWidgetRegistry,
      getLoader: (type) =>
        type === "miroli.clock"
          ? async () => ({ definition: clockDefinition, css: undefined })
          : undefined,
    });
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const base = {
      instanceId: "reuse-me",
      type: "miroli.clock",
      settingsVersion: 1,
      locale: "ru-RU",
      timeZone: "Europe/Moscow",
      size: { width: 400, height: 150 },
    };
    runtime.upsert({ ...base, settings: {}, host: hostA });
    await flushPromises();
    runtime.upsert({
      ...base,
      settings: { timeFont: "roboto", dateFont: "roboto" },
      host: hostA,
    });
    await flushPromises();
    // Remove and reuse the same UUID with a different font/host.
    runtime.remove("reuse-me");
    runtime.upsert({
      ...base,
      settings: { timeFont: "montserrat", dateFont: "montserrat" },
      host: hostB,
    });
    await flushPromises();
    await flushPromises();
    const hourOf = (host: HTMLElement) =>
      (host.firstElementChild?.shadowRoot?.querySelector(".clock-hour") as HTMLElement | null)
        ?.style.fontFamily;
    expect(hourOf(hostB)).toContain("Miroli Montserrat");
    // The removed generation's late Roboto completion changes nothing.
    settleFaces("Miroli Roboto", "resolve");
    settleFaces("Miroli Montserrat", "resolve");
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    expect(hourOf(hostB)).toContain("Miroli Montserrat");
    expect(runtime.getState("reuse-me")).toMatchObject({ state: "active" });
    expect(vi.getTimerCount()).toBe(1);
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("clock measured fitting (MC-003F3)", () => {
  it("never measures on ordinary ticks, repaints, same-value updates or same-size resize", () => {
    vi.setSystemTime(new Date("2026-12-29T20:45:37Z"));
    const inst = mountDirect({ showSeconds: true }, { size: { width: 400, height: 150 } });
    measureCalls.count = 0;
    vi.advanceTimersByTime(10000);
    inst.controller.update?.(inst.context({ timeColor: "#123456", showSeconds: true }));
    inst.controller.update?.(inst.context({ timeColor: "#123456", showSeconds: true }));
    inst.controller.resize?.({ width: 400, height: 150 });
    expect(measureCalls.count).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("recalculates after the displayed date changes at local midnight", () => {
    vi.setSystemTime(new Date("2026-09-30T20:59:30Z"));
    const inst = mountDirect();
    expect(inst.text(".clock-date")).toBe("30 сентября");
    measureCalls.count = 0;
    vi.advanceTimersByTime(30000);
    expect(inst.text(".clock-date")).toBe("1 октября");
    expect(measureCalls.count).toBeGreaterThan(0);
    inst.controller.destroy?.();
  });

  it("recalculates on a font change and invalidates metrics when the font arrives", async () => {
    vi.setSystemTime(new Date(INSTANT));
    installControlledFonts();
    const inst = mountDirect({ showSeconds: true });
    settleFaces("Miroli Inter", "resolve");
    await flushPromises();
    measureCalls.count = 0;
    inst.controller.update?.(inst.context({ showSeconds: true, timeFont: "roboto" }));
    expect(measureCalls.count).toBeGreaterThan(0);
    measureCalls.count = 0;
    settleFaces("Miroli Roboto", "resolve");
    for (let i = 0; i < 30 && measureCalls.count === 0; i++) await Promise.resolve();
    // The completion cleared fallback metrics and re-measured for real.
    expect(measureCalls.count).toBeGreaterThan(0);
    inst.controller.destroy?.();
  });

  it("keeps the 9:59 -> 10:00 reserve and size stable without a leading zero", () => {
    vi.setSystemTime(new Date("2026-09-30T06:59:59Z"));
    const inst = mountDirect(
      { showLeadingZero: false, showSeconds: true, showCity: true, cityName: "Санкт-Петербург" },
      { timeZone: "Europe/Moscow", size: { width: 400, height: 150 } },
    );
    expect(inst.text(".clock-hour")).toBe("9");
    const reserve = inst.el(".clock-hour").style.minWidth;
    const fontSize = inst.el(".clock-hour").style.fontSize;
    expect(Number.parseFloat(reserve)).toBeGreaterThan(0);
    measureCalls.count = 0;
    vi.advanceTimersByTime(1000);
    expect(inst.text(".clock-hour")).toBe("10");
    expect(measureCalls.count).toBe(0);
    expect(inst.el(".clock-hour").style.minWidth).toBe(reserve);
    expect(inst.el(".clock-hour").style.fontSize).toBe(fontSize);
    // Separators and the seconds block follow the fixed reserves.
    expect(inst.el(".clock-minute").style.minWidth).toBe(reserve);
    inst.controller.destroy?.();
  });

  it("survives a zero-size period, a resize series and keeps one DOM tree", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({}, { size: { width: 400, height: 150 } });
    const nodeCount = inst.container.querySelectorAll("*").length;
    const initial = inst.el(".clock-hour").style.fontSize;
    inst.controller.resize?.({ width: 0, height: 0 });
    // Degenerate sizes keep the last good geometry, nothing is measured.
    expect(inst.el(".clock-hour").style.fontSize).toBe(initial);
    inst.controller.resize?.({ width: 150.5, height: 60.25 });
    const small = inst.el(".clock-hour").style.fontSize;
    expect(small).not.toBe(initial);
    inst.controller.resize?.({ width: 800, height: 300 });
    expect(inst.el(".clock-hour").style.fontSize).not.toBe(small);
    inst.controller.resize?.({ width: 400, height: 150 });
    expect(inst.el(".clock-hour").style.fontSize).toBe(initial);
    expect(inst.container.querySelectorAll("*").length).toBe(nodeCount);
    expect(vi.getTimerCount()).toBe(1);
    inst.controller.destroy?.();
  });

  it("mounts with no usable area and fits when a size arrives", () => {
    vi.setSystemTime(new Date(INSTANT));
    const inst = mountDirect({}, { size: { width: 0, height: 0 } });
    expect(inst.text(".clock-hour")).toBe("23");
    inst.controller.resize?.({ width: 400, height: 150 });
    expect(Number.parseFloat(inst.el(".clock-hour").style.fontSize)).toBeGreaterThan(0);
    inst.controller.destroy?.();
  });

  it("fits a very long unbroken city label without truncating the setting", () => {
    vi.setSystemTime(new Date(INSTANT));
    const city = "Санкт-Петербург-" + "x".repeat(300);
    const inst = mountDirect({ showCity: true, cityName: city });
    expect(inst.el(".clock-city").textContent).toBe(city);
    const timePx = Number.parseFloat(inst.el(".clock-hour").style.fontSize);
    expect(Number.isFinite(timePx)).toBe(true);
    expect(timePx).toBeGreaterThan(0);
    // The unbroken label dominates: the fitted time size collapses
    // far below the ~90px of an unlabelled 400x150 clock.
    expect(timePx).toBeLessThan(20);
    inst.controller.destroy?.();
  });
});

describe("clock composition bounds (MC-003F3-R1)", () => {
  it("reserves the trailing space of the visible date separator during measurement", () => {
    const spaces: string[] = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("aria-hidden") === "true" && this.textContent === ", ")
        spaces.push(this.style.whiteSpace);
      return new DOMRect();
    });
    const inst = mountDirect({ appearance: "classic", showDate: true, showWeekday: true });
    expect(spaces).toContain("pre");
    inst.controller.destroy?.();
  });
  it("keeps the extended seconds offset within the time line at every supported size", () => {
    const inst = mountDirect({ appearance: "extended", showSeconds: true });
    for (const secondsFontSize of [40, 90, 100]) {
      inst.controller.update?.(inst.context({ secondsFontSize }));
      const main = inst.el(".clock-hour").style;
      const seconds = inst.el(".clock-seconds").style;
      const top = parseFloat(seconds.paddingTop);
      const spare =
        (parseFloat(main.fontSize) - parseFloat(seconds.fontSize)) * Number(main.lineHeight);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(top).toBeLessThanOrEqual(spare + 0.001);
      if (secondsFontSize === 40) expect(top).toBeGreaterThan(0);
    }
    inst.controller.destroy?.();
  });
});
