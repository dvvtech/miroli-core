import {
  builtinWidgetRegistry,
  parseDisplayState,
  resolveSettings,
  type MiroliConfiguration,
  type WidgetInstance,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import type { ConfigurationSnapshot, ReadySnapshot } from "../src/configuration/index.js";
import { projectDisplayState } from "../src/display/index.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const W2 = "c07ad522-7a8a-4043-829d-e40c4e6d2235";
const W3 = "c07ad522-7a8a-4043-829d-e40c4e6d2236";
const W4 = "c07ad522-7a8a-4043-829d-e40c4e6d2237";

function widget(overrides: Partial<WidgetInstance> = {}): WidgetInstance {
  return {
    id: W1,
    type: "miroli.clock",
    settingsVersion: 1,
    name: "SECRET_WIDGET_NAME",
    visible: true,
    layouts: {
      landscape: { x: 10, y: 20, width: 400, height: 150, zIndex: 2, locked: true, source: "user" },
      portrait: { x: 1, y: 2, width: 300, height: 100, zIndex: 0, locked: false, source: "user" },
    },
    style: {
      opacity: 0.5,
      backgroundColor: "#112233",
      borderRadius: 4,
      borderWidth: 1,
      borderColor: "#FFFFFF",
      padding: 3,
      rotation: 15,
    },
    settings: { showSeconds: true },
    ...overrides,
  };
}

function configuration(): MiroliConfiguration {
  return {
    schemaVersion: 2,
    revision: 8,
    device: {
      name: "SECRET_DEVICE",
      language: "ru-RU",
      timeZone: "Europe/Moscow",
      hourFormat: "24",
      dateFormat: "inherit",
    },
    display: { rotation: 90 },
    editor: {
      showGrid: true,
      snapToGrid: false,
      gridSize: 424242,
      snapToCenter: true,
      snapToWidgets: true,
      showGuides: true,
    },
    pageRotation: { enabled: false, intervalSeconds: 30 },
    activePageId: PAGE_A,
    pages: [
      {
        id: PAGE_A,
        name: "SECRET_PAGE_A",
        background: { color: "#000000" },

        autoRotation: { enabled: true, intervalSeconds: null },

        widgets: [
          widget(),
          widget({ id: W2, visible: false, name: "SECRET_HIDDEN" }),
          widget({
            id: W3,
            layouts: {
              portrait: {
                x: 5,
                y: 6,
                width: 7,
                height: 8,
                zIndex: 1,
                locked: true,
                source: "user",
              },
            },
          }),
        ],
      },
      {
        id: PAGE_B,
        name: "SECRET_PAGE_B",
        background: { color: "#AABBCCDD" },

        autoRotation: { enabled: true, intervalSeconds: null },

        widgets: [widget({ id: W4, name: "SECRET_OTHER_PAGE_WIDGET" })],
      },
    ],
  };
}

function readySnapshot(config: MiroliConfiguration): ReadySnapshot {
  return {
    status: "ready",
    configuration: config,
    version: { generationId: "SECRET_GENERATION", revision: config.revision },
    lastLoad: {
      source: "primary",
      migrated: false,
      schemaVersion: 2,
      warnings: [],
      writeObstacles: [],
    },
  };
}

function keys(value: object): string[] {
  return Object.keys(value).sort();
}

describe("projectDisplayState", () => {
  it("projects only D3 fields, in order, including hidden instances", () => {
    const config = configuration();
    const before = structuredClone(config);
    const { payload, currentPageId } = projectDisplayState(readySnapshot(config), PAGE_A);
    expect(currentPageId).toBe(PAGE_A);
    expect(payload.status).toBe("ready");
    if (payload.status !== "ready") throw new Error("expected ready");
    expect(keys(payload)).toEqual(
      ["status", "sequence", "streamId", "revision", "language", "timeZone", "rotation", "page"]
        .filter((k) => k !== "sequence" && k !== "streamId")
        .sort(),
    );
    expect(payload.revision).toBe(8);
    expect(payload.language).toBe("ru-RU");
    expect(payload.timeZone).toBe("Europe/Moscow");
    expect(payload.rotation).toBe(90);
    expect(keys(payload.page)).toEqual(["id", "background", "widgets"].sort());
    expect(keys(payload.page.background)).toEqual(["color"]);
    expect(payload.page.background.color).toBe("#000000");
    expect(payload.page.widgets.map((w) => w.id)).toEqual([W1, W2, W3]);
    expect(payload.page.widgets[1]?.visible).toBe(false);

    const [first, , third] = payload.page.widgets;
    if (!first || !third) throw new Error("widgets missing");
    expect(keys(first)).toEqual(
      ["id", "type", "settingsVersion", "visible", "layouts", "style", "settings"].sort(),
    );
    expect(keys(first.style)).toEqual(
      [
        "opacity",
        "backgroundColor",
        "borderRadius",
        "borderWidth",
        "borderColor",
        "padding",
        "rotation",
      ].sort(),
    );
    expect(first.style).toEqual(config.pages[0]?.widgets[0]?.style);
    expect(first.layouts.landscape).toEqual({ x: 10, y: 20, width: 400, height: 150, zIndex: 2 });
    expect(keys(first.layouts.landscape ?? {})).toEqual(
      ["x", "y", "width", "height", "zIndex"].sort(),
    );
    // A single present orientation is not invented for the other.
    expect(third.layouts.landscape).toBeUndefined();
    expect(third.layouts.portrait).toEqual({ x: 5, y: 6, width: 7, height: 8, zIndex: 1 });

    const serialized = JSON.stringify(payload);
    for (const marker of [
      "SECRET_DEVICE",
      "SECRET_PAGE_A",
      "SECRET_PAGE_B",
      "SECRET_WIDGET_NAME",
      "SECRET_HIDDEN",
      "SECRET_OTHER_PAGE_WIDGET",
      "SECRET_GENERATION",
      "424242",
      PAGE_B,
      W4,
      "locked",
      "editor",
      "activePageId",
    ]) {
      expect(serialized).not.toContain(marker);
    }
    expect(config).toEqual(before);
  });

  it("keeps an empty page and two widgets of the same type", () => {
    const config = configuration();
    const pageB = config.pages[1];
    if (!pageB) throw new Error("page B missing");
    pageB.widgets = [];
    config.activePageId = PAGE_B;
    const empty = projectDisplayState(readySnapshot(config), undefined);
    if (empty.payload.status !== "ready") throw new Error("expected ready");
    expect(empty.payload.page.widgets).toEqual([]);
    expect(empty.currentPageId).toBe(PAGE_B);
  });

  it("resolves the current page by UUID, falls back to the start page, retains it in recovery", () => {
    const config = configuration();
    // Reorder pages and change the start page: retained B still wins.
    config.pages.reverse();
    config.activePageId = PAGE_A;
    const kept = projectDisplayState(readySnapshot(config), PAGE_B);
    expect(kept.currentPageId).toBe(PAGE_B);
    if (kept.payload.status !== "ready") throw new Error("expected ready");
    expect(kept.payload.page.id).toBe(PAGE_B);

    config.pages = config.pages.filter((p) => p.id !== PAGE_B);
    const fallback = projectDisplayState(readySnapshot(config), PAGE_B);
    expect(fallback.currentPageId).toBe(PAGE_A);

    const recovery = projectDisplayState({ status: "recovery", code: "load-failed" }, PAGE_B);
    expect(recovery.payload).toEqual({ status: "recovery" });
    expect(recovery.currentPageId).toBe(PAGE_B);
    const uninitialized: ConfigurationSnapshot = { status: "uninitialized" };
    expect(projectDisplayState(uninitialized, PAGE_B).payload).toEqual({ status: "recovery" });
  });

  it("selects clock settings scalars without defaults or unknown keys", () => {
    const config = configuration();
    const settings: Record<string, unknown> = {
      showCity: false,
      cityName: "SECRET_CITY_BUT_DECLARED",
      showSeconds: 0,
      unknownSecret: "SECRET_UNKNOWN_SETTING",
    };
    Object.defineProperty(settings, "__proto__", {
      value: { polluted: "SECRET_PROTO" },
      enumerable: true,
    });
    const target = config.pages[0]?.widgets[0];
    if (!target) throw new Error("widget missing");
    target.settings = settings as WidgetInstance["settings"];
    const before = structuredClone(settings);

    const { payload } = projectDisplayState(readySnapshot(config), PAGE_A);
    if (payload.status !== "ready") throw new Error("expected ready");
    const projected = payload.page.widgets[0]?.settings;
    expect(projected).toEqual({
      showCity: false,
      cityName: "SECRET_CITY_BUT_DECLARED",
      showSeconds: 0,
    });
    // Declared-but-absent fields get no service-side default.
    expect(projected).not.toHaveProperty("appearance");
    expect(JSON.stringify(projected)).not.toContain("SECRET_UNKNOWN_SETTING");
    expect(JSON.stringify(projected)).not.toContain("SECRET_PROTO");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(target.settings).toEqual(before);
  });

  it("passes wrong-typed scalars through and nulls object/array values", () => {
    const config = configuration();
    const target = config.pages[0]?.widgets[0];
    if (!target) throw new Error("widget missing");
    target.settings = {
      showSeconds: "yes",
      showCity: { nested: "SECRET_NESTED" },
      cityName: ["SECRET_ARRAY"],
      blinkSeparator: null,
      timeFontSize: "",
    };
    const { payload } = projectDisplayState(readySnapshot(config), PAGE_A);
    if (payload.status !== "ready") throw new Error("expected ready");
    const projected = payload.page.widgets[0]?.settings;
    expect(projected).toEqual({
      showSeconds: "yes",
      showCity: null,
      cityName: null,
      blinkSeparator: null,
      timeFontSize: "",
    });
    expect(JSON.stringify(projected)).not.toContain("SECRET_NESTED");
    expect(JSON.stringify(projected)).not.toContain("SECRET_ARRAY");
    // Runtime rejects the substituted null for a scalar field.
    const record = builtinWidgetRegistry.get("miroli.clock");
    if (!record) throw new Error("clock record missing");
    expect(resolveSettings(record.settings, projected).success).toBe(false);
    expect(
      parseDisplayState({
        ...payload,
        streamId: "a9a0ff3b-e90b-4183-b9a0-3fc62719c803",
        sequence: 1,
      }).success,
    ).toBe(true);
  });

  it("isolates unknown types and future versions with empty settings", () => {
    const config = configuration();
    const widgets = config.pages[0]?.widgets;
    if (!widgets?.[0] || !widgets[1]) throw new Error("widgets missing");
    widgets[0].type = "miroli.unknown";
    widgets[0].settings = { token: "SECRET_UNKNOWN_TYPE" };
    widgets[1].settingsVersion = 99;
    widgets[1].settings = { showSeconds: true, token: "SECRET_FUTURE" };
    const { payload } = projectDisplayState(readySnapshot(config), PAGE_A);
    if (payload.status !== "ready") throw new Error("expected ready");
    const [unknown, future] = payload.page.widgets;
    expect(unknown).toMatchObject({ type: "miroli.unknown", settingsVersion: 1, settings: {} });
    expect(future).toMatchObject({ type: "miroli.clock", settingsVersion: 99, settings: {} });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("SECRET_UNKNOWN_TYPE");
    expect(serialized).not.toContain("SECRET_FUTURE");
  });
});
