import {
  createDefaultSettings,
  defineSettings,
  isSettingVisible,
  parseSettingsSchema,
  resolveSettings,
  type InferSettings,
  type SettingsSchemaIssue,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";

const clock = defineSettings({
  showDate: { type: "boolean", label: "Показывать дату", default: true },
  dateFormat: {
    type: "select",
    label: "Формат даты",
    group: "Дата",
    default: "long",
    options: [
      { value: "short", label: "Краткий" },
      { value: "long", label: "Полный" },
    ],
    visibleWhen: { field: "showDate", equals: true },
  },
  fontSize: { type: "range", label: "Размер", default: 64, min: 12, max: 200, step: 1 },
});

type ClockSettings = InferSettings<typeof clock>;

describe("settings types (compile-time)", () => {
  it("infers exactly the declared keys with option values narrowed", () => {
    const settings: ClockSettings = { showDate: true, dateFormat: "long", fontSize: 64 };
    expect(settings).toEqual({ showDate: true, dateFormat: "long", fontSize: 64 });

    // @ts-expect-error dateFormat is narrowed to the option values
    settings.dateFormat = "medium";
    // @ts-expect-error showDate is a boolean
    settings.showDate = "yes";
    // @ts-expect-error fontSize is a number
    settings.fontSize = "64";

    // @ts-expect-error all declared keys are required
    const missing: ClockSettings = { showDate: true, dateFormat: "long" };
    expect(missing).toBeDefined();

    // @ts-expect-error undeclared keys are not part of the settings type
    const excess: ClockSettings = { showDate: true, dateFormat: "long", fontSize: 12, extra: 1 };
    expect(excess).toBeDefined();
  });

  it("rejects a literal select default outside its options at compile time and at runtime", () => {
    const bad = defineSettings({
      // @ts-expect-error the only allowed default for mode is "a"
      mode: {
        type: "select",
        label: "Режим",
        default: "other",
        options: [{ value: "a", label: "A" }],
      },
    });
    expect(parseSettingsSchema(bad).success).toBe(false);
  });

  it("infers all seven field types", () => {
    const all = defineSettings({
      flag: { type: "boolean", label: "Флаг", default: false },
      text: { type: "string", label: "Текст", default: "" },
      body: { type: "textarea", label: "Абзац", default: "строка\nперенос" },
      count: { type: "number", label: "Число", default: 0 },
      size: { type: "range", label: "Размер", default: 10, min: 0, max: 20 },
      mode: {
        type: "select",
        label: "Режим",
        default: "auto",
        options: [
          { value: "auto", label: "Авто" },
          { value: "manual", label: "Вручную" },
        ],
      },
      tint: { type: "color", label: "Цвет", default: "#FFFFFF" },
    });
    type AllSettings = InferSettings<typeof all>;
    const values: AllSettings = {
      flag: true,
      text: "x",
      body: "y",
      count: 1.5,
      size: 3,
      mode: "manual",
      tint: "transparent",
    };
    // @ts-expect-error flag is a boolean
    values.flag = 1;
    // @ts-expect-error text is a string
    values.text = 2;
    // @ts-expect-error mode is narrowed to its options
    values.mode = "auto ";
    expect(values).toBeDefined();
    expect(Object.keys(all)).toHaveLength(7);
  });
});

function issuesOf(result: { success: boolean }): SettingsSchemaIssue[] {
  if (result.success) throw new Error("expected failure");
  return (result as unknown as { issues: SettingsSchemaIssue[] }).issues;
}

function hasIssue(issues: SettingsSchemaIssue[], code: string, path: string): boolean {
  return issues.some((issue) => issue.code === code && issue.path === path);
}

const allTypesSchema = {
  flag: { type: "boolean", label: "Флаг", default: false },
  text: { type: "string", label: "Текст", default: "" },
  body: { type: "textarea", label: "Абзац", default: "текст" },
  count: { type: "number", label: "Число", default: 0, min: -10, max: 10 },
  size: { type: "range", label: "Размер", default: 10, min: 0, max: 20, step: 0.5 },
  mode: {
    type: "select",
    label: "Режим",
    default: "auto",
    options: [
      { value: "auto", label: "Авто" },
      { value: "manual", label: "Вручную" },
    ],
  },
  tint: { type: "color", label: "Цвет", default: "#aAbBcC" },
} as const;

describe("parseSettingsSchema: valid schemas", () => {
  it("accepts the clock example and returns an independent snapshot", () => {
    const result = parseSettingsSchema(clock);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toEqual(clock);
    expect(result.value.showDate).not.toBe(clock.showDate);
    const dateFormat = result.value.dateFormat;
    if (dateFormat?.type === "select") {
      expect(dateFormat.options).toEqual(clock.dateFormat.options);
      expect(dateFormat.options).not.toBe(clock.dateFormat.options);
    } else {
      throw new Error("expected select descriptor");
    }
  });

  it("accepts all seven field types and the empty schema", () => {
    expect(parseSettingsSchema(allTypesSchema).success).toBe(true);
    expect(parseSettingsSchema({})).toEqual({ success: true, value: {} });
  });

  it("preserves field, option and group order and survives a JSON round-trip", () => {
    const schema = {
      zeta: { type: "string", label: "Z", default: "", group: "Вторая" },
      alpha: {
        type: "select",
        label: "A",
        default: "b",
        group: "Первая",
        options: [
          { value: "b", label: "Б" },
          { value: "a", label: "А" },
        ],
      },
      mid: { type: "number", label: "M", default: 1, group: "Вторая" },
    };
    const first = parseSettingsSchema(schema);
    expect(first.success).toBe(true);
    if (!first.success) return;
    expect(Object.keys(first.value)).toEqual(["zeta", "alpha", "mid"]);
    const revived: unknown = JSON.parse(JSON.stringify(first.value));
    expect(parseSettingsSchema(revived)).toEqual(first);
  });

  it("allows equal number bounds but requires strict range bounds", () => {
    expect(
      parseSettingsSchema({
        n: { type: "number", label: "N", default: 5, min: 5, max: 5 },
      }).success,
    ).toBe(true);
    const issues = issuesOf(
      parseSettingsSchema({
        r: { type: "range", label: "R", default: 5, min: 5, max: 5 },
      }),
    );
    expect(hasIssue(issues, "invalid_value", "r.min")).toBe(true);
  });
});

describe("parseSettingsSchema: invalid schemas", () => {
  it("rejects non-object roots and non-object descriptors", () => {
    for (const bad of [null, undefined, "schema", 1, []]) {
      expect(hasIssue(issuesOf(parseSettingsSchema(bad)), "invalid_type", "$")).toBe(true);
    }
    expect(hasIssue(issuesOf(parseSettingsSchema({ f: "boolean" })), "invalid_type", "f")).toBe(
      true,
    );
  });

  it("requires type, label and an own default; label and group must be non-blank", () => {
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { label: "L", default: true } })),
        "missing_field",
        "f.type",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "boolean", default: true } })),
        "missing_field",
        "f.label",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "boolean", label: "L" } })),
        "missing_field",
        "f.default",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "boolean", label: "  ", default: true } })),
        "invalid_value",
        "f.label",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({ f: { type: "boolean", label: "L", default: true, group: "" } }),
        ),
        "invalid_value",
        "f.group",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "bool", label: "L", default: true } })),
        "invalid_value",
        "f.type",
      ),
    ).toBe(true);
  });

  it("rejects defaults that fail their own field rules", () => {
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "boolean", label: "L", default: "true" } })),
        "invalid_type",
        "f.default",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "string", label: "L", default: () => "" } })),
        "invalid_type",
        "f.default",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "number", label: "L", default: 5, min: 10 } })),
        "invalid_value",
        "f.default",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            f: {
              type: "select",
              label: "L",
              default: "other",
              options: [{ value: "a", label: "A" }],
            },
          }),
        ),
        "invalid_value",
        "f.default",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "color", label: "L", default: "red" } })),
        "invalid_value",
        "f.default",
      ),
    ).toBe(true);
  });

  it("validates numeric bounds and step", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        hasIssue(
          issuesOf(parseSettingsSchema({ f: { type: "number", label: "L", default: bad } })),
          "invalid_value",
          "f.default",
        ),
      ).toBe(true);
      expect(
        hasIssue(
          issuesOf(
            parseSettingsSchema({ f: { type: "range", label: "L", default: 1, min: bad, max: 9 } }),
          ),
          "invalid_value",
          "f.min",
        ),
      ).toBe(true);
    }
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({ f: { type: "number", label: "L", default: 1, min: 8, max: 2 } }),
        ),
        "invalid_value",
        "f.min",
      ),
    ).toBe(true);
    for (const step of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      const issues = issuesOf(
        parseSettingsSchema({ f: { type: "range", label: "L", default: 1, min: 0, max: 2, step } }),
      );
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some((issue) => issue.path === "f.step")).toBe(true);
    }
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { type: "range", label: "L", default: 1, max: 2 } })),
        "missing_field",
        "f.min",
      ),
    ).toBe(true);
  });

  it("rejects properties of other field types and unknown properties", () => {
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({ f: { type: "boolean", label: "L", default: true, min: 1 } }),
        ),
        "unknown_field",
        "f.min",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({ f: { type: "string", label: "L", default: "", options: [] } }),
        ),
        "unknown_field",
        "f.options",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            f: { type: "range", label: "L", default: 0, min: 0, max: 1, placeholder: "x" },
          }),
        ),
        "unknown_field",
        "f.placeholder",
      ),
    ).toBe(true);
  });

  it("validates select options: empty, sparse, duplicate and malformed", () => {
    const base = { type: "select", label: "L", default: "a" };
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { ...base, options: [] } })),
        "invalid_value",
        "f.options",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { ...base, options: "a" } })),
        "invalid_type",
        "f.options",
      ),
    ).toBe(true);
    expect(hasIssue(issuesOf(parseSettingsSchema({ f: base })), "missing_field", "f.options")).toBe(
      true,
    );

    const sparse: { value: string; label: string }[] = [];
    sparse[1] = { value: "a", label: "A" };
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { ...base, options: sparse } })),
        "invalid_value",
        "f.options[0]",
      ),
    ).toBe(true);

    const duplicate = issuesOf(
      parseSettingsSchema({
        f: {
          ...base,
          options: [
            { value: "a", label: "A" },
            { value: "a", label: "Again" },
          ],
        },
      }),
    );
    expect(hasIssue(duplicate, "invalid_value", "f.options[1].value")).toBe(true);

    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { ...base, options: [{ value: 1, label: "A" }] } })),
        "invalid_type",
        "f.options[0].value",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ f: { ...base, options: [{ value: "a", label: " " }] } })),
        "invalid_value",
        "f.options[0].label",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({ f: { ...base, options: [{ value: "a", label: "A", hint: "x" }] } }),
        ),
        "unknown_field",
        "f.options[0].hint",
      ),
    ).toBe(true);
  });

  it("accepts only MVP colors and preserves hex case", () => {
    for (const good of ["#FFFFFF", "#aAbBcC", "#FFFFFFAA", "#ffffffaa", "transparent"]) {
      expect(parseSettingsSchema({ f: { type: "color", label: "L", default: good } }).success).toBe(
        true,
      );
    }
    for (const badColor of ["#FFF", "#FFFFFFA", "red", "#GGGGGG", "TRANSPARENT", ""]) {
      expect(
        hasIssue(
          issuesOf(parseSettingsSchema({ f: { type: "color", label: "L", default: badColor } })),
          "invalid_value",
          "f.default",
        ),
      ).toBe(true);
    }
  });

  it("rejects empty and array-index field names and symbol keys", () => {
    const empty: unknown = JSON.parse('{"":{"type":"boolean","label":"L","default":true}}');
    expect(hasIssue(issuesOf(parseSettingsSchema(empty)), "invalid_value", "$")).toBe(true);
    expect(
      hasIssue(
        issuesOf(parseSettingsSchema({ "1": { type: "boolean", label: "L", default: true } })),
        "invalid_value",
        "1",
      ),
    ).toBe(true);
    const symbolRoot = { [Symbol("private")]: { type: "boolean", label: "L", default: true } };
    const symbolIssues = issuesOf(parseSettingsSchema(symbolRoot));
    expect(hasIssue(symbolIssues, "unknown_field", "$")).toBe(true);
    expect(JSON.stringify(symbolIssues)).not.toContain("private");
  });

  it("returns a safe failure when reading unknown input throws", () => {
    const failRead = () => {
      throw new Error("private diagnostic");
    };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const input of [
      Object.defineProperty({}, "f", {
        enumerable: true,
        get: failRead,
      }),
      { f: Object.defineProperty({}, "label", { enumerable: true, get: failRead }) },
      {
        f: {
          type: "select",
          label: "L",
          default: "a",
          options: Object.defineProperty(["x"], "0", { enumerable: true, get: failRead }),
        },
      },
      revoked.proxy,
    ]) {
      const issues = issuesOf(parseSettingsSchema(input));
      expect(hasIssue(issues, "invalid_value", "$")).toBe(true);
      expect(JSON.stringify(issues)).not.toContain("private diagnostic");
    }
  });
});

describe("createDefaultSettings and resolveSettings", () => {
  it("creates independent defaults, including the empty schema", () => {
    const schema = parseSettingsSchema(clock);
    if (!schema.success) throw new Error("valid schema expected");
    const first = createDefaultSettings(schema.value);
    const second = createDefaultSettings(schema.value);
    expect(first).toEqual({ showDate: true, dateFormat: "long", fontSize: 64 });
    expect(first).not.toBe(second);
    first.fontSize = 1;
    expect(second.fontSize).toBe(64);
    expect(createDefaultSettings({})).toEqual({});
  });

  it("fills absent fields with defaults and keeps false, 0 and empty strings", () => {
    const result = resolveSettings(allTypesSchema, { flag: false, count: 0, text: "" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toEqual({
      flag: false,
      text: "",
      body: "текст",
      count: 0,
      size: 10,
      mode: "auto",
      tint: "#aAbBcC",
    });
    expect(Object.keys(result.value)).toEqual(Object.keys(allTypesSchema));
  });

  it("rejects explicit null, undefined and wrong types without coercion", () => {
    expect(
      hasIssue(issuesOf(resolveSettings(clock, { showDate: null })), "invalid_type", "showDate"),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(resolveSettings(clock, { showDate: undefined })),
        "invalid_type",
        "showDate",
      ),
    ).toBe(true);
    expect(
      hasIssue(issuesOf(resolveSettings(clock, { fontSize: "64" })), "invalid_type", "fontSize"),
    ).toBe(true);
    expect(
      hasIssue(issuesOf(resolveSettings(clock, { fontSize: 201 })), "invalid_value", "fontSize"),
    ).toBe(true);
    expect(
      hasIssue(issuesOf(resolveSettings(clock, { fontSize: 11 })), "invalid_value", "fontSize"),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(resolveSettings(clock, { dateFormat: "medium" })),
        "invalid_value",
        "dateFormat",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(resolveSettings(allTypesSchema, { tint: "#FFF" })),
        "invalid_value",
        "tint",
      ),
    ).toBe(true);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        hasIssue(
          issuesOf(resolveSettings(allTypesSchema, { count: bad })),
          "invalid_value",
          "count",
        ),
      ).toBe(true);
    }
  });

  it("accepts fractional numbers without step rounding and preserves strings verbatim", () => {
    // `size` has step 0.5; `count` accepts fractions inside its range.
    const result = resolveSettings(allTypesSchema, {
      count: 3.25,
      size: 10.3,
      body: "  keep\n\nlines  ",
      tint: "#AaBbCc",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.count).toBe(3.25);
    expect(result.value.size).toBe(10.3);
    expect(result.value.body).toBe("  keep\n\nlines  ");
    expect(result.value.tint).toBe("#AaBbCc");
  });

  it("allows unknown keys, never mutates the stored object and projects known fields only", () => {
    const input: unknown = JSON.parse(
      '{"showDate":false,"future":{"deep":[1,2]},"__proto__":{"polluted":true}}',
    );
    const before = JSON.stringify(input);
    const result = resolveSettings(clock, input);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value).toEqual({ showDate: false, dateFormat: "long", fontSize: 64 });
    expect("future" in result.value).toBe(false);
    expect(JSON.stringify(input)).toBe(before);
    const original = input as Record<string, unknown>;
    expect(Object.hasOwn(original, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects non-object settings and survives throwing accessors safely", () => {
    for (const bad of [null, undefined, "x", [], 5]) {
      expect(hasIssue(issuesOf(resolveSettings(clock, bad)), "invalid_type", "$")).toBe(true);
    }
    const throwing = Object.defineProperty({}, "dateFormat", {
      get: () => {
        throw new Error("private diagnostic");
      },
    });
    const issues = issuesOf(resolveSettings(clock, throwing));
    expect(hasIssue(issues, "invalid_value", "$")).toBe(true);
    expect(JSON.stringify(issues)).not.toContain("private diagnostic");
  });

  it("returns fresh objects on every call", () => {
    const first = resolveSettings(clock, {});
    const second = resolveSettings(clock, {});
    expect(first.success && second.success).toBe(true);
    if (!first.success || !second.success) return;
    first.value.fontSize = 1;
    expect(second.value.fontSize).toBe(64);
  });
});

describe("visibleWhen and isSettingVisible", () => {
  it("evaluates visibility in both directions without clearing hidden values", () => {
    expect(isSettingVisible(clock, "dateFormat", { showDate: true })).toBe(true);
    expect(isSettingVisible(clock, "dateFormat", { showDate: false })).toBe(false);
    expect(isSettingVisible(clock, "showDate", { showDate: false })).toBe(true);
    expect(isSettingVisible(clock, "unknownField", {})).toBe(true);

    const hidden = resolveSettings(clock, { showDate: false, dateFormat: "short" });
    expect(hidden.success).toBe(true);
    if (hidden.success) expect(hidden.value.dateFormat).toBe("short");
  });

  it("allows a forward reference", () => {
    const schema = defineSettings({
      dependent: {
        type: "string",
        label: "D",
        default: "",
        visibleWhen: { field: "later", equals: 1 },
      },
      later: { type: "number", label: "L", default: 1 },
    });
    expect(parseSettingsSchema(schema).success).toBe(true);
    expect(isSettingVisible(schema, "dependent", { later: 1 })).toBe(true);
    expect(isSettingVisible(schema, "dependent", { later: 2 })).toBe(false);
  });

  it("rejects a missing reference, wrong comparison type and invalid option", () => {
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            a: {
              type: "string",
              label: "A",
              default: "",
              visibleWhen: { field: "ghost", equals: true },
            },
          }),
        ),
        "unknown_reference",
        "a.visibleWhen.field",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            flag: { type: "boolean", label: "F", default: true },
            a: {
              type: "string",
              label: "A",
              default: "",
              visibleWhen: { field: "flag", equals: "yes" },
            },
          }),
        ),
        "invalid_type",
        "a.visibleWhen.equals",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            mode: {
              type: "select",
              label: "M",
              default: "a",
              options: [{ value: "a", label: "A" }],
            },
            a: {
              type: "string",
              label: "A",
              default: "",
              visibleWhen: { field: "mode", equals: "nope" },
            },
          }),
        ),
        "invalid_value",
        "a.visibleWhen.equals",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            n: { type: "number", label: "N", default: 0, min: 0, max: 5 },
            a: { type: "string", label: "A", default: "", visibleWhen: { field: "n", equals: 9 } },
          }),
        ),
        "invalid_value",
        "a.visibleWhen.equals",
      ),
    ).toBe(true);
  });

  it("rejects malformed conditions", () => {
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            a: { type: "string", label: "A", default: "", visibleWhen: { field: "b" } },
            b: { type: "boolean", label: "B", default: true },
          }),
        ),
        "missing_field",
        "a.visibleWhen.equals",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            a: {
              type: "string",
              label: "A",
              default: "",
              visibleWhen: { field: "b", equals: true, extra: 1 },
            },
            b: { type: "boolean", label: "B", default: true },
          }),
        ),
        "unknown_field",
        "a.visibleWhen.extra",
      ),
    ).toBe(true);
    expect(
      hasIssue(
        issuesOf(
          parseSettingsSchema({
            a: { type: "string", label: "A", default: "", visibleWhen: true },
          }),
        ),
        "invalid_type",
        "a.visibleWhen",
      ),
    ).toBe(true);
  });

  it("rejects self-references and cycles of any length", () => {
    const selfIssues = issuesOf(
      parseSettingsSchema({
        a: {
          type: "boolean",
          label: "A",
          default: true,
          visibleWhen: { field: "a", equals: true },
        },
      }),
    );
    expect(hasIssue(selfIssues, "invalid_value", "a.visibleWhen.field")).toBe(true);

    const cycleIssues = issuesOf(
      parseSettingsSchema({
        a: {
          type: "boolean",
          label: "A",
          default: true,
          visibleWhen: { field: "b", equals: true },
        },
        b: {
          type: "boolean",
          label: "B",
          default: true,
          visibleWhen: { field: "c", equals: true },
        },
        c: {
          type: "boolean",
          label: "C",
          default: true,
          visibleWhen: { field: "a", equals: true },
        },
        free: { type: "boolean", label: "F", default: true },
      }),
    );
    expect(hasIssue(cycleIssues, "invalid_value", "a.visibleWhen.field")).toBe(true);
    expect(hasIssue(cycleIssues, "invalid_value", "b.visibleWhen.field")).toBe(true);
    expect(hasIssue(cycleIssues, "invalid_value", "c.visibleWhen.field")).toBe(true);
    expect(hasIssue(cycleIssues, "invalid_value", "free.visibleWhen.field")).toBe(false);
  });
});

describe("settings schema boundaries", () => {
  it("does not return invalid defaults even when the schema type was widened", () => {
    const bad = {
      mode: {
        type: "select" as const,
        label: "Mode",
        default: "other",
        options: [{ value: "a", label: "A" }],
      },
    };
    expect(() => createDefaultSettings(bad)).toThrow(TypeError);
    expect(hasIssue(issuesOf(resolveSettings(bad, {})), "invalid_value", "mode.default")).toBe(
      true,
    );
    const invalidRange = {
      size: { type: "range" as const, label: "Size", min: 1, max: 5, default: 10 },
    };
    expect(() => createDefaultSettings(invalidRange)).toThrow(TypeError);
    expect(resolveSettings(invalidRange, {}).success).toBe(false);
  });

  it("copies only the value that was actually validated", () => {
    let reads = 0;
    const input = {
      count: {
        type: "number",
        label: "Count",
        get default() {
          return ++reads === 1 ? 3 : () => 4;
        },
      },
    };
    const parsed = parseSettingsSchema(input);
    expect(reads).toBe(1);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.value.count?.default).toBe(3);
    expect(parseSettingsSchema(JSON.parse(JSON.stringify(parsed.value)))).toEqual(parsed);
  });

  it("rejects extra keys on the options array that can change serialization", () => {
    const options = Object.assign([{ value: "a", label: "A" }], { toJSON: () => [] });
    const result = parseSettingsSchema({
      f: { type: "select", label: "F", options, default: "a" },
    });
    expect(hasIssue(issuesOf(result), "unknown_field", "f.options")).toBe(true);
  });

  it("handles long shared tails and reports only actual cycle members", () => {
    const chain = Object.fromEntries(
      Array.from({ length: 1000 }, (_, i) => [
        "k" + i,
        {
          type: "boolean",
          label: "Flag",
          default: true,
          visibleWhen: { field: "k" + (i + 1), equals: true },
        },
      ]),
    );
    const end = { type: "boolean", label: "End", default: true };
    expect(parseSettingsSchema({ ...chain, k1000: end }).success).toBe(true);
    const cyclic = parseSettingsSchema({
      ...chain,
      k1000: { ...end, visibleWhen: { field: "k999", equals: false } },
    });
    expect(issuesOf(cyclic).map((i) => i.path)).toEqual([
      "k999.visibleWhen.field",
      "k1000.visibleWhen.field",
    ]);
  });
});
