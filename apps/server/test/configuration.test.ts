import type { MiroliConfiguration, WidgetInstance } from "@miroli/shared";
import { describe, expect, it } from "vitest";
import {
  createDefaultConfiguration,
  parseConfiguration,
  type ConfigurationValidationIssue,
} from "../src/configuration/index.js";

const PAGE_ID = "b294288c-e4fc-4473-96aa-38086abd2244";
const WIDGET_ID = "550e8400-e29b-41d4-a716-446655440000";
const SECOND_WIDGET_ID = "550e8400-e29b-41d4-a716-446655440001";
const SECOND_PAGE_ID = "b294288c-e4fc-4473-96aa-38086abd2245";

const canonical: MiroliConfiguration = {
  schemaVersion: 1,
  revision: 1,
  device: { name: "Miroli", language: "ru", timeZone: "Europe/Moscow" },
  display: { rotation: 90 },
  editor: { showGrid: true, snapToGrid: true, gridSize: 30 },
  activePageId: PAGE_ID,
  pages: [
    {
      id: PAGE_ID,
      name: "Главная",
      background: { color: "#000000" },
      widgets: [
        {
          id: WIDGET_ID,
          type: "clock",
          settingsVersion: 1,
          name: "Московское время",
          visible: true,
          layouts: {
            portrait: { x: 60, y: 90, width: 480, height: 180, zIndex: 0, locked: false },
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
      schemaVersion: 1,
      revision: 1,
      device: { name: "Miroli", language: "ru", timeZone: "UTC" },
      display: { rotation: 0 },
      editor: { showGrid: true, snapToGrid: true, gridSize: 30 },
      pages: [{ name: "Главная", background: { color: "#000000" }, widgets: [] }],
    });

    a.pages[0]!.name = "Изменено";
    a.device.name = "Другое";
    expect(b.pages[0]?.name).toBe("Главная");
    expect(b.device.name).toBe("Miroli");
  });

  it("default (system timezone, random UUID) passes the same validator", () => {
    const created = createDefaultConfiguration();
    expect(valueOf(created)).toEqual(created);
    expect(created.device.timeZone.length).toBeGreaterThan(0);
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
    const issues = issuesOf({ schemaVersion: 2, garbage: true, pages: "nope" });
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
    expect(value.device).toEqual({ name: "Miroli", language: "en-US", timeZone: "UTC" });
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
