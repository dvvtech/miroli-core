import {
  builtinWidgetRegistry,
  resolveSettings,
  type MiroliConfiguration,
  type WidgetInstance,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDefaultConfiguration,
  MAX_SETTINGS_DEPTH,
  parseConfiguration,
  type ConfigurationValidationIssue,
} from "../src/configuration/index.js";

const PAGE_ID = "b294288c-e4fc-4473-96aa-38086abd2244";
const WIDGET_ID = "550e8400-e29b-41d4-a716-446655440000";
const SECOND_WIDGET_ID = "550e8400-e29b-41d4-a716-446655440001";
const SECOND_PAGE_ID = "b294288c-e4fc-4473-96aa-38086abd2245";

const canonical: MiroliConfiguration = {
  schemaVersion: 2,
  revision: 1,
  device: {
    name: "Miroli",
    language: "ru",
    timeZone: "Europe/Moscow",
    hourFormat: "24",
    dateFormat: "inherit",
  },
  display: { rotation: 90 },
  editor: {
    showGrid: true,
    snapToGrid: true,
    gridSize: 30,
    snapToCenter: true,
    snapToWidgets: true,
    showGuides: true,
  },
  pageRotation: { enabled: false, intervalSeconds: 30 },
  activePageId: PAGE_ID,
  pages: [
    {
      id: PAGE_ID,
      name: "Главная",
      background: { color: "#000000" },

      autoRotation: { enabled: true, intervalSeconds: null },

      widgets: [
        {
          id: WIDGET_ID,
          type: "clock",
          settingsVersion: 1,
          name: "Московское время",
          visible: true,
          layouts: {
            portrait: {
              x: 60,
              y: 90,
              width: 480,
              height: 180,
              zIndex: 0,
              locked: false,
              source: "user",
            },
          },
          style: {
            opacity: 1,
            backgroundColor: "transparent",
            borderRadius: 0,
            borderWidth: 0,
            borderColor: "#FFFFFF",
            padding: 0,
            rotation: 0,
          },
          settings: { showSeconds: true, timeFormat: 24, color: "#FFFFFF" },
        },
      ],
    },
  ],
};

function firstWidget(doc: MiroliConfiguration): WidgetInstance {
  const page = doc.pages[0];
  const widget = page?.widgets[0];
  if (!widget) throw new Error("fixture widget missing");
  return widget;
}

function mutated(mutate: (doc: MiroliConfiguration) => void): unknown {
  const doc = structuredClone(canonical);
  mutate(doc);
  return doc;
}

function valueOf(input: unknown): MiroliConfiguration {
  const result = parseConfiguration(input);
  if (!result.success) throw new Error(`expected success, got ${JSON.stringify(result.issues)}`);
  return result.value;
}

function issuesOf(input: unknown): ConfigurationValidationIssue[] {
  const result = parseConfiguration(input);
  if (result.success) throw new Error("expected validation failure");
  return result.issues;
}

function expectIssueAt(issues: ConfigurationValidationIssue[], path: string): void {
  expect(issues.some((issue) => issue.path === path)).toBe(true);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

describe("createDefaultConfiguration", () => {
  it("creates two independent configurations with different ids", () => {
    let counter = 0;
    const uuid = (): string => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
    const a = createDefaultConfiguration({ timeZone: "UTC", uuid });
    const b = createDefaultConfiguration({ timeZone: "UTC", uuid });

    expect(a.pages[0]?.id).not.toBe(b.pages[0]?.id);
    expect(a.activePageId).toBe(a.pages[0]?.id);
    expect(b.activePageId).toBe(b.pages[0]?.id);
    expect(a).toMatchObject({
      schemaVersion: 2,
      revision: 1,
      device: {
        name: "Miroli",
        language: "ru",
        timeZone: "UTC",
        hourFormat: "24",
        dateFormat: "inherit",
      },
      display: { rotation: 0 },
      editor: {
        showGrid: true,
        snapToGrid: true,
        gridSize: 30,
        snapToCenter: true,
        snapToWidgets: true,
        showGuides: true,
      },
      pageRotation: { enabled: false, intervalSeconds: 30 },
      pages: [{ name: "Главная", background: { color: "#000000" } }],
    });
    // The generator is consumed page first, then the initial clock widget.
    expect(a.pages[0]?.widgets[0]?.id).toBe("00000000-0000-4000-8000-000000000002");
    expect(b.pages[0]?.id).toBe("00000000-0000-4000-8000-000000000003");
    expect(b.pages[0]?.widgets[0]?.id).toBe("00000000-0000-4000-8000-000000000004");

    a.pages[0]!.name = "Изменено";
    a.pages[0]!.widgets[0]!.name = "Изменено";
    a.device.name = "Другое";
    expect(b.pages[0]?.name).toBe("Главная");
    expect(b.pages[0]?.widgets[0]?.name).toBe("Часы");
    expect(b.device.name).toBe("Miroli");
  });

  it("creates one active page with a single centred, device-bound clock widget (MC-003J2A)", () => {
    let counter = 0;
    const uuid = (): string => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
    const created = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid });

    expect(created.pages).toHaveLength(1);
    expect(created.activePageId).toBe(created.pages[0]?.id);
    const page = created.pages[0]!;
    expect(page).toMatchObject({ name: "Главная", background: { color: "#000000" } });
    expect(page.widgets).toHaveLength(1);

    const record = builtinWidgetRegistry.get("miroli.clock");
    expect(record).toBeDefined();
    const widget = page.widgets[0]!;
    expect(widget).toMatchObject({
      type: "miroli.clock",
      settingsVersion: record!.manifest.settingsVersion,
      name: "Часы",
      visible: true,
    });
    expect(widget.id).not.toBe(page.id);
    expect(widget.layouts).toEqual({
      landscape: {
        x: 600,
        y: 405,
        width: 720,
        height: 270,
        zIndex: 0,
        locked: false,
        source: "user",
      },
      portrait: {
        x: 180,
        y: 825,
        width: 720,
        height: 270,
        zIndex: 0,
        locked: false,
        source: "user",
      },
    });
    // Centred on the 1920×1080 landscape and 1080×1920 portrait canvases, fully inside them.
    const land = widget.layouts.landscape!;
    expect(land.x + land.width / 2).toBe(960);
    expect(land.y + land.height / 2).toBe(540);
    expect(land.x + land.width).toBeLessThanOrEqual(1920);
    expect(land.y + land.height).toBeLessThanOrEqual(1080);
    const port = widget.layouts.portrait!;
    expect(port.x + port.width / 2).toBe(540);
    expect(port.y + port.height / 2).toBe(960);
    expect(port.x + port.width).toBeLessThanOrEqual(1080);
    expect(port.y + port.height).toBeLessThanOrEqual(1920);
    expect(widget.style).toEqual({
      opacity: 1,
      backgroundColor: "transparent",
      borderRadius: 0,
      borderWidth: 0,
      borderColor: "#FFFFFF",
      padding: 0,
      rotation: 0,
    });

    // Exactly the pinned settings: no city or explicit time zone binding.
    expect(widget.settings).toEqual({
      appearance: "classic",
      timeFont: "inter",
      timeFontWeight: "300",
      hourFormat: "24",
      useDeviceLanguage: true,
      useDeviceTimeZone: true,
      showCity: false,
      showDate: true,
      showWeekday: true,
      showSeconds: false,
      blinkSeparator: true,
    });
    const resolved = resolveSettings(record!.settings, widget.settings);
    expect(resolved.success).toBe(true);
    if (!resolved.success) throw new Error("clock settings must resolve against the schema");
    const effective = resolved.value as unknown as Record<string, unknown>;
    expect(effective.useDeviceLanguage).toBe(true);
    expect(effective.useDeviceTimeZone).toBe(true);
    expect(effective.showCity).toBe(false);
    expect(effective.showDate).toBe(true);
    expect(effective.showWeekday).toBe(true);
    // Every remaining schema field is filled with its valid standard default.
    for (const key of Object.keys(record!.settings)) {
      expect(Object.hasOwn(effective, key), key).toBe(true);
    }

    expect(valueOf(created)).toEqual(created);
  });

  it("default (system timezone, random UUID) passes the same validator", () => {
    const created = createDefaultConfiguration();
    expect(valueOf(created)).toEqual(created);
    expect(created.device.timeZone.length).toBeGreaterThan(0);
    expect(created.pages[0]?.widgets[0]?.id).not.toBe(created.pages[0]?.id);
  });

  it("rejects invalid injected timezone/uuid instead of silently falling back", () => {
    expect(() => createDefaultConfiguration({ timeZone: "Mars/Olympus" })).toThrow(
      /device\.timeZone/,
    );
    expect(() => createDefaultConfiguration({ uuid: () => "not-a-uuid" })).toThrow(
      /pages\[0\]\.id/,
    );
  });
});

describe("canonical example", () => {
  it("is valid and survives a JSON round-trip unchanged", () => {
    expect(valueOf(canonical)).toEqual(canonical);
    const roundTripped: unknown = JSON.parse(JSON.stringify(canonical));
    expect(valueOf(roundTripped)).toEqual(canonical);
  });

  it("does not mutate or alias the input", () => {
    const input = structuredClone(canonical);
    const snapshot = JSON.stringify(input);
    const value = valueOf(input);
    firstWidget(value).settings.nested = { list: [1, 2, 3] };
    firstWidget(value).layouts.portrait!.x = 999;
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("re-parsing a frozen object succeeds without mutation or revision bump", () => {
    const frozen = deepFreeze(structuredClone(canonical));
    const first = valueOf(frozen);
    const second = valueOf(frozen);
    expect(second).toEqual(first);
    expect(first.revision).toBe(canonical.revision);
  });
});

describe("schema version gate", () => {
  it("future version yields a single unsupported-version issue before structure checks", () => {
    const issues = issuesOf({ schemaVersion: 99, garbage: true, pages: "nope" });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: "unsupported_schema_version", path: "schemaVersion" });
  });

  it.each([0, 1.5, "1", true])("schemaVersion %j is a format error", (schemaVersion) => {
    const issues = issuesOf(mutated((doc) => Object.assign(doc, { schemaVersion })));
    expect(issues[0]).toMatchObject({ code: "invalid_value", path: "schemaVersion" });
  });

  it("missing schemaVersion is a missing_field at schemaVersion", () => {
    const doc: Record<string, unknown> = {
      ...(structuredClone(canonical) as unknown as Record<string, unknown>),
    };
    delete doc.schemaVersion;
    expect(issuesOf(doc)[0]).toMatchObject({ code: "missing_field", path: "schemaVersion" });
  });

  it("non-object input is rejected at the root", () => {
    expect(issuesOf(null)[0]).toMatchObject({ code: "invalid_type", path: "$" });
    expect(issuesOf([1, 2])[0]).toMatchObject({ code: "invalid_type", path: "$" });
  });
});

describe("pages and references", () => {
  it("rejects an empty pages array at pages", () => {
    const issues = issuesOf(
      mutated((doc) => {
        doc.pages = [];
      }),
    );
    expectIssueAt(issues, "pages");
  });

  it("rejects duplicate page ids at the second occurrence", () => {
    const issues = issuesOf(
      mutated((doc) => {
        doc.pages.push({ ...structuredClone(doc.pages[0]!), widgets: [] });
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "duplicate_id", path: "pages[1].id" }),
    );
  });

  it("rejects an activePageId that does not reference a page", () => {
    const issues = issuesOf(
      mutated((doc) => {
        doc.activePageId = SECOND_PAGE_ID;
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "unknown_reference", path: "activePageId" }),
    );
  });

  it("rejects the same widget UUID on different pages, allows same type with different ids", () => {
    const duplicate = issuesOf(
      mutated((doc) => {
        doc.pages.push({
          id: SECOND_PAGE_ID,
          name: "Вторая",
          background: { color: "#000000" },

          autoRotation: { enabled: true, intervalSeconds: null },

          widgets: [structuredClone(firstWidget(doc))],
        });
      }),
    );
    expect(duplicate).toContainEqual(
      expect.objectContaining({ code: "duplicate_id", path: "pages[1].widgets[0].id" }),
    );

    const ok = valueOf(
      mutated((doc) => {
        const second = structuredClone(firstWidget(doc));
        second.id = SECOND_WIDGET_ID;
        doc.pages.push({
          id: SECOND_PAGE_ID,
          name: "Вторая",
          background: { color: "#000000" },

          autoRotation: { enabled: true, intervalSeconds: null },

          widgets: [second],
        });
      }),
    );
    expect(ok.pages).toHaveLength(2);
  });
});

describe("layouts", () => {
  it("accepts portrait-only, landscape-only and both; rejects empty layouts", () => {
    const landscape: WidgetInstance["layouts"]["landscape"] = {
      x: 1.5,
      y: 2.5,
      width: 100,
      height: 50,
      zIndex: 3,
      locked: true,
      source: "user",
    };
    expect(
      valueOf(
        mutated((doc) => {
          firstWidget(doc).layouts = { landscape };
        }),
      ).pages[0]?.widgets[0]?.layouts,
    ).toEqual({ landscape });

    expect(
      valueOf(
        mutated((doc) => {
          firstWidget(doc).layouts = { portrait: { ...landscape }, landscape };
        }),
      ).pages[0]?.widgets[0]?.layouts,
    ).toHaveProperty("portrait");

    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).layouts = {};
        }),
      ),
      "pages[0].widgets[0].layouts",
    );
  });

  it("accepts fractional off-grid coordinates and overlapping widgets, preserving values", () => {
    const value = valueOf(
      mutated((doc) => {
        const widget = firstWidget(doc);
        widget.layouts.portrait = {
          x: 61.5,
          y: 90.25,
          width: 480.75,
          height: 180,
          zIndex: 0,
          locked: false,
          source: "user",
        };
        const overlapping = structuredClone(widget);
        overlapping.id = SECOND_WIDGET_ID;
        doc.pages[0]!.widgets.push(overlapping);
      }),
    );
    expect(value.pages[0]?.widgets[0]?.layouts.portrait?.x).toBe(61.5);
    expect(value.pages[0]?.widgets[1]?.layouts.portrait?.width).toBe(480.75);
  });

  it.each([
    [
      "zero width",
      (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.width = 0),
      "width",
    ],
    ["negative x", (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.x = -1), "x"],
    [
      "NaN height",
      (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.height = Number.NaN),
      "height",
    ],
    [
      "infinite y",
      (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.y = Number.POSITIVE_INFINITY),
      "y",
    ],
    [
      "fractional zIndex",
      (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.zIndex = 1.5),
      "zIndex",
    ],
    [
      "negative zIndex",
      (l: NonNullable<WidgetInstance["layouts"]["portrait"]>) => (l.zIndex = -1),
      "zIndex",
    ],
  ])("rejects %s", (_label, breakLayout, field) => {
    const issues = issuesOf(
      mutated((doc) => {
        const layout = firstWidget(doc).layouts.portrait;
        if (!layout) throw new Error("fixture layout missing");
        breakLayout(layout);
      }),
    );
    expectIssueAt(issues, `pages[0].widgets[0].layouts.portrait.${field}`);
  });
});

describe("rotation and style", () => {
  it("rejects display rotation 45 but accepts widget rotation 45", () => {
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          (doc.display as { rotation: unknown }).rotation = 45;
        }),
      ),
      "display.rotation",
    );
    const value = valueOf(
      mutated((doc) => {
        firstWidget(doc).style.rotation = 45;
      }),
    );
    expect(firstWidget(value).style.rotation).toBe(45);
  });

  it("fills omitted style fields with defaults and preserves opacity bounds 0 and 1", () => {
    const noStyle = valueOf(
      mutated((doc) => {
        delete (firstWidget(doc) as Partial<WidgetInstance>).style;
      }),
    );
    expect(firstWidget(noStyle).style).toEqual({
      opacity: 1,
      backgroundColor: "transparent",
      borderRadius: 0,
      borderWidth: 0,
      borderColor: "#FFFFFF",
      padding: 0,
      rotation: 0,
    });

    const partial = valueOf(
      mutated((doc) => {
        firstWidget(doc).style = { opacity: 0 } as WidgetInstance["style"];
      }),
    );
    expect(firstWidget(partial).style.opacity).toBe(0);
    expect(firstWidget(partial).style.borderColor).toBe("#FFFFFF");

    const full = valueOf(
      mutated((doc) => {
        firstWidget(doc).style.opacity = 1;
      }),
    );
    expect(firstWidget(full).style.opacity).toBe(1);
  });

  it.each([
    [
      "invalid color word",
      (w: WidgetInstance) => (w.style.backgroundColor = "red"),
      "backgroundColor",
    ],
    ["short hex color", (w: WidgetInstance) => (w.style.borderColor = "#FFF"), "borderColor"],
    ["opacity above 1", (w: WidgetInstance) => (w.style.opacity = 1.5), "opacity"],
    ["negative padding", (w: WidgetInstance) => (w.style.padding = -1), "padding"],
    ["negative radius", (w: WidgetInstance) => (w.style.borderRadius = -0.5), "borderRadius"],
  ])("rejects %s", (_label, breakWidget, field) => {
    const issues = issuesOf(
      mutated((doc) => {
        breakWidget(firstWidget(doc));
      }),
    );
    expectIssueAt(issues, `pages[0].widgets[0].style.${field}`);
  });

  it("accepts #RRGGBBAA colors", () => {
    const value = valueOf(
      mutated((doc) => {
        firstWidget(doc).style.backgroundColor = "#11223344";
        doc.pages[0]!.background.color = "#AABBCC";
      }),
    );
    expect(firstWidget(value).style.backgroundColor).toBe("#11223344");
  });
});

describe("strictness: unknown fields, coercion, names, timezone", () => {
  it("rejects extra Core fields at top level and nested, without fixing the input", () => {
    const input = mutated((doc) => {
      Object.assign(doc, { wifi: { ssid: "x" } });
      Object.assign(doc.device, { secret: "y" });
    });
    const before = JSON.stringify(input);
    const issues = issuesOf(input);
    expectIssueAt(issues, "wifi");
    expectIssueAt(issues, "device.secret");
    expect(JSON.stringify(input)).toBe(before);
  });

  it("rejects strings where numbers/booleans are required (no coercion)", () => {
    expectIssueAt(issuesOf(mutated((doc) => Object.assign(doc, { revision: "1" }))), "revision");
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          (doc.editor as { gridSize: unknown }).gridSize = "30";
        }),
      ),
      "editor.gridSize",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          (firstWidget(doc) as { visible: unknown }).visible = "true";
        }),
      ),
      "pages[0].widgets[0].visible",
    );
  });

  it("rejects blank device/page/widget names and widget type", () => {
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.device.name = "   ";
        }),
      ),
      "device.name",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.pages[0]!.name = "";
        }),
      ),
      "pages[0].name",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).type = " ";
        }),
      ),
      "pages[0].widgets[0].type",
    );
  });

  it("rejects invalid timezone and language tag, accepts other valid ones and UTC", () => {
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.device.timeZone = "Mars/Olympus";
        }),
      ),
      "device.timeZone",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.device.language = "ru_RU";
        }),
      ),
      "device.language",
    );
    const value = valueOf(
      mutated((doc) => {
        doc.device.language = "en-US";
        doc.device.timeZone = "UTC";
      }),
    );
    expect(value.device).toEqual({
      name: "Miroli",
      language: "en-US",
      timeZone: "UTC",
      hourFormat: "24",
      dateFormat: "inherit",
    });
  });

  it("rejects non-positive revision/settingsVersion and non-positive gridSize", () => {
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.revision = 0;
        }),
      ),
      "revision",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settingsVersion = -2;
        }),
      ),
      "pages[0].widgets[0].settingsVersion",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.editor.gridSize = 0;
        }),
      ),
      "editor.gridSize",
    );
  });
});

describe("opaque widget settings", () => {
  it("preserves unknown widget type, future settingsVersion and nested settings fully", () => {
    const settings = {
      nested: { list: [1, null, "x", { deep: true }], flag: false },
      futureOption: "value",
    };
    const value = valueOf(
      mutated((doc) => {
        const widget = firstWidget(doc);
        widget.type = "not-yet-installed-widget";
        widget.settingsVersion = 99;
        widget.settings = settings;
        widget.visible = false;
      }),
    );
    const widget = firstWidget(value);
    expect(widget.type).toBe("not-yet-installed-widget");
    expect(widget.settingsVersion).toBe(99);
    expect(widget.settings).toEqual(settings);
    expect(widget.layouts).toEqual(canonical.pages[0]?.widgets[0]?.layouts);
  });

  it("rejects non-JSON-compatible settings values with a path inside settings", () => {
    const issues = issuesOf(
      mutated((doc) => {
        firstWidget(doc).settings = { bad: Number.NaN } as WidgetInstance["settings"];
      }),
    );
    expectIssueAt(issues, "pages[0].widgets[0].settings.bad");
  });

  it("validation issues never embed setting values", () => {
    const issues = issuesOf(
      mutated((doc) => {
        const widget = firstWidget(doc);
        widget.settings = { token: "SECRET-VALUE-123" };
        widget.style.opacity = 2;
      }),
    );
    expect(JSON.stringify(issues)).not.toContain("SECRET-VALUE-123");
    expectIssueAt(issues, "pages[0].widgets[0].style.opacity");
  });
});

// MC-002A-R1 regression tests.

function nestedSettings(containers: number): WidgetInstance["settings"] {
  let current: unknown = "leaf";
  for (let i = 0; i < containers; i++) current = { v: current };
  return current as WidgetInstance["settings"];
}

describe("MC-002A-R1 F1: arbitrary JSON keys including __proto__", () => {
  it("preserves __proto__/constructor keys at any depth through parse and JSON round-trip", () => {
    const settings: WidgetInstance["settings"] = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"x","toString":42,"nested":{"__proto__":[1,2]}}',
    );
    const value = valueOf(
      mutated((doc) => {
        firstWidget(doc).settings = settings;
      }),
    );
    const parsed = firstWidget(value).settings;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toEqual({ polluted: true });
    expect(parsed["constructor"]).toBe("x");
    expect(parsed["toString"]).toBe(42);
    expect(parsed["nested"]).toEqual({ ["__proto__"]: [1, 2] });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();

    const roundTripped: unknown = JSON.parse(JSON.stringify(firstWidget(value).settings));
    expect(Object.hasOwn(roundTripped as object, "__proto__")).toBe(true);
    expect(roundTripped).toEqual(parsed);
    expect(JSON.stringify(parsed)).toContain('"__proto__"');
  });
});

describe("MC-002A-R1 F2: settings nesting depth limit", () => {
  it("accepts nesting up to MAX_SETTINGS_DEPTH containers", () => {
    const value = valueOf(
      mutated((doc) => {
        firstWidget(doc).settings = nestedSettings(MAX_SETTINGS_DEPTH);
      }),
    );
    expect(firstWidget(value).settings).toEqual(nestedSettings(MAX_SETTINGS_DEPTH));
  });

  it("rejects depth MAX+1 with a typed invalid_value issue, without throwing", () => {
    const issues = issuesOf(
      mutated((doc) => {
        firstWidget(doc).settings = nestedSettings(MAX_SETTINGS_DEPTH + 1);
      }),
    );
    expect(
      issues.some((i) => i.code === "invalid_value" && /maximum nesting depth/.test(i.message)),
    ).toBe(true);
  });

  it("very deep nesting (objects and arrays) fails validation instead of RangeError", () => {
    expect(() =>
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = nestedSettings(5000);
        }),
      ),
    ).not.toThrow();

    let deepArray: unknown = 1;
    for (let i = 0; i < 500; i++) deepArray = [deepArray];
    const issues = issuesOf(
      mutated((doc) => {
        firstWidget(doc).settings = { v: deepArray } as WidgetInstance["settings"];
      }),
    );
    expect(issues.some((i) => i.code === "invalid_value")).toBe(true);
  });
});

describe("MC-002A-R1 F3: named IANA time zones only", () => {
  it.each(["+03:00", "+03", "-0500", "+0300", "-05:00", "\u221205:00", "\u221205", "\u22120500"])(
    "rejects numeric UTC offset %s",
    (timeZone) => {
      expectIssueAt(
        issuesOf(
          mutated((doc) => {
            doc.device.timeZone = timeZone;
          }),
        ),
        "device.timeZone",
      );
    },
  );

  it.each(["Europe/Moscow", "Europe/Berlin", "America/New_York", "UTC", "Etc/GMT+3", "Asia/Tokyo"])(
    "accepts named zone %s",
    (timeZone) => {
      const value = valueOf(
        mutated((doc) => {
          doc.device.timeZone = timeZone;
        }),
      );
      expect(value.device.timeZone).toBe(timeZone);
    },
  );
});

describe("MC-002A-R1 F4: strict plain-object validation", () => {
  it("rejects Date/Map/Set/class instances inside settings and as Core objects", () => {
    class Foo {
      x = 1;
    }
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = { f: new Foo() } as unknown as WidgetInstance["settings"];
        }),
      ),
      "pages[0].widgets[0].settings.f",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = {
            when: new Date(0),
          } as unknown as WidgetInstance["settings"];
        }),
      ),
      "pages[0].widgets[0].settings.when",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = { m: new Map() } as unknown as WidgetInstance["settings"];
        }),
      ),
      "pages[0].widgets[0].settings.m",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = { s: new Set([1]) } as unknown as WidgetInstance["settings"];
        }),
      ),
      "pages[0].widgets[0].settings.s",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          doc.pages[0]!.background = new Date(0) as unknown as (typeof doc.pages)[0]["background"];
        }),
      ),
      "pages[0].background",
    );
  });

  it("accepts null-prototype objects as JSON data", () => {
    const nested: Record<string, unknown> = Object.assign(Object.create(null), { b: 2 });
    const settings: Record<string, unknown> = Object.assign(Object.create(null), { a: 1, nested });
    const value = valueOf(
      mutated((doc) => {
        firstWidget(doc).settings = settings as WidgetInstance["settings"];
        doc.device = Object.assign(Object.create(null), canonical.device) as typeof doc.device;
      }),
    );
    expect(firstWidget(value).settings["a"]).toBe(1);
    expect(value.device).toEqual(canonical.device);
  });

  it("does not accept required fields inherited through the prototype", () => {
    // Objects with a custom prototype are not plain JSON objects at all.
    const inheritedDevice: unknown = Object.create({
      name: "Miroli",
      language: "ru",
      timeZone: "UTC",
    });
    const deviceIssues = issuesOf(
      mutated((doc) => {
        doc.device = inheritedDevice as typeof doc.device;
      }),
    );
    expect(deviceIssues).toContainEqual(
      expect.objectContaining({ code: "invalid_type", path: "device" }),
    );

    const docWithProto: unknown = Object.create(structuredClone(canonical));
    expect(issuesOf(docWithProto)[0]).toMatchObject({ code: "invalid_type", path: "$" });
  });

  it("required-field checks use own properties only (Object.prototype is not a source)", () => {
    const doc: Record<string, unknown> = {
      ...(structuredClone(canonical) as unknown as Record<string, unknown>),
    };
    delete doc.revision;
    Object.defineProperty(Object.prototype, "revision", {
      value: 999,
      configurable: true,
      enumerable: false,
    });
    try {
      const issues = issuesOf(doc);
      expect(issues).toContainEqual(
        expect.objectContaining({ code: "missing_field", path: "revision" }),
      );
    } finally {
      delete (Object.prototype as { revision?: unknown }).revision;
    }
  });

  it("rejects a widget object carrying fields through a custom prototype", () => {
    const issues = issuesOf(
      mutated((doc) => {
        const widget = firstWidget(doc);
        const rest: Partial<WidgetInstance> = { ...widget };
        delete rest.style;
        const proto = { ...widget, style: { ...widget.style, opacity: 0 } };
        doc.pages[0]!.widgets[0] = Object.assign(Object.create(proto), rest) as WidgetInstance;
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "invalid_type", path: "pages[0].widgets[0]" }),
    );
  });

  it("rejects sparse pages, widgets and settings arrays", () => {
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          const pages = [structuredClone(doc.pages[0]!)];
          pages.length = 2;
          doc.pages = pages as typeof doc.pages;
        }),
      ),
      "pages[1]",
    );
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          const widgets = [firstWidget(doc)];
          widgets.length = 2;
          doc.pages[0]!.widgets = widgets;
        }),
      ),
      "pages[0].widgets[1]",
    );
    const sparse: number[] = [1, 2];
    sparse.length = 4;
    expectIssueAt(
      issuesOf(
        mutated((doc) => {
          firstWidget(doc).settings = { arr: sparse } as WidgetInstance["settings"];
        }),
      ),
      "pages[0].widgets[0].settings.arr[2]",
    );
  });

  it("activePageId: undefined yields a non-empty, meaningful issues list", () => {
    const issues = issuesOf(mutated((doc) => Object.assign(doc, { activePageId: undefined })));
    expect(issues.length).toBeGreaterThan(0);
    expectIssueAt(issues, "activePageId");
    for (const issue of issues) {
      expect(issue.code.length).toBeGreaterThan(0);
      expect(issue.message.length).toBeGreaterThan(0);
    }
  });
});

describe("MC-002A-R1 F5: UUID normalization", () => {
  it("normalizes page/widget/active ids to lowercase without mutating the input", () => {
    const doc = structuredClone(canonical);
    doc.pages[0]!.id = PAGE_ID.toUpperCase();
    doc.activePageId = PAGE_ID.split("")
      .map((c, i) => (i % 2 ? c.toUpperCase() : c))
      .join("");
    firstWidget(doc).id = WIDGET_ID.toUpperCase();

    const value = valueOf(doc);
    expect(value.pages[0]?.id).toBe(PAGE_ID);
    expect(value.activePageId).toBe(PAGE_ID);
    expect(firstWidget(value).id).toBe(WIDGET_ID);
    expect(doc.pages[0]?.id).toBe(PAGE_ID.toUpperCase());
    expect(doc.activePageId).not.toBe(PAGE_ID);
  });

  it("duplicate detection stays case-insensitive after normalization", () => {
    const issues = issuesOf(
      mutated((doc) => {
        doc.pages.push({
          ...structuredClone(doc.pages[0]!),
          id: PAGE_ID.toUpperCase(),
          widgets: [],
        });
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ code: "duplicate_id", path: "pages[1].id" }),
    );
  });
});
