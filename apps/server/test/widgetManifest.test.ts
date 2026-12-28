import { parseWidgetManifest, type WidgetManifestIssue } from "@miroli/shared";
import { describe, expect, it } from "vitest";

function issuesOf(result: ReturnType<typeof parseWidgetManifest>): WidgetManifestIssue[] {
  if (result.success) throw new Error("expected failure");
  return result.issues;
}

function hasIssue(issues: WidgetManifestIssue[], code: string, path: string): boolean {
  return issues.some((issue) => issue.code === code && issue.path === path);
}

describe("parseWidgetManifest: valid manifests", () => {
  it("applies defaults to the minimal manifest", () => {
    const result = parseWidgetManifest({ id: "miroli.clock", name: "Цифровые часы" });
    expect(result).toEqual({
      success: true,
      value: {
        id: "miroli.clock",
        name: "Цифровые часы",
        settingsVersion: 1,
        layout: {
          resizeMode: "responsive",
          defaultWidth: 300,
          defaultHeight: 200,
          minWidth: 50,
          minHeight: 50,
          lockAspectRatio: false,
        },
      },
    });
  });

  it("accepts the full manifest from D2", () => {
    const result = parseWidgetManifest({
      id: "miroli.clock",
      name: "Цифровые часы",
      description: "Время и дата",
      category: "time",
      keywords: ["часы", "время"],
      settingsVersion: 1,
      layout: {
        resizeMode: "responsive",
        defaultWidth: 400,
        defaultHeight: 150,
        minWidth: 150,
        minHeight: 60,
        lockAspectRatio: false,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.description).toBe("Время и дата");
      expect(result.value.keywords).toEqual(["часы", "время"]);
      expect(result.value.layout).toEqual({
        resizeMode: "responsive",
        defaultWidth: 400,
        defaultHeight: 150,
        minWidth: 150,
        minHeight: 60,
        lockAspectRatio: false,
      });
      expect("maxWidth" in result.value.layout).toBe(false);
      expect("maxHeight" in result.value.layout).toBe(false);
    }
  });

  it("accepts scale mode, partial layout, fractional sizes and equality bounds", () => {
    const result = parseWidgetManifest({
      id: "other.my-widget2",
      name: "Виджет",
      category: "unknown-category",
      keywords: [],
      settingsVersion: 3,
      layout: {
        resizeMode: "scale",
        defaultWidth: 100.5,
        minWidth: 100.5,
        maxWidth: 100.5,
        lockAspectRatio: true,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.layout).toEqual({
        resizeMode: "scale",
        defaultWidth: 100.5,
        defaultHeight: 200,
        minWidth: 100.5,
        minHeight: 50,
        maxWidth: 100.5,
        lockAspectRatio: true,
      });
      expect(result.value.category).toBe("unknown-category");
      expect(result.value.keywords).toEqual([]);
    }
  });

  it("accepts explicit maxima and a null-prototype root object", () => {
    const input: Record<string, unknown> = Object.create(null);
    input.id = "miroli.text";
    input.name = "Текст";
    input.layout = Object.assign(Object.create(null), { maxWidth: 900, maxHeight: 800 });
    const result = parseWidgetManifest(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value.layout.maxWidth).toBe(900);
      expect(result.value.layout.maxHeight).toBe(800);
    }
  });

  it("survives a JSON round-trip unchanged", () => {
    const first = parseWidgetManifest({
      id: "miroli.clock",
      name: "Цифровые часы",
      keywords: ["часы"],
      layout: { maxWidth: 500 },
    });
    expect(first.success).toBe(true);
    if (!first.success) return;
    const revived: unknown = JSON.parse(JSON.stringify(first.value));
    expect(parseWidgetManifest(revived)).toEqual(first);
  });

  it("gives independent defaults per call and does not share mutable state with input", () => {
    const input = {
      id: "miroli.clock",
      name: "Часы",
      keywords: ["часы"],
      layout: { defaultWidth: 320 },
    };
    const first = parseWidgetManifest(input);
    expect(first.success).toBe(true);
    if (!first.success) return;

    input.keywords.push("время");
    input.layout.defaultWidth = 1;
    expect(first.value.keywords).toEqual(["часы"]);
    expect(first.value.layout.defaultWidth).toBe(320);

    first.value.keywords?.push("мутация");
    first.value.layout.defaultWidth = 1;
    const second = parseWidgetManifest({ id: "miroli.clock", name: "Часы" });
    expect(second.success).toBe(true);
    if (second.success) {
      expect(second.value.layout.defaultWidth).toBe(300);
      expect(second.value.layout).not.toBe(first.value.layout);
    }
  });
});

describe("parseWidgetManifest: invalid roots and fields", () => {
  it("rejects non-object roots without throwing", () => {
    for (const bad of [null, undefined, "miroli.clock", 42, true, [], () => undefined]) {
      const issues = issuesOf(parseWidgetManifest(bad));
      expect(issues.length).toBeGreaterThan(0);
      expect(hasIssue(issues, "invalid_type", "$")).toBe(true);
    }
  });

  it("reports missing id and name", () => {
    const issues = issuesOf(parseWidgetManifest({}));
    expect(hasIssue(issues, "missing_field", "id")).toBe(true);
    expect(hasIssue(issues, "missing_field", "name")).toBe(true);
  });

  it.each([
    "clock",
    "miroli.",
    ".clock",
    "miroli..clock",
    "miroli.clock.extra",
    "Miroli.clock",
    "miroli.Clock",
    "miroli.clock ",
    " miroli.clock",
    "-miroli.clock",
    "miroli-.clock",
    "miroli.-clock",
    "miroli.clock-",
    "miroli_clock",
    "miroli.clo ck",
    "",
  ])("rejects invalid id %j", (id) => {
    const issues = issuesOf(parseWidgetManifest({ id, name: "Часы" }));
    expect(hasIssue(issues, "invalid_value", "id")).toBe(true);
  });

  it("rejects a non-string id and a blank name", () => {
    expect(
      hasIssue(issuesOf(parseWidgetManifest({ id: 1, name: "Часы" })), "invalid_type", "id"),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "   " })),
        "invalid_value",
        "name",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: 5 })),
        "invalid_type",
        "name",
      ),
    ).toBe(true);
  });

  it("validates optional description and category when present", () => {
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", description: " " })),
        "invalid_value",
        "description",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", category: null })),
        "invalid_type",
        "category",
      ),
    ).toBe(true);
  });

  it("validates keywords: type, holes and blank entries", () => {
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", keywords: "часы" })),
        "invalid_type",
        "keywords",
      ),
    ).toBe(true);
    const sparse: string[] = [];
    sparse[1] = "часы";
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", keywords: sparse })),
        "invalid_value",
        "keywords[0]",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", keywords: ["часы", 7] })),
        "invalid_type",
        "keywords[1]",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({ id: "miroli.clock", name: "Часы", keywords: ["часы", " "] }),
        ),
        "invalid_value",
        "keywords[1]",
      ),
    ).toBe(true);
  });

  it("rejects unknown fields at both levels, including __proto__ from JSON.parse", () => {
    for (const extra of [
      "version",
      "sdkVersion",
      "manifestVersion",
      "author",
      "settings",
      "main",
    ]) {
      const issues = issuesOf(
        parseWidgetManifest({ id: "miroli.clock", name: "Часы", [extra]: "x" }),
      );
      expect(hasIssue(issues, "unknown_field", extra)).toBe(true);
    }
    const withProto: unknown = JSON.parse('{"id":"miroli.clock","name":"Часы","__proto__":{}}');
    expect(hasIssue(issuesOf(parseWidgetManifest(withProto)), "unknown_field", "__proto__")).toBe(
      true,
    );

    const layoutIssues = issuesOf(
      parseWidgetManifest({
        id: "miroli.clock",
        name: "Часы",
        layout: { width: 100, sdkVersion: 1 },
      }),
    );
    expect(hasIssue(layoutIssues, "unknown_field", "layout.width")).toBe(true);
    expect(hasIssue(layoutIssues, "unknown_field", "layout.sdkVersion")).toBe(true);
  });

  it("does not apply defaults to explicitly invalid values", () => {
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", layout: null })),
        "invalid_type",
        "layout",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", layout: undefined })),
        "invalid_type",
        "layout",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({ id: "miroli.clock", name: "Часы", settingsVersion: undefined }),
        ),
        "invalid_type",
        "settingsVersion",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { defaultWidth: undefined },
          }),
        ),
        "invalid_type",
        "layout.defaultWidth",
      ),
    ).toBe(true);
  });
});

describe("parseWidgetManifest: layout and settingsVersion", () => {
  it("rejects unsupported resize modes and non-boolean lockAspectRatio", () => {
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { resizeMode: "fixed" },
          }),
        ),
        "invalid_value",
        "layout.resizeMode",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { resizeMode: 1 },
          }),
        ),
        "invalid_type",
        "layout.resizeMode",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { lockAspectRatio: "true" },
          }),
        ),
        "invalid_type",
        "layout.lockAspectRatio",
      ),
    ).toBe(true);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-positive or non-finite size %s",
    (value) => {
      const issues = issuesOf(
        parseWidgetManifest({
          id: "miroli.clock",
          name: "Часы",
          layout: { defaultWidth: value },
        }),
      );
      expect(hasIssue(issues, "invalid_value", "layout.defaultWidth")).toBe(true);
    },
  );

  it("rejects string sizes without coercion", () => {
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { minHeight: "50" },
          }),
        ),
        "invalid_type",
        "layout.minHeight",
      ),
    ).toBe(true);
  });

  it("checks bounds per axis after defaults, naming the default field of that axis", () => {
    // minWidth above the implicit defaultWidth (300)
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { minWidth: 350 },
          }),
        ),
        "invalid_value",
        "layout.defaultWidth",
      ),
    ).toBe(true);
    // maxHeight below the implicit defaultHeight (200)
    expect(
      hasIssue(
        issuesOf(
          parseWidgetManifest({
            id: "miroli.clock",
            name: "Часы",
            layout: { maxHeight: 100 },
          }),
        ),
        "invalid_value",
        "layout.defaultHeight",
      ),
    ).toBe(true);
    // explicit default below min on the height axis only
    const heightIssues = issuesOf(
      parseWidgetManifest({
        id: "miroli.clock",
        name: "Часы",
        layout: { defaultHeight: 40, minHeight: 60, minWidth: 50 },
      }),
    );
    expect(hasIssue(heightIssues, "invalid_value", "layout.defaultHeight")).toBe(true);
    expect(hasIssue(heightIssues, "invalid_value", "layout.defaultWidth")).toBe(false);
    // explicit default above max on the width axis only
    const widthIssues = issuesOf(
      parseWidgetManifest({
        id: "miroli.clock",
        name: "Часы",
        layout: { defaultWidth: 500, maxWidth: 400 },
      }),
    );
    expect(hasIssue(widthIssues, "invalid_value", "layout.defaultWidth")).toBe(true);
    expect(hasIssue(widthIssues, "invalid_value", "layout.defaultHeight")).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid settingsVersion %s",
    (value) => {
      const issues = issuesOf(
        parseWidgetManifest({ id: "miroli.clock", name: "Часы", settingsVersion: value }),
      );
      expect(hasIssue(issues, "invalid_value", "settingsVersion")).toBe(true);
    },
  );

  it("rejects a non-number settingsVersion", () => {
    expect(
      hasIssue(
        issuesOf(parseWidgetManifest({ id: "miroli.clock", name: "Часы", settingsVersion: "1" })),
        "invalid_type",
        "settingsVersion",
      ),
    ).toBe(true);
  });
});

describe("parseWidgetManifest: unknown input boundaries", () => {
  const valid = { id: "miroli.clock", name: "Clock" };
  const failRead = () => {
    throw new Error("private diagnostic");
  };

  it("returns a safe failure when reading fields, entries or object metadata throws", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const input of [
      Object.defineProperty({ ...valid }, "name", { get: failRead }),
      { ...valid, layout: Object.defineProperty({}, "maxHeight", { get: failRead }) },
      { ...valid, keywords: Object.defineProperty(["clock"], "0", { get: failRead }) },
      revoked.proxy,
    ]) {
      const issues = issuesOf(parseWidgetManifest(input));
      expect(hasIssue(issues, "invalid_value", "$")).toBe(true);
      expect(JSON.stringify(issues)).not.toContain("private diagnostic");
    }
    expect(parseWidgetManifest(valid).success).toBe(true);
  });

  it("checks all own keys on root and layout without exposing symbol descriptions", () => {
    const input = Object.defineProperty({ ...valid, layout: {} }, "sdkVersion", { value: 1 });
    Object.defineProperty(input.layout, "unknown", { value: true });
    const issues = issuesOf(parseWidgetManifest(input));
    expect(hasIssue(issues, "unknown_field", "sdkVersion")).toBe(true);
    expect(hasIssue(issues, "unknown_field", "layout.unknown")).toBe(true);
    const symbolIssues = issuesOf(parseWidgetManifest({ ...valid, [Symbol("private")]: true }));
    expect(hasIssue(symbolIssues, "unknown_field", "$")).toBe(true);
    expect(JSON.stringify(symbolIssues)).not.toContain("private");
  });

  it("stops at the first missing keyword without accumulating errors for every hole", () => {
    const keywords = ["clock"];
    keywords.length = 10000;
    const issues = issuesOf(parseWidgetManifest({ ...valid, keywords }));
    expect(issues).toHaveLength(1);
    expect(hasIssue(issues, "invalid_value", "keywords[1]")).toBe(true);
  });
});
