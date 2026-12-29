/**
 * Declarative settings schema for built-in widget types (MC-003B, D5).
 *
 * One serializable description is the source for TypeScript inference
 * (`InferSettings`), default values (`createDefaultSettings`), form
 * validation (`parseSettingsSchema`) and in-memory resolution of stored
 * values (`resolveSettings`). Pure and browser-safe: no DOM, Node API,
 * framework or server parser dependencies.
 *
 * `resolveSettings` returns a projection containing only known fields. That
 * projection must never be written back over the stored `settings` object:
 * unknown keys (including future keys and an own `__proto__` from JSON) stay
 * in the original document, which remains untouched and unvalidated here.
 */

export type SettingFieldType =
  "boolean" | "string" | "textarea" | "number" | "range" | "select" | "color";

export interface SettingOption<TOptionValue extends string = string> {
  value: TOptionValue;
  label: string;
}

export interface SettingVisibleWhen {
  field: string;
  equals: boolean | string | number;
}

interface SettingFieldBase {
  label: string;
  group?: string;
  visibleWhen?: SettingVisibleWhen;
}

export interface BooleanSettingField extends SettingFieldBase {
  type: "boolean";
  default: boolean;
}

export interface StringSettingField extends SettingFieldBase {
  type: "string";
  default: string;
}

export interface TextareaSettingField extends SettingFieldBase {
  type: "textarea";
  default: string;
}

export interface NumberSettingField extends SettingFieldBase {
  type: "number";
  default: number;
  min?: number;
  max?: number;
  step?: number;
}

export interface RangeSettingField extends SettingFieldBase {
  type: "range";
  default: number;
  min: number;
  max: number;
  step?: number;
}

export interface SelectSettingField<TOptionValue extends string = string> extends SettingFieldBase {
  type: "select";
  default: TOptionValue;
  options: readonly SettingOption<TOptionValue>[];
}

export interface ColorSettingField extends SettingFieldBase {
  type: "color";
  default: string;
}

export type SettingField =
  | BooleanSettingField
  | StringSettingField
  | TextareaSettingField
  | NumberSettingField
  | RangeSettingField
  | SelectSettingField
  | ColorSettingField;

/** A flat, ordered map of field name to descriptor. An empty schema is `{}`. */
export type SettingsSchema = Record<string, SettingField>;

/** The value type of one field descriptor; `select` narrows to its option values. */
export type SettingValue<TField> = TField extends { readonly type: "boolean" }
  ? boolean
  : TField extends {
        readonly type: "select";
        readonly options: readonly { readonly value: infer TValue }[];
      }
    ? Extract<TValue, string>
    : TField extends { readonly type: "string" | "textarea" | "color" }
      ? string
      : TField extends { readonly type: "number" | "range" }
        ? number
        : unknown;

/** Settings value type derived from a schema: exactly its fields, all required and writable. */
export type InferSettings<TSchema extends SettingsSchema> = {
  -readonly [K in keyof TSchema]: SettingValue<TSchema[K]>;
};

// Infer the schema first, then check only the select defaults against their own options.
type CheckSelectDefaults<S extends SettingsSchema> = {
  [
    K in keyof S as S[K] extends SelectSettingField
      ? S[K]["default"] extends SettingValue<S[K]>
        ? never
        : K
      : never
  ]: never;
};

/**
 * Declares a settings schema, preserving literal types and field order.
 * The result is plain serializable data; runtime validation of an
 * `unknown` description is available separately via `parseSettingsSchema`.
 */
export function defineSettings<const TSchema extends SettingsSchema>(
  schema: TSchema & NoInfer<CheckSelectDefaults<TSchema>>,
): TSchema {
  return schema;
}

export type SettingsSchemaIssueCode =
  "missing_field" | "unknown_field" | "invalid_type" | "invalid_value" | "unknown_reference";

export interface SettingsSchemaIssue {
  code: SettingsSchemaIssueCode;
  path: string;
  message: string;
}

export type ParseSettingsSchemaResult =
  { success: true; value: SettingsSchema } | { success: false; issues: SettingsSchemaIssue[] };

export type ResolveSettingsResult<TSchema extends SettingsSchema> =
  | { success: true; value: InferSettings<TSchema> }
  | { success: false; issues: SettingsSchemaIssue[] };

type RecordValue = { [key: string]: unknown };
type Issues = SettingsSchemaIssue[];

const FIELD_TYPES: readonly SettingFieldType[] = [
  "boolean",
  "string",
  "textarea",
  "number",
  "range",
  "select",
  "color",
];

const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9][0-9]*)$/;

interface ValueConstraints {
  type: SettingFieldType;
  min?: number;
  max?: number;
  optionValues?: readonly string[];
}

interface FieldInfo {
  name: string;
  type?: SettingFieldType;
  descriptor?: SettingField;
  descriptorValid: boolean;
  optionValues?: readonly string[];
  min?: number;
  max?: number;
  visibleWhen?: SettingVisibleWhen;
}

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

/** Defines an own data property without ever mutating the prototype (`__proto__` included). */
function setOwn(target: RecordValue, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function issue(issues: Issues, code: SettingsSchemaIssueCode, path: string, message: string): void {
  issues.push({ code, path, message });
}

function isArrayIndexKey(key: string): boolean {
  return ARRAY_INDEX_PATTERN.test(key) && Number(key) <= 4294967294;
}

function isValidColor(value: string): boolean {
  return value === "transparent" || COLOR_PATTERN.test(value);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function asNonBlankString(value: unknown, path: string, issues: Issues): string | undefined {
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path, "Expected a string");
    return undefined;
  }
  if (value.trim() === "") {
    issue(issues, "invalid_value", path, "Must not be empty or whitespace-only");
    return undefined;
  }
  return value;
}

function asFiniteNumber(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path, "Expected a number");
    return undefined;
  }
  if (!Number.isFinite(value)) {
    issue(issues, "invalid_value", path, "Expected a finite number");
    return undefined;
  }
  return normalizeZero(value);
}

/**
 * Validates one setting value against its field rules. No coercion and no
 * step rounding: for MVP, `step` only constrains the control, so numeric
 * admissibility is decided by type and range alone.
 */
function validateSettingValue(
  constraints: ValueConstraints,
  value: unknown,
  path: string,
  issues: Issues,
): boolean {
  switch (constraints.type) {
    case "boolean":
      if (typeof value !== "boolean") {
        issue(issues, "invalid_type", path, "Expected a boolean");
        return false;
      }
      return true;
    case "string":
    case "textarea":
      if (typeof value !== "string") {
        issue(issues, "invalid_type", path, "Expected a string");
        return false;
      }
      return true;
    case "number":
    case "range": {
      if (typeof value !== "number") {
        issue(issues, "invalid_type", path, "Expected a number");
        return false;
      }
      if (!Number.isFinite(value)) {
        issue(issues, "invalid_value", path, "Expected a finite number");
        return false;
      }
      if (constraints.min !== undefined && value < constraints.min) {
        issue(issues, "invalid_value", path, "Value is below the minimum");
        return false;
      }
      if (constraints.max !== undefined && value > constraints.max) {
        issue(issues, "invalid_value", path, "Value is above the maximum");
        return false;
      }
      return true;
    }
    case "select":
      if (typeof value !== "string") {
        issue(issues, "invalid_type", path, "Expected a string");
        return false;
      }
      if (constraints.optionValues !== undefined && !constraints.optionValues.includes(value)) {
        issue(issues, "invalid_value", path, "Value is not one of the options");
        return false;
      }
      return true;
    case "color":
      if (typeof value !== "string") {
        issue(issues, "invalid_type", path, "Expected a string");
        return false;
      }
      if (!isValidColor(value)) {
        issue(
          issues,
          "invalid_value",
          path,
          "Expected a color in #RRGGBB, #RRGGBBAA or transparent",
        );
        return false;
      }
      return true;
  }
}

function checkDescriptorKeys(
  obj: RecordValue,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key === "symbol") {
      issue(issues, "unknown_field", path, "Unexpected symbol key");
    } else if (!allowed.includes(key)) {
      issue(issues, "unknown_field", `${path}.${key}`, "Unknown field");
    }
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) {
      issue(issues, "missing_field", `${path}.${key}`, "Missing required field");
    }
  }
}

function parseOptions(value: unknown, path: string, issues: Issues): SettingOption[] | undefined {
  if (!Array.isArray(value)) {
    issue(issues, "invalid_type", path, "Expected an array");
    return undefined;
  }
  const length = value.length;
  if (
    Reflect.ownKeys(value).some(
      (key) => typeof key !== "string" || (key !== "length" && !isArrayIndexKey(key)),
    )
  ) {
    issue(issues, "unknown_field", path, "Unexpected property on options array");
    return undefined;
  }
  if (length === 0) {
    issue(issues, "invalid_value", path, "Options must not be empty");
    return undefined;
  }
  const options: SettingOption[] = [];
  const seen = new Set<string>();
  let ok = true;
  for (let i = 0; i < length; i++) {
    const optionPath = `${path}[${i}]`;
    if (!hasOwn(value, String(i))) {
      issue(issues, "invalid_value", optionPath, "Array must not contain holes");
      return undefined;
    }
    const raw: unknown = value[i];
    if (!isPlainObject(raw)) {
      issue(issues, "invalid_type", optionPath, "Expected an object");
      ok = false;
      continue;
    }
    checkDescriptorKeys(raw, ["value", "label"], ["value", "label"], optionPath, issues);
    let optionValue: string | undefined;
    if (hasOwn(raw, "value")) {
      const rawValue = raw.value;
      if (typeof rawValue !== "string") {
        issue(issues, "invalid_type", `${optionPath}.value`, "Expected a string");
      } else if (seen.has(rawValue)) {
        issue(issues, "invalid_value", `${optionPath}.value`, "Option values must be unique");
      } else {
        seen.add(rawValue);
        optionValue = rawValue;
      }
    }
    const label = hasOwn(raw, "label")
      ? asNonBlankString(raw.label, `${optionPath}.label`, issues)
      : undefined;
    if (optionValue === undefined || label === undefined) {
      ok = false;
      continue;
    }
    options.push({ value: optionValue, label });
  }
  return ok ? options : undefined;
}

function parseVisibleWhen(
  value: unknown,
  path: string,
  issues: Issues,
): SettingVisibleWhen | undefined {
  if (!isPlainObject(value)) {
    issue(issues, "invalid_type", path, "Expected an object");
    return undefined;
  }
  checkDescriptorKeys(value, ["field", "equals"], ["field", "equals"], path, issues);
  let field: string | undefined;
  if (hasOwn(value, "field")) {
    const rawField = value.field;
    if (typeof rawField !== "string") {
      issue(issues, "invalid_type", `${path}.field`, "Expected a string");
    } else if (rawField === "") {
      issue(issues, "invalid_value", `${path}.field`, "Must not be empty");
    } else {
      field = rawField;
    }
  }
  if (field === undefined || !hasOwn(value, "equals")) return undefined;
  const equals = value.equals;
  return {
    field,
    equals:
      typeof equals === "number" ? normalizeZero(equals) : (equals as SettingVisibleWhen["equals"]),
  };
}

function parseField(name: string, input: unknown, issues: Issues): FieldInfo {
  const info: FieldInfo = { name, descriptorValid: false };
  const path = name;
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", path, "Expected an object");
    return info;
  }
  // Snapshot own properties once so accessors cannot change a value between checks and copying.
  const raw: RecordValue = Object.fromEntries(
    Reflect.ownKeys(input).map((key) => [key, Reflect.get(input, key)]),
  );
  const startIssues = issues.length;

  let type: SettingFieldType | undefined;
  if (hasOwn(raw, "type")) {
    const rawType = raw.type;
    if (typeof rawType !== "string") {
      issue(issues, "invalid_type", `${path}.type`, "Expected a string");
    } else if (!(FIELD_TYPES as readonly string[]).includes(rawType)) {
      issue(issues, "invalid_value", `${path}.type`, "Unsupported field type");
    } else {
      type = rawType as SettingFieldType;
      info.type = type;
    }
  }

  const typeSpecific: Record<string, string[]> = {
    number: ["min", "max", "step"],
    range: ["min", "max", "step"],
    select: ["options"],
  };
  const allowed = [
    "type",
    "label",
    "default",
    "group",
    "visibleWhen",
    ...(type ? (typeSpecific[type] ?? []) : []),
  ];
  const required = ["type", "label", "default"];
  if (type === "range") required.push("min", "max");
  if (type === "select") required.push("options");
  checkDescriptorKeys(raw, allowed, required, path, issues);

  const label = hasOwn(raw, "label")
    ? asNonBlankString(raw.label, `${path}.label`, issues)
    : undefined;
  const group = hasOwn(raw, "group")
    ? asNonBlankString(raw.group, `${path}.group`, issues)
    : undefined;
  const visibleWhen = hasOwn(raw, "visibleWhen")
    ? parseVisibleWhen(raw.visibleWhen, `${path}.visibleWhen`, issues)
    : undefined;
  if (visibleWhen !== undefined) info.visibleWhen = visibleWhen;

  let options: SettingOption[] | undefined;
  let min: number | undefined;
  let max: number | undefined;
  let step: number | undefined;
  let boundsConsistent = true;

  if (type === "select" && hasOwn(raw, "options")) {
    options = parseOptions(raw.options, `${path}.options`, issues);
    if (options !== undefined) info.optionValues = options.map((option) => option.value);
  }
  if (type === "number" || type === "range") {
    if (hasOwn(raw, "min")) {
      min = asFiniteNumber(raw.min, `${path}.min`, issues);
      if (min !== undefined) info.min = min;
    }
    if (hasOwn(raw, "max")) {
      max = asFiniteNumber(raw.max, `${path}.max`, issues);
      if (max !== undefined) info.max = max;
    }
    if (type === "range" && min !== undefined && max !== undefined && !(min < max)) {
      issue(issues, "invalid_value", `${path}.min`, "Minimum must be less than maximum");
      boundsConsistent = false;
    }
    if (type === "number" && min !== undefined && max !== undefined && min > max) {
      issue(issues, "invalid_value", `${path}.min`, "Minimum must not exceed maximum");
      boundsConsistent = false;
    }
    if (hasOwn(raw, "step")) {
      const parsedStep = asFiniteNumber(raw.step, `${path}.step`, issues);
      if (parsedStep !== undefined) {
        if (parsedStep <= 0) {
          issue(issues, "invalid_value", `${path}.step`, "Step must be positive");
        } else {
          step = parsedStep;
        }
      }
    }
  }

  let defaultValue: boolean | string | number | undefined;
  if (hasOwn(raw, "default") && type !== undefined) {
    const constraints: ValueConstraints = { type };
    if (type === "number" || type === "range") {
      if (min !== undefined) constraints.min = min;
      if (max !== undefined) constraints.max = max;
    }
    if (type === "select" && options !== undefined) {
      constraints.optionValues = options.map((option) => option.value);
    }
    // The default is checked with the same rules as a value, but only
    // against constraints that are themselves valid.
    const skipRange = !boundsConsistent;
    const rangeFree: ValueConstraints = skipRange ? { type } : constraints;
    if (validateSettingValue(rangeFree, raw.default, `${path}.default`, issues)) {
      defaultValue =
        typeof raw.default === "number"
          ? normalizeZero(raw.default)
          : (raw.default as boolean | string);
    }
  }

  info.descriptorValid =
    issues.length === startIssues && type !== undefined && defaultValue !== undefined;
  if (!info.descriptorValid) return info;

  const base: SettingFieldBase = {
    label: label as string,
    ...(group !== undefined ? { group } : {}),
    ...(visibleWhen !== undefined ? { visibleWhen } : {}),
  };
  switch (type) {
    case "boolean":
      info.descriptor = { ...base, type, default: defaultValue as boolean };
      break;
    case "string":
      info.descriptor = { ...base, type, default: defaultValue as string };
      break;
    case "textarea":
      info.descriptor = { ...base, type, default: defaultValue as string };
      break;
    case "color":
      info.descriptor = { ...base, type, default: defaultValue as string };
      break;
    case "number":
      info.descriptor = {
        ...base,
        type,
        default: defaultValue as number,
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
      };
      break;
    case "range":
      info.descriptor = {
        ...base,
        type,
        default: defaultValue as number,
        min: min as number,
        max: max as number,
        ...(step !== undefined ? { step } : {}),
      };
      break;
    case "select":
      info.descriptor = {
        ...base,
        type,
        default: defaultValue as string,
        options: options as SettingOption[],
      };
      break;
  }
  return info;
}

function checkVisibleWhenReferences(infos: FieldInfo[], issues: Issues): void {
  const byName = new Map<string, FieldInfo>();
  for (const info of infos) byName.set(info.name, info);

  for (const info of infos) {
    const visibleWhen = info.visibleWhen;
    if (visibleWhen === undefined) continue;
    const fieldPath = `${info.name}.visibleWhen.field`;
    if (visibleWhen.field === info.name) {
      issue(issues, "invalid_value", fieldPath, "A field must not depend on itself");
      continue;
    }
    const target = byName.get(visibleWhen.field);
    if (target === undefined) {
      issue(issues, "unknown_reference", fieldPath, "Referenced field does not exist");
      continue;
    }
    if (target.descriptorValid && target.type !== undefined) {
      const constraints: ValueConstraints = { type: target.type };
      if (target.min !== undefined) constraints.min = target.min;
      if (target.max !== undefined) constraints.max = target.max;
      if (target.optionValues !== undefined) constraints.optionValues = target.optionValues;
      validateSettingValue(
        constraints,
        visibleWhen.equals,
        `${info.name}.visibleWhen.equals`,
        issues,
      );
    }
  }

  // Cycle detection over field -> visibleWhen.field edges (self-loops excluded above).
  const edges = new Map<string, string>();
  for (const info of infos) {
    const visibleWhen = info.visibleWhen;
    if (
      visibleWhen !== undefined &&
      visibleWhen.field !== info.name &&
      byName.has(visibleWhen.field)
    ) {
      edges.set(info.name, visibleWhen.field);
    }
  }
  const cyclic = new Set<string>();
  const visited = new Set<string>();
  for (const start of edges.keys()) {
    if (visited.has(start)) continue;
    const trail: string[] = [];
    const seenAt = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && edges.has(current)) {
      const seenIndex = seenAt.get(current);
      if (seenIndex !== undefined) {
        for (let i = seenIndex; i < trail.length; i++) {
          const node = trail[i];
          if (node !== undefined) cyclic.add(node);
        }
        break;
      }
      if (visited.has(current)) break;
      visited.add(current);
      seenAt.set(current, trail.length);
      trail.push(current);
      current = edges.get(current);
    }
  }
  for (const info of infos) {
    if (cyclic.has(info.name)) {
      issue(
        issues,
        "invalid_value",
        `${info.name}.visibleWhen.field`,
        "Cyclic visibility dependency",
      );
    }
  }
}

function parseSchema(input: unknown): ParseSettingsSchemaResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    return {
      success: false,
      issues: [{ code: "invalid_type", path: "$", message: "Expected an object" }],
    };
  }

  const fieldNames: string[] = [];
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key === "symbol") {
      issue(issues, "unknown_field", "$", "Unexpected symbol key");
    } else if (key === "") {
      issue(issues, "invalid_value", "$", "Field name must not be empty");
    } else if (isArrayIndexKey(key)) {
      issue(issues, "invalid_value", key, "Field name must not be an array index");
    } else {
      fieldNames.push(key);
    }
  }

  const infos: FieldInfo[] = [];
  for (const key of fieldNames) {
    infos.push(parseField(key, input[key], issues));
  }

  if (issues.length === 0) {
    checkVisibleWhenReferences(infos, issues);
  } else {
    // References are still checked when the graph itself is readable, so a
    // schema does not hide a broken dependency behind another error.
    const readable = infos.filter((info) => info.visibleWhen !== undefined);
    if (
      readable.length > 0 &&
      infos.every((info) => info.type !== undefined || info.visibleWhen === undefined)
    ) {
      checkVisibleWhenReferences(infos, issues);
    }
  }

  if (issues.length > 0) {
    return { success: false, issues };
  }

  const schema: RecordValue = {};
  for (const info of infos) {
    setOwn(schema, info.name, info.descriptor as unknown);
  }
  return { success: true, value: schema as SettingsSchema };
}

/**
 * Strictly validates an `unknown` settings schema description and returns an
 * independent snapshot. Accessor/proxy read failures become a safe
 * `invalid_value` issue at `$` without leaking exception text.
 */
export function parseSettingsSchema(input: unknown): ParseSettingsSchemaResult {
  try {
    return parseSchema(input);
  } catch {
    return {
      success: false,
      issues: [{ code: "invalid_value", path: "$", message: "Cannot read settings schema" }],
    };
  }
}

/**
 * Builds a fresh defaults object for a new instance. Throws TypeError on
 * invalid author metadata. Use parseSettingsSchema for structured diagnostics.
 */
export function createDefaultSettings<TSchema extends SettingsSchema>(
  schema: TSchema,
): InferSettings<TSchema> {
  const result = resolveSettings(schema, {});
  if (!result.success) throw new TypeError("Invalid widget settings schema");
  return result.value;
}

function resolveSettingsInner<TSchema extends SettingsSchema>(
  source: TSchema,
  input: unknown,
): ResolveSettingsResult<TSchema> {
  const parsed = parseSettingsSchema(source);
  if (!parsed.success) return parsed;
  const schema = parsed.value;
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    return {
      success: false,
      issues: [{ code: "invalid_type", path: "$", message: "Expected a settings object" }],
    };
  }

  const values: RecordValue = {};
  for (const key of Object.keys(schema)) {
    const field = schema[key] as SettingField;
    if (!hasOwn(input, key)) {
      // Absent known fields fall back to their default in memory only;
      // the stored document is never rewritten by this function.
      setOwn(values, key, field.default);
      continue;
    }
    const constraints: ValueConstraints = {
      type: field.type,
      ...(field.type === "number" || field.type === "range"
        ? {
            ...("min" in field && field.min !== undefined ? { min: field.min } : {}),
            ...("max" in field && field.max !== undefined ? { max: field.max } : {}),
          }
        : {}),
      ...(field.type === "select"
        ? { optionValues: field.options.map((option) => option.value) }
        : {}),
    };
    const raw = input[key];
    if (validateSettingValue(constraints, raw, key, issues)) {
      setOwn(values, key, typeof raw === "number" ? normalizeZero(raw) : raw);
    }
  }

  if (issues.length > 0) {
    return { success: false, issues };
  }
  return { success: true, value: values as InferSettings<TSchema> };
}

/**
 * Validates stored setting values against a schema and returns an in-memory
 * snapshot of the known fields only (absent fields take their default).
 *
 * Unknown keys in `input` are allowed and ignored: the original stored
 * `settings` object stays complete and unchanged. This projection must
 * therefore never be written back over the stored `settings`.
 */
export function resolveSettings<TSchema extends SettingsSchema>(
  schema: TSchema,
  input: unknown,
): ResolveSettingsResult<TSchema> {
  try {
    return resolveSettingsInner(schema, input);
  } catch {
    return {
      success: false,
      issues: [{ code: "invalid_value", path: "$", message: "Cannot read settings" }],
    };
  }
}

/**
 * Whether a field is currently visible. A field without `visibleWhen` is
 * always visible; otherwise the referenced field's current value must be
 * strictly equal to `equals`. Hiding never clears the referenced value.
 */
export function isSettingVisible<TSchema extends SettingsSchema>(
  schema: TSchema,
  field: string,
  values: Record<string, unknown>,
): boolean {
  if (!hasOwn(schema, field)) return true;
  const descriptor = schema[field] as SettingField;
  const visibleWhen = descriptor.visibleWhen;
  if (visibleWhen === undefined) return true;
  const current: unknown = hasOwn(values, visibleWhen.field)
    ? values[visibleWhen.field]
    : undefined;
  return current === visibleWhen.equals;
}
