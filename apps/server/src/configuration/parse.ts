import {
  CONFIGURATION_SCHEMA_VERSION,
  type DeviceDateFormat,
  type DisplayRotation,
  type HourFormat,
  type JsonValue,
  type LayoutOrientation,
  type MiroliConfiguration,
  type MiroliConfigurationV1,
  type PageAutoRotationConfiguration,
  type PageConfiguration,
  type PageRotationConfiguration,
  type WidgetInstance,
  type WidgetInstanceV1,
  type WidgetLayout,
  type WidgetLayoutV1,
  type WidgetStyle,
} from "@miroli/shared";
import type { ConfigurationValidationIssue } from "./errors.js";

export type ParseConfigurationResult =
  | { success: true; value: MiroliConfiguration }
  | { success: false; issues: ConfigurationValidationIssue[] };

export type ParseConfigurationV1Result =
  | { success: true; value: MiroliConfigurationV1 }
  | { success: false; issues: ConfigurationValidationIssue[] };

type ParseVersionResult =
  | { success: true; value: MiroliConfiguration | MiroliConfigurationV1 }
  | { success: false; issues: ConfigurationValidationIssue[] };

export const MIN_ROTATION_INTERVAL_SECONDS = 5;
export const MAX_ROTATION_INTERVAL_SECONDS = 86_400;

const HOUR_FORMATS: readonly HourFormat[] = ["12", "24"];
const DATE_FORMATS: readonly DeviceDateFormat[] = [
  "inherit",
  "long",
  "short",
  "dot",
  "dash",
  "slash",
];

/** Style defaults from the canonical v1 example; applied only to omitted style fields. */
export const DEFAULT_WIDGET_STYLE: WidgetStyle = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  borderColor: "#FFFFFF",
  padding: 0,
  rotation: 0,
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR_PATTERN = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;
const ROTATIONS: readonly number[] = [0, 90, 180, 270];
const ORIENTATIONS: readonly LayoutOrientation[] = ["portrait", "landscape"];

/** Maximum container (object/array) nesting depth inside widget settings. */
export const MAX_SETTINGS_DEPTH = 128;

type RecordValue = { [key: string]: unknown };
type Issues = ConfigurationValidationIssue[];

/**
 * Accepts only plain JSON objects (Object.prototype or null prototype).
 * Dates, Maps, Sets and arbitrary class instances are not JSON data.
 */
function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

function normalizeUuid(value: string | undefined): string | undefined {
  return value !== undefined && UUID_PATTERN.test(value) ? value.toLowerCase() : value;
}

function issue(
  issues: Issues,
  code: ConfigurationValidationIssue["code"],
  path: string,
  message: string,
): void {
  issues.push({ code, path, message });
}

function childPath(base: string, key: string): string {
  return base === "$" ? key : `${base}.${key}`;
}

function checkKeys(
  obj: RecordValue,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      issue(issues, "unknown_field", childPath(path, key), `Unknown field "${key}"`);
    }
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) {
      issue(issues, "missing_field", childPath(path, key), `Missing required field "${key}"`);
    }
  }
}

function asRecord(value: unknown, path: string, issues: Issues): RecordValue | undefined {
  if (!isPlainObject(value)) {
    issue(issues, "invalid_type", path, "Expected an object");
    return undefined;
  }
  return value;
}

function asString(value: unknown, path: string, issues: Issues): string | undefined {
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path, "Expected a string");
    return undefined;
  }
  return value;
}

function asNonBlankString(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  if (str.trim() === "") {
    issue(issues, "invalid_value", path, "Must not be empty or whitespace-only");
    return undefined;
  }
  return str;
}

function asBoolean(value: unknown, path: string, issues: Issues): boolean | undefined {
  if (typeof value !== "boolean") {
    issue(issues, "invalid_type", path, "Expected a boolean");
    return undefined;
  }
  return value;
}

// JSON writes -0 as 0. Keep comparisons and recovery diagnostics consistent with disk.
function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function asFiniteNumber(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issue(issues, "invalid_value", path, "Expected a finite number");
    return undefined;
  }
  return normalizeZero(value);
}

function asPositiveSafeInt(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    issue(issues, "invalid_value", path, "Expected a positive safe integer");
    return undefined;
  }
  return value;
}

function asRotationInterval(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    issue(issues, "invalid_value", path, "Expected a whole number of seconds");
    return undefined;
  }
  if (value < MIN_ROTATION_INTERVAL_SECONDS || value > MAX_ROTATION_INTERVAL_SECONDS) {
    issue(
      issues,
      "invalid_value",
      path,
      `Interval must be between ${MIN_ROTATION_INTERVAL_SECONDS} and ${MAX_ROTATION_INTERVAL_SECONDS} seconds`,
    );
    return undefined;
  }
  return value;
}

function parsePageRotation(
  value: unknown,
  path: string,
  issues: Issues,
): PageRotationConfiguration | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const fields = ["enabled", "intervalSeconds"];
  checkKeys(obj, fields, fields, path, issues);
  const enabled = hasOwn(obj, "enabled")
    ? asBoolean(obj.enabled, childPath(path, "enabled"), issues)
    : undefined;
  const intervalSeconds = hasOwn(obj, "intervalSeconds")
    ? asRotationInterval(obj.intervalSeconds, childPath(path, "intervalSeconds"), issues)
    : undefined;
  if (enabled === undefined || intervalSeconds === undefined) return undefined;
  return { enabled, intervalSeconds };
}

function parsePageAutoRotation(
  value: unknown,
  path: string,
  issues: Issues,
): PageAutoRotationConfiguration | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const fields = ["enabled", "intervalSeconds"];
  checkKeys(obj, fields, fields, path, issues);
  const enabled = hasOwn(obj, "enabled")
    ? asBoolean(obj.enabled, childPath(path, "enabled"), issues)
    : undefined;
  let intervalSeconds: number | null | undefined;
  if (hasOwn(obj, "intervalSeconds")) {
    intervalSeconds =
      obj.intervalSeconds === null
        ? null
        : asRotationInterval(obj.intervalSeconds, childPath(path, "intervalSeconds"), issues);
  }
  if (enabled === undefined || intervalSeconds === undefined) return undefined;
  return { enabled, intervalSeconds };
}

function isValidColor(value: string): boolean {
  return value === "transparent" || COLOR_PATTERN.test(value);
}

function asColor(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  if (!isValidColor(str)) {
    issue(issues, "invalid_value", path, 'Expected "#RRGGBB", "#RRGGBBAA" or "transparent"');
    return undefined;
  }
  return str;
}

function isValidLanguageTag(value: string): boolean {
  if (value.trim() !== value || value === "") return false;
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}

function isValidTimeZone(value: string): boolean {
  if (value.trim() !== value || value === "") return false;
  try {
    // Intl accepts numeric UTC offsets in several spellings, including the
    // Unicode minus U+2212 which a prefix check on the raw string misses.
    // Checking the normalized zone rejects every offset form while keeping
    // named IANA identifiers ("Europe/Moscow", "UTC", "Etc/GMT+3", ...).
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    return !/^[+-]/.test(zone);
  } catch {
    return false;
  }
}

function parseJsonValue(
  value: unknown,
  path: string,
  issues: Issues,
  ancestors: Set<object>,
  depth: number,
): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      issue(issues, "invalid_value", path, "Settings numbers must be finite");
      return undefined;
    }
    return normalizeZero(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path, "Settings must not contain cycles");
      return undefined;
    }
    if (depth > MAX_SETTINGS_DEPTH) {
      issue(
        issues,
        "invalid_value",
        path,
        `Settings exceed maximum nesting depth of ${MAX_SETTINGS_DEPTH}`,
      );
      return undefined;
    }
    ancestors.add(value);
    const out: JsonValue[] = [];
    let ok = true;
    for (let i = 0; i < value.length; i++) {
      if (!hasOwn(value, String(i))) {
        issue(issues, "invalid_value", `${path}[${i}]`, "Settings arrays must not contain holes");
        ok = false;
        continue;
      }
      const item = parseJsonValue(value[i], `${path}[${i}]`, issues, ancestors, depth + 1);
      if (item === undefined) ok = false;
      else out.push(item);
    }
    ancestors.delete(value);
    return ok ? out : undefined;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path, "Settings must not contain cycles");
      return undefined;
    }
    if (depth > MAX_SETTINGS_DEPTH) {
      issue(
        issues,
        "invalid_value",
        path,
        `Settings exceed maximum nesting depth of ${MAX_SETTINGS_DEPTH}`,
      );
      return undefined;
    }
    ancestors.add(value);
    // Object.fromEntries defines own properties, so keys like "__proto__"
    // are preserved as data instead of mutating the prototype.
    const entries: [string, JsonValue][] = [];
    let ok = true;
    for (const [key, entry] of Object.entries(value)) {
      const parsed = parseJsonValue(entry, childPath(path, key), issues, ancestors, depth + 1);
      if (parsed === undefined) ok = false;
      else entries.push([key, parsed]);
    }
    ancestors.delete(value);
    return ok ? Object.fromEntries(entries) : undefined;
  }
  issue(issues, "invalid_type", path, "Settings values must be JSON-compatible");
  return undefined;
}

function parseStyle(value: unknown, path: string, issues: Issues): WidgetStyle | undefined {
  if (value === undefined) return { ...DEFAULT_WIDGET_STYLE };
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const allowed = Object.keys(DEFAULT_WIDGET_STYLE);
  checkKeys(obj, allowed, [], path, issues);

  const style: WidgetStyle = { ...DEFAULT_WIDGET_STYLE };
  if (hasOwn(obj, "opacity")) {
    const opacity = asFiniteNumber(obj.opacity, childPath(path, "opacity"), issues);
    if (opacity !== undefined) {
      if (opacity < 0 || opacity > 1) {
        issue(
          issues,
          "invalid_value",
          childPath(path, "opacity"),
          "Opacity must be between 0 and 1",
        );
      } else {
        style.opacity = opacity;
      }
    }
  }
  if (hasOwn(obj, "backgroundColor")) {
    const color = asColor(obj.backgroundColor, childPath(path, "backgroundColor"), issues);
    if (color !== undefined) style.backgroundColor = color;
  }
  if (hasOwn(obj, "borderColor")) {
    const color = asColor(obj.borderColor, childPath(path, "borderColor"), issues);
    if (color !== undefined) style.borderColor = color;
  }
  for (const key of ["borderRadius", "borderWidth", "padding"] as const) {
    if (hasOwn(obj, key)) {
      const num = asFiniteNumber(obj[key], childPath(path, key), issues);
      if (num !== undefined) {
        if (num < 0) {
          issue(issues, "invalid_value", childPath(path, key), "Must be non-negative");
        } else {
          style[key] = num;
        }
      }
    }
  }
  if (hasOwn(obj, "rotation")) {
    const num = asFiniteNumber(obj.rotation, childPath(path, "rotation"), issues);
    if (num !== undefined) style.rotation = num;
  }
  return style;
}

function parseLayout(
  value: unknown,
  path: string,
  issues: Issues,
  version: 1 | 2,
): (WidgetLayout | WidgetLayoutV1) | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const fields =
    version === 2
      ? ["x", "y", "width", "height", "zIndex", "locked", "source"]
      : ["x", "y", "width", "height", "zIndex", "locked"];
  checkKeys(obj, fields, fields, path, issues);

  const x = hasOwn(obj, "x") ? asFiniteNumber(obj.x, childPath(path, "x"), issues) : undefined;
  const y = hasOwn(obj, "y") ? asFiniteNumber(obj.y, childPath(path, "y"), issues) : undefined;
  const width = hasOwn(obj, "width")
    ? asFiniteNumber(obj.width, childPath(path, "width"), issues)
    : undefined;
  const height = hasOwn(obj, "height")
    ? asFiniteNumber(obj.height, childPath(path, "height"), issues)
    : undefined;
  if (x !== undefined && x < 0)
    issue(issues, "invalid_value", childPath(path, "x"), "Must be non-negative");
  if (y !== undefined && y < 0)
    issue(issues, "invalid_value", childPath(path, "y"), "Must be non-negative");
  if (width !== undefined && width <= 0)
    issue(issues, "invalid_value", childPath(path, "width"), "Must be positive");
  if (height !== undefined && height <= 0)
    issue(issues, "invalid_value", childPath(path, "height"), "Must be positive");

  let zIndex: number | undefined;
  if (hasOwn(obj, "zIndex")) {
    const raw = obj.zIndex;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      issue(
        issues,
        "invalid_value",
        childPath(path, "zIndex"),
        "Expected a non-negative safe integer",
      );
    } else {
      zIndex = normalizeZero(raw);
    }
  }
  const locked = hasOwn(obj, "locked")
    ? asBoolean(obj.locked, childPath(path, "locked"), issues)
    : undefined;

  let source: WidgetLayout["source"] | undefined;
  if (version === 2 && hasOwn(obj, "source")) {
    const raw = obj.source;
    if (raw === "user" || raw === "auto") source = raw;
    else issue(issues, "invalid_value", childPath(path, "source"), 'Expected "user" or "auto"');
  }

  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    zIndex === undefined ||
    locked === undefined ||
    (version === 2 && source === undefined)
  ) {
    return undefined;
  }
  return version === 2
    ? { x, y, width, height, zIndex, locked, source: source as WidgetLayout["source"] }
    : { x, y, width, height, zIndex, locked };
}

function parseLayouts(
  value: unknown,
  path: string,
  issues: Issues,
  version: 1 | 2,
):
  | MiroliConfiguration["pages"][number]["widgets"][number]["layouts"]
  | WidgetInstanceV1["layouts"]
  | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  checkKeys(obj, ORIENTATIONS, [], path, issues);
  const present = ORIENTATIONS.filter((orientation) => hasOwn(obj, orientation));
  if (present.length === 0) {
    issue(issues, "invalid_value", path, "Layouts must contain portrait, landscape, or both");
    return undefined;
  }
  const layouts: Record<string, WidgetLayout | WidgetLayoutV1> = {};
  let ok = true;
  for (const orientation of present) {
    const layout = parseLayout(obj[orientation], childPath(path, orientation), issues, version);
    if (layout === undefined) ok = false;
    else layouts[orientation] = layout;
  }
  return ok ? (layouts as WidgetInstance["layouts"]) : undefined;
}

interface WidgetParseContext {
  seenWidgetIds: Set<string>;
}

function parseWidget(
  value: unknown,
  path: string,
  issues: Issues,
  ctx: WidgetParseContext,
  version: 1 | 2,
): WidgetInstance | WidgetInstanceV1 | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const fields = [
    "id",
    "type",
    "settingsVersion",
    "name",
    "visible",
    "layouts",
    "style",
    "settings",
  ];
  checkKeys(
    obj,
    fields,
    fields.filter((f) => f !== "style"),
    path,
    issues,
  );

  let id: string | undefined;
  if (hasOwn(obj, "id")) {
    const rawId = asNonBlankString(obj.id, childPath(path, "id"), issues);
    if (rawId !== undefined) {
      if (!UUID_PATTERN.test(rawId)) {
        issue(issues, "invalid_value", childPath(path, "id"), "Expected a UUID");
      } else if (ctx.seenWidgetIds.has(rawId.toLowerCase())) {
        issue(issues, "duplicate_id", childPath(path, "id"), "Widget id is already used");
      } else {
        ctx.seenWidgetIds.add(rawId.toLowerCase());
        id = normalizeUuid(rawId);
      }
    }
  }
  const type = hasOwn(obj, "type")
    ? asNonBlankString(obj.type, childPath(path, "type"), issues)
    : undefined;
  const name = hasOwn(obj, "name")
    ? asNonBlankString(obj.name, childPath(path, "name"), issues)
    : undefined;
  const settingsVersion = hasOwn(obj, "settingsVersion")
    ? asPositiveSafeInt(obj.settingsVersion, childPath(path, "settingsVersion"), issues)
    : undefined;
  const visible = hasOwn(obj, "visible")
    ? asBoolean(obj.visible, childPath(path, "visible"), issues)
    : undefined;
  const layouts = hasOwn(obj, "layouts")
    ? parseLayouts(obj.layouts, childPath(path, "layouts"), issues, version)
    : undefined;
  const style = hasOwn(obj, "style")
    ? parseStyle(obj.style, childPath(path, "style"), issues)
    : parseStyle(undefined, childPath(path, "style"), issues);

  let settings: WidgetInstance["settings"] | undefined;
  if (hasOwn(obj, "settings")) {
    const settingsObj = asRecord(obj.settings, childPath(path, "settings"), issues);
    if (settingsObj) {
      const parsed = parseJsonValue(settingsObj, childPath(path, "settings"), issues, new Set(), 1);
      if (isPlainObject(parsed)) settings = parsed;
    }
  }

  if (
    id === undefined ||
    type === undefined ||
    name === undefined ||
    settingsVersion === undefined ||
    visible === undefined ||
    layouts === undefined ||
    style === undefined ||
    settings === undefined
  ) {
    return undefined;
  }
  return { id, type, settingsVersion, name, visible, layouts, style, settings } as
    WidgetInstance | WidgetInstanceV1;
}

/**
 * Validates an unknown value as configuration schema v1 or v2: strict Core
 * fields (unknown rejected, no coercion), defaults only for omitted widget
 * style fields, arbitrary JSON settings preserved opaquely (deep-copied).
 * The input is never mutated. A future integer schemaVersion yields a
 * single `unsupported_schema_version` issue before structural checks.
 */
function parseConfigurationVersion(input: unknown, version: 1 | 2): ParseVersionResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    return {
      success: false,
      issues: [{ code: "invalid_type", path: "$", message: "Expected a configuration object" }],
    };
  }

  // Schema version gate: unsupported future versions are reported distinctly,
  // before any v1 structural validation is attempted.
  if (!hasOwn(input, "schemaVersion")) {
    return {
      success: false,
      issues: [
        {
          code: "missing_field",
          path: "schemaVersion",
          message: 'Missing required field "schemaVersion"',
        },
      ],
    };
  }
  const schemaVersion = input.schemaVersion;
  if (
    typeof schemaVersion === "number" &&
    Number.isInteger(schemaVersion) &&
    schemaVersion > CONFIGURATION_SCHEMA_VERSION
  ) {
    return {
      success: false,
      issues: [
        {
          code: "unsupported_schema_version",
          path: "schemaVersion",
          message: `Unsupported configuration schemaVersion ${schemaVersion}; supported version is ${CONFIGURATION_SCHEMA_VERSION}`,
        },
      ],
    };
  }
  if (schemaVersion !== version) {
    return {
      success: false,
      issues: [
        {
          code: "invalid_value",
          path: "schemaVersion",
          message: `Expected integer schemaVersion ${version}`,
        },
      ],
    };
  }

  const topFields =
    version === 2
      ? [
          "schemaVersion",
          "revision",
          "device",
          "display",
          "editor",
          "pageRotation",
          "activePageId",
          "pages",
        ]
      : ["schemaVersion", "revision", "device", "display", "editor", "activePageId", "pages"];
  checkKeys(input, topFields, topFields, "$", issues);

  const revision = hasOwn(input, "revision")
    ? asPositiveSafeInt(input.revision, "revision", issues)
    : undefined;

  let device: MiroliConfiguration["device"] | MiroliConfigurationV1["device"] | undefined;
  if (hasOwn(input, "device")) {
    const obj = asRecord(input.device, "device", issues);
    if (obj) {
      const deviceFields =
        version === 2
          ? ["name", "language", "timeZone", "hourFormat", "dateFormat"]
          : ["name", "language", "timeZone"];
      checkKeys(obj, deviceFields, deviceFields, "device", issues);
      const name = hasOwn(obj, "name")
        ? asNonBlankString(obj.name, "device.name", issues)
        : undefined;
      let language: string | undefined;
      if (hasOwn(obj, "language")) {
        const raw = asString(obj.language, "device.language", issues);
        if (raw !== undefined) {
          if (isValidLanguageTag(raw)) language = raw;
          else issue(issues, "invalid_value", "device.language", "Expected a BCP 47 language tag");
        }
      }
      let timeZone: string | undefined;
      if (hasOwn(obj, "timeZone")) {
        const raw = asString(obj.timeZone, "device.timeZone", issues);
        if (raw !== undefined) {
          if (isValidTimeZone(raw)) timeZone = raw;
          else
            issue(
              issues,
              "invalid_value",
              "device.timeZone",
              "Expected an IANA time zone identifier",
            );
        }
      }
      let hourFormat: HourFormat | undefined;
      let dateFormat: DeviceDateFormat | undefined;
      if (version === 2) {
        if (hasOwn(obj, "hourFormat")) {
          const raw = obj.hourFormat;
          if (typeof raw === "string" && (HOUR_FORMATS as readonly string[]).includes(raw)) {
            hourFormat = raw as HourFormat;
          } else {
            issue(issues, "invalid_value", "device.hourFormat", 'Expected "12" or "24"');
          }
        }
        if (hasOwn(obj, "dateFormat")) {
          const raw = obj.dateFormat;
          if (typeof raw === "string" && (DATE_FORMATS as readonly string[]).includes(raw)) {
            dateFormat = raw as DeviceDateFormat;
          } else {
            issue(
              issues,
              "invalid_value",
              "device.dateFormat",
              'Expected "inherit", "long", "short", "dot", "dash" or "slash"',
            );
          }
        }
      }
      if (name !== undefined && language !== undefined && timeZone !== undefined) {
        device =
          version === 2
            ? hourFormat !== undefined && dateFormat !== undefined
              ? { name, language, timeZone, hourFormat, dateFormat }
              : undefined
            : { name, language, timeZone };
      }
    }
  }

  let rotation: DisplayRotation | undefined;
  if (hasOwn(input, "display")) {
    const obj = asRecord(input.display, "display", issues);
    if (obj) {
      checkKeys(obj, ["rotation"], ["rotation"], "display", issues);
      if (hasOwn(obj, "rotation")) {
        const raw = obj.rotation;
        if (typeof raw !== "number" || !ROTATIONS.includes(raw)) {
          issue(issues, "invalid_value", "display.rotation", "Expected one of 0, 90, 180, 270");
        } else {
          rotation = normalizeZero(raw) as DisplayRotation;
        }
      }
    }
  }

  let editor: MiroliConfiguration["editor"] | MiroliConfigurationV1["editor"] | undefined;
  if (hasOwn(input, "editor")) {
    const obj = asRecord(input.editor, "editor", issues);
    if (obj) {
      const editorFields =
        version === 2
          ? ["showGrid", "snapToGrid", "gridSize", "snapToCenter", "snapToWidgets", "showGuides"]
          : ["showGrid", "snapToGrid", "gridSize"];
      checkKeys(obj, editorFields, editorFields, "editor", issues);
      const showGrid = hasOwn(obj, "showGrid")
        ? asBoolean(obj.showGrid, "editor.showGrid", issues)
        : undefined;
      const snapToGrid = hasOwn(obj, "snapToGrid")
        ? asBoolean(obj.snapToGrid, "editor.snapToGrid", issues)
        : undefined;
      let gridSize: number | undefined;
      if (hasOwn(obj, "gridSize")) {
        const raw = asFiniteNumber(obj.gridSize, "editor.gridSize", issues);
        if (raw !== undefined) {
          if (raw <= 0) issue(issues, "invalid_value", "editor.gridSize", "Must be positive");
          else gridSize = raw;
        }
      }
      const snapToCenter =
        version === 2 && hasOwn(obj, "snapToCenter")
          ? asBoolean(obj.snapToCenter, "editor.snapToCenter", issues)
          : undefined;
      const snapToWidgets =
        version === 2 && hasOwn(obj, "snapToWidgets")
          ? asBoolean(obj.snapToWidgets, "editor.snapToWidgets", issues)
          : undefined;
      const showGuides =
        version === 2 && hasOwn(obj, "showGuides")
          ? asBoolean(obj.showGuides, "editor.showGuides", issues)
          : undefined;
      if (showGrid !== undefined && snapToGrid !== undefined && gridSize !== undefined) {
        editor =
          version === 2
            ? snapToCenter !== undefined && snapToWidgets !== undefined && showGuides !== undefined
              ? { showGrid, snapToGrid, gridSize, snapToCenter, snapToWidgets, showGuides }
              : undefined
            : { showGrid, snapToGrid, gridSize };
      }
    }
  }

  let pageRotation: PageRotationConfiguration | undefined;
  if (version === 2 && hasOwn(input, "pageRotation")) {
    pageRotation = parsePageRotation(input.pageRotation, "pageRotation", issues);
  }

  const activePageId = hasOwn(input, "activePageId")
    ? normalizeUuid(asString(input.activePageId, "activePageId", issues))
    : undefined;

  let pages: Array<PageConfiguration | MiroliConfigurationV1["pages"][number]> | undefined;
  const pageIds = new Set<string>();
  if (hasOwn(input, "pages")) {
    if (!Array.isArray(input.pages)) {
      issue(issues, "invalid_type", "pages", "Expected an array");
    } else if (input.pages.length === 0) {
      issue(issues, "invalid_value", "pages", "Configuration must contain at least one page");
      pages = [];
    } else {
      const widgetCtx: WidgetParseContext = { seenWidgetIds: new Set() };
      const parsedPages: Array<PageConfiguration | MiroliConfigurationV1["pages"][number]> = [];
      let ok = true;
      for (let pageIndex = 0; pageIndex < input.pages.length; pageIndex++) {
        const pagePath = `pages[${pageIndex}]`;
        if (!hasOwn(input.pages, String(pageIndex))) {
          issue(issues, "invalid_value", pagePath, "pages must not contain holes (sparse array)");
          ok = false;
          continue;
        }
        const rawPage: unknown = input.pages[pageIndex];
        const obj = asRecord(rawPage, pagePath, issues);
        if (!obj) {
          ok = false;
          continue;
        }
        const fields =
          version === 2
            ? ["id", "name", "background", "autoRotation", "widgets"]
            : ["id", "name", "background", "widgets"];
        checkKeys(obj, fields, fields, pagePath, issues);

        let autoRotation: PageAutoRotationConfiguration | undefined;
        if (version === 2 && hasOwn(obj, "autoRotation")) {
          autoRotation = parsePageAutoRotation(
            obj.autoRotation,
            `${pagePath}.autoRotation`,
            issues,
          );
        }

        let id: string | undefined;
        if (hasOwn(obj, "id")) {
          const rawId = asNonBlankString(obj.id, `${pagePath}.id`, issues);
          if (rawId !== undefined) {
            if (!UUID_PATTERN.test(rawId)) {
              issue(issues, "invalid_value", `${pagePath}.id`, "Expected a UUID");
            } else if (pageIds.has(rawId.toLowerCase())) {
              issue(issues, "duplicate_id", `${pagePath}.id`, "Page id is already used");
            } else {
              pageIds.add(rawId.toLowerCase());
              id = normalizeUuid(rawId);
            }
          }
        }
        const name = hasOwn(obj, "name")
          ? asNonBlankString(obj.name, `${pagePath}.name`, issues)
          : undefined;

        let background: PageConfiguration["background"] | undefined;
        if (hasOwn(obj, "background")) {
          const bgObj = asRecord(obj.background, `${pagePath}.background`, issues);
          if (bgObj) {
            checkKeys(bgObj, ["color"], ["color"], `${pagePath}.background`, issues);
            const color = hasOwn(bgObj, "color")
              ? asColor(bgObj.color, `${pagePath}.background.color`, issues)
              : undefined;
            if (color !== undefined) background = { color };
          }
        }

        let widgets: Array<WidgetInstance | WidgetInstanceV1> | undefined;
        if (hasOwn(obj, "widgets")) {
          if (!Array.isArray(obj.widgets)) {
            issue(issues, "invalid_type", `${pagePath}.widgets`, "Expected an array");
          } else {
            widgets = [];
            for (let widgetIndex = 0; widgetIndex < obj.widgets.length; widgetIndex++) {
              const widgetPath = `${pagePath}.widgets[${widgetIndex}]`;
              if (!hasOwn(obj.widgets, String(widgetIndex))) {
                issue(
                  issues,
                  "invalid_value",
                  widgetPath,
                  "widgets must not contain holes (sparse array)",
                );
                ok = false;
                continue;
              }
              const widget = parseWidget(
                obj.widgets[widgetIndex],
                widgetPath,
                issues,
                widgetCtx,
                version,
              );
              if (widget === undefined) ok = false;
              else widgets.push(widget);
            }
          }
        }

        if (
          id === undefined ||
          name === undefined ||
          !background ||
          !widgets ||
          (version === 2 && autoRotation === undefined)
        ) {
          ok = false;
          continue;
        }
        parsedPages.push(
          version === 2
            ? {
                id,
                name,
                background,
                autoRotation: autoRotation as PageAutoRotationConfiguration,
                widgets: widgets as WidgetInstance[],
              }
            : { id, name, background, widgets: widgets as WidgetInstanceV1[] },
        );
      }
      pages = parsedPages;
      if (!ok) pages = undefined;
    }
  }

  if (
    activePageId !== undefined &&
    pages !== undefined &&
    !pageIds.has(activePageId.toLowerCase())
  ) {
    issue(
      issues,
      "unknown_reference",
      "activePageId",
      "activePageId does not refer to an existing page",
    );
  }

  if (
    issues.length > 0 ||
    revision === undefined ||
    !device ||
    rotation === undefined ||
    !editor ||
    activePageId === undefined ||
    !pages ||
    (version === 2 && pageRotation === undefined)
  ) {
    if (issues.length === 0) {
      issue(issues, "invalid_value", "$", "Configuration is invalid");
    }
    return { success: false, issues };
  }

  return {
    success: true,
    value:
      version === 2
        ? {
            schemaVersion: CONFIGURATION_SCHEMA_VERSION,
            revision,
            device: device as MiroliConfiguration["device"],
            display: { rotation },
            editor: editor as MiroliConfiguration["editor"],
            pageRotation: pageRotation as PageRotationConfiguration,
            activePageId,
            pages: pages as PageConfiguration[],
          }
        : {
            schemaVersion: 1,
            revision,
            device: device as MiroliConfigurationV1["device"],
            display: { rotation },
            editor: editor as MiroliConfigurationV1["editor"],
            activePageId,
            pages: pages as MiroliConfigurationV1["pages"],
          },
  };
}

/** Validates a document against the current (v2) production schema. */
export function parseConfiguration(input: unknown): ParseConfigurationResult {
  const result = parseConfigurationVersion(input, 2);
  return result.success ? { success: true, value: result.value as MiroliConfiguration } : result;
}

/** Validates a legacy v1 document; used only by the v1→v2 migration. */
export function parseConfigurationV1(input: unknown): ParseConfigurationV1Result {
  const result = parseConfigurationVersion(input, 1);
  return result.success ? { success: true, value: result.value as MiroliConfigurationV1 } : result;
}
