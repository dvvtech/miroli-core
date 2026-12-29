/**
 * Display state delivery contract (MC-003G1, D3).
 *
 * Pure, browser-safe types and parser for the one-way `display:state`
 * message: a working page snapshot or a minimal recovery state. The
 * parser validates an already-decoded value, returns an independent
 * snapshot, and never interprets widget settings, reads storage, or
 * keeps any previous state. Protocol objects reject unknown fields;
 * the contents of `settings` stay opaque JSON data.
 */

import type {
  DisplayRotation,
  JsonValue,
  LayoutOrientation,
  PageBackground,
  WidgetLayout,
  WidgetStyle,
} from "./configuration.js";

export type DisplayLayout = Pick<WidgetLayout, "x" | "y" | "width" | "height" | "zIndex">;

export interface DisplayWidget {
  id: string;
  type: string;
  settingsVersion: number;
  visible: boolean;
  layouts: Partial<Record<LayoutOrientation, DisplayLayout>>;
  style: WidgetStyle;
  settings: Record<string, JsonValue>;
}

export interface DisplayPage {
  id: string;
  background: PageBackground;
  widgets: DisplayWidget[];
}

export interface DisplayReadyState {
  status: "ready";
  streamId: string;
  sequence: number;
  revision: number;
  language: string;
  timeZone: string;
  rotation: DisplayRotation;
  page: DisplayPage;
}

export interface DisplayRecoveryState {
  status: "recovery";
  streamId: string;
  sequence: number;
}

export type DisplayState = DisplayReadyState | DisplayRecoveryState;

export type DisplayStateIssueCode =
  "missing_field" | "unknown_field" | "invalid_type" | "invalid_value" | "duplicate_id";

export interface DisplayStateIssue {
  code: DisplayStateIssueCode;
  path: string;
}

export type ParseDisplayStateResult =
  { success: true; value: DisplayState } | { success: false; issues: DisplayStateIssue[] };

type RecordValue = { [key: string]: unknown };
type Issues = DisplayStateIssue[];

/** Maximum container (object/array) nesting depth inside widget settings. */
const MAX_SETTINGS_DEPTH = 128;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR_PATTERN = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;
const ROTATIONS: readonly number[] = [0, 90, 180, 270];
const ORIENTATIONS: readonly LayoutOrientation[] = ["landscape", "portrait"];

const READY_FIELDS = [
  "status",
  "streamId",
  "sequence",
  "revision",
  "language",
  "timeZone",
  "rotation",
  "page",
] as const;
const RECOVERY_FIELDS = ["status", "streamId", "sequence"] as const;
const PAGE_FIELDS = ["id", "background", "widgets"] as const;
const BACKGROUND_FIELDS = ["color"] as const;
const WIDGET_FIELDS = [
  "id",
  "type",
  "settingsVersion",
  "visible",
  "layouts",
  "style",
  "settings",
] as const;
const LAYOUT_FIELDS = ["x", "y", "width", "height", "zIndex"] as const;
const STYLE_FIELDS = [
  "opacity",
  "backgroundColor",
  "borderRadius",
  "borderWidth",
  "borderColor",
  "padding",
  "rotation",
] as const;

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

function issue(issues: Issues, code: DisplayStateIssueCode, path: string): void {
  issues.push({ code, path });
}

function childPath(base: string, key: string): string {
  return base === "$" ? key : `${base}.${key}`;
}

/**
 * Rejects unknown own keys (reported at the parent object, so arbitrary
 * key names never reach an issue) and lists missing required fields.
 */
function checkKeys(
  obj: RecordValue,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      issue(issues, "unknown_field", path);
    }
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) {
      issue(issues, "missing_field", childPath(path, key));
    }
  }
}

function asRecord(value: unknown, path: string, issues: Issues): RecordValue | undefined {
  if (!isPlainObject(value)) {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  return value;
}

function asString(value: unknown, path: string, issues: Issues): string | undefined {
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  return value;
}

function asUuid(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  if (!UUID_PATTERN.test(str)) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return str.toLowerCase();
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function asFiniteNumber(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!Number.isFinite(value)) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return normalizeZero(value);
}

function asPositiveSafeInt(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return value;
}

function asNonNegativeSafeInt(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return normalizeZero(value);
}

function isValidColor(value: string): boolean {
  return value === "transparent" || COLOR_PATTERN.test(value);
}

function asColor(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  if (!isValidColor(str)) {
    issue(issues, "invalid_value", path);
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
    // Mirrors the v1 rule: Intl accepts numeric UTC offsets in several
    // spellings, including U+2212; checking the normalized zone rejects
    // every offset form while keeping named IANA identifiers.
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    return !/^[+-]/.test(zone);
  } catch {
    return false;
  }
}

function parseSettingsValue(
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
      issue(issues, "invalid_value", path);
      return undefined;
    }
    return normalizeZero(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path);
      return undefined;
    }
    if (depth > MAX_SETTINGS_DEPTH) {
      issue(issues, "invalid_value", path);
      return undefined;
    }
    ancestors.add(value);
    const out: JsonValue[] = [];
    let ok = true;
    const length = value.length;
    for (let i = 0; i < length; i++) {
      if (!hasOwn(value, String(i))) {
        issue(issues, "invalid_value", path);
        ok = false;
        break;
      }
      const item = parseSettingsValue(value[i], path, issues, ancestors, depth + 1);
      if (item === undefined) ok = false;
      else out.push(item);
    }
    ancestors.delete(value);
    return ok ? out : undefined;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path);
      return undefined;
    }
    if (depth > MAX_SETTINGS_DEPTH) {
      issue(issues, "invalid_value", path);
      return undefined;
    }
    ancestors.add(value);
    const entries: [string, JsonValue][] = [];
    let ok = true;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        issue(issues, "invalid_type", path);
        ok = false;
        continue;
      }
      const parsed = parseSettingsValue(value[key], path, issues, ancestors, depth + 1);
      if (parsed === undefined) ok = false;
      else entries.push([key, parsed]);
    }
    ancestors.delete(value);
    // Object.fromEntries defines own properties, so a key like
    // "__proto__" stays data instead of mutating the prototype.
    return ok ? Object.fromEntries(entries) : undefined;
  }
  issue(issues, "invalid_type", path);
  return undefined;
}

function parseStyle(value: unknown, path: string, issues: Issues): WidgetStyle | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const issueCount = issues.length;
  checkKeys(obj, STYLE_FIELDS, STYLE_FIELDS, path, issues);

  const finiteField = (key: string): number | undefined =>
    hasOwn(obj, key) ? asFiniteNumber(obj[key], childPath(path, key), issues) : undefined;

  const opacity = finiteField("opacity");
  if (opacity !== undefined && (opacity < 0 || opacity > 1)) {
    issue(issues, "invalid_value", childPath(path, "opacity"));
  }
  const backgroundColor = hasOwn(obj, "backgroundColor")
    ? asColor(obj.backgroundColor, childPath(path, "backgroundColor"), issues)
    : undefined;
  const borderColor = hasOwn(obj, "borderColor")
    ? asColor(obj.borderColor, childPath(path, "borderColor"), issues)
    : undefined;
  const borderRadius = finiteField("borderRadius");
  if (borderRadius !== undefined && borderRadius < 0) {
    issue(issues, "invalid_value", childPath(path, "borderRadius"));
  }
  const borderWidth = finiteField("borderWidth");
  if (borderWidth !== undefined && borderWidth < 0) {
    issue(issues, "invalid_value", childPath(path, "borderWidth"));
  }
  const padding = finiteField("padding");
  if (padding !== undefined && padding < 0) {
    issue(issues, "invalid_value", childPath(path, "padding"));
  }
  const rotation = finiteField("rotation");

  if (
    opacity === undefined ||
    backgroundColor === undefined ||
    borderRadius === undefined ||
    borderWidth === undefined ||
    borderColor === undefined ||
    padding === undefined ||
    rotation === undefined ||
    issues.length !== issueCount
  ) {
    return undefined;
  }
  return { opacity, backgroundColor, borderRadius, borderWidth, borderColor, padding, rotation };
}

function parseLayout(value: unknown, path: string, issues: Issues): DisplayLayout | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const issueCount = issues.length;
  checkKeys(obj, LAYOUT_FIELDS, LAYOUT_FIELDS, path, issues);

  const finiteField = (key: string): number | undefined =>
    hasOwn(obj, key) ? asFiniteNumber(obj[key], childPath(path, key), issues) : undefined;
  const x = finiteField("x");
  if (x !== undefined && x < 0) issue(issues, "invalid_value", childPath(path, "x"));
  const y = finiteField("y");
  if (y !== undefined && y < 0) issue(issues, "invalid_value", childPath(path, "y"));
  const width = finiteField("width");
  if (width !== undefined && width <= 0) issue(issues, "invalid_value", childPath(path, "width"));
  const height = finiteField("height");
  if (height !== undefined && height <= 0) {
    issue(issues, "invalid_value", childPath(path, "height"));
  }
  const zIndex = hasOwn(obj, "zIndex")
    ? asNonNegativeSafeInt(obj.zIndex, childPath(path, "zIndex"), issues)
    : undefined;

  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    zIndex === undefined ||
    issues.length !== issueCount
  ) {
    return undefined;
  }
  return { x, y, width, height, zIndex };
}

function parseLayouts(
  value: unknown,
  path: string,
  issues: Issues,
): DisplayWidget["layouts"] | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  checkKeys(obj, ORIENTATIONS, [], path, issues);
  const present = ORIENTATIONS.filter((orientation) => hasOwn(obj, orientation));
  if (present.length === 0) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  const layouts: DisplayWidget["layouts"] = {};
  let ok = true;
  for (const orientation of present) {
    const layout = parseLayout(obj[orientation], childPath(path, orientation), issues);
    if (layout === undefined) ok = false;
    else layouts[orientation] = layout;
  }
  return ok ? layouts : undefined;
}

function parseWidget(
  value: unknown,
  path: string,
  issues: Issues,
  seenIds: Set<string>,
): DisplayWidget | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  checkKeys(obj, WIDGET_FIELDS, WIDGET_FIELDS, path, issues);

  let id: string | undefined;
  if (hasOwn(obj, "id")) {
    const parsed = asUuid(obj.id, childPath(path, "id"), issues);
    if (parsed !== undefined) {
      if (seenIds.has(parsed)) {
        issue(issues, "duplicate_id", childPath(path, "id"));
      } else {
        seenIds.add(parsed);
        id = parsed;
      }
    }
  }

  let type: string | undefined;
  if (hasOwn(obj, "type")) {
    const str = asString(obj.type, childPath(path, "type"), issues);
    if (str !== undefined) {
      if (str.trim() === "") issue(issues, "invalid_value", childPath(path, "type"));
      else type = str;
    }
  }

  const settingsVersion = hasOwn(obj, "settingsVersion")
    ? asPositiveSafeInt(obj.settingsVersion, childPath(path, "settingsVersion"), issues)
    : undefined;

  let visible: boolean | undefined;
  if (hasOwn(obj, "visible")) {
    const rawVisible = obj.visible;
    if (typeof rawVisible !== "boolean") {
      issue(issues, "invalid_type", childPath(path, "visible"));
    } else {
      visible = rawVisible;
    }
  }

  const layouts = hasOwn(obj, "layouts")
    ? parseLayouts(obj.layouts, childPath(path, "layouts"), issues)
    : undefined;
  const style = hasOwn(obj, "style")
    ? parseStyle(obj.style, childPath(path, "style"), issues)
    : undefined;

  let settings: DisplayWidget["settings"] | undefined;
  if (hasOwn(obj, "settings")) {
    const settingsPath = childPath(path, "settings");
    const rawSettings = obj.settings;
    if (!isPlainObject(rawSettings)) {
      issue(issues, "invalid_type", settingsPath);
    } else {
      const parsed = parseSettingsValue(rawSettings, settingsPath, issues, new Set(), 1);
      if (isPlainObject(parsed)) settings = parsed;
    }
  }

  if (
    id === undefined ||
    type === undefined ||
    settingsVersion === undefined ||
    visible === undefined ||
    layouts === undefined ||
    style === undefined ||
    settings === undefined
  ) {
    return undefined;
  }
  return { id, type, settingsVersion, visible, layouts, style, settings };
}

function parsePage(value: unknown, path: string, issues: Issues): DisplayPage | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  checkKeys(obj, PAGE_FIELDS, PAGE_FIELDS, path, issues);

  const id = hasOwn(obj, "id") ? asUuid(obj.id, childPath(path, "id"), issues) : undefined;

  let background: PageBackground | undefined;
  if (hasOwn(obj, "background")) {
    const bgPath = childPath(path, "background");
    const bgObj = asRecord(obj.background, bgPath, issues);
    if (bgObj) {
      checkKeys(bgObj, BACKGROUND_FIELDS, BACKGROUND_FIELDS, bgPath, issues);
      const color = hasOwn(bgObj, "color")
        ? asColor(bgObj.color, childPath(bgPath, "color"), issues)
        : undefined;
      if (color !== undefined) background = { color };
    }
  }

  let widgets: DisplayWidget[] | undefined;
  if (hasOwn(obj, "widgets")) {
    const widgetsPath = childPath(path, "widgets");
    const rawWidgets = obj.widgets;
    if (!Array.isArray(rawWidgets)) {
      issue(issues, "invalid_type", widgetsPath);
    } else {
      widgets = [];
      const seenIds = new Set<string>();
      const length = rawWidgets.length;
      for (let i = 0; i < length; i++) {
        const widgetPath = `${widgetsPath}[${i}]`;
        if (!hasOwn(rawWidgets, String(i))) {
          issue(issues, "invalid_value", widgetPath);
          widgets = undefined;
          break;
        }
        const widget = parseWidget(rawWidgets[i], widgetPath, issues, seenIds);
        if (widget === undefined) widgets = undefined;
        else widgets?.push(widget);
      }
    }
  }

  if (id === undefined || background === undefined || widgets === undefined) return undefined;
  return { id, background, widgets };
}

function parseState(input: unknown): ParseDisplayStateResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    return { success: false, issues: [{ code: "invalid_type", path: "$" }] };
  }

  // Branch on the status first, then enforce the exact key set of that branch.
  if (!hasOwn(input, "status")) {
    issue(issues, "missing_field", "status");
    checkKeys(input, [...READY_FIELDS], [], "$", issues);
    return { success: false, issues };
  }
  const status = input.status;
  if (typeof status !== "string") {
    issue(issues, "invalid_type", "status");
    checkKeys(input, [...READY_FIELDS], [], "$", issues);
    return { success: false, issues };
  }
  if (status !== "ready" && status !== "recovery") {
    issue(issues, "invalid_value", "status");
    checkKeys(input, [...READY_FIELDS], [], "$", issues);
    return { success: false, issues };
  }

  if (status === "recovery") {
    checkKeys(input, RECOVERY_FIELDS, RECOVERY_FIELDS, "$", issues);
    const streamId = hasOwn(input, "streamId")
      ? asUuid(input.streamId, "streamId", issues)
      : undefined;
    const sequence = hasOwn(input, "sequence")
      ? asPositiveSafeInt(input.sequence, "sequence", issues)
      : undefined;
    if (issues.length > 0 || streamId === undefined || sequence === undefined) {
      if (issues.length === 0) issue(issues, "invalid_value", "$");
      return { success: false, issues };
    }
    return { success: true, value: { status: "recovery", streamId, sequence } };
  }

  checkKeys(input, READY_FIELDS, READY_FIELDS, "$", issues);

  const streamId = hasOwn(input, "streamId")
    ? asUuid(input.streamId, "streamId", issues)
    : undefined;
  const sequence = hasOwn(input, "sequence")
    ? asPositiveSafeInt(input.sequence, "sequence", issues)
    : undefined;
  const revision = hasOwn(input, "revision")
    ? asPositiveSafeInt(input.revision, "revision", issues)
    : undefined;

  let language: string | undefined;
  if (hasOwn(input, "language")) {
    const str = asString(input.language, "language", issues);
    if (str !== undefined) {
      if (isValidLanguageTag(str)) language = str;
      else issue(issues, "invalid_value", "language");
    }
  }

  let timeZone: string | undefined;
  if (hasOwn(input, "timeZone")) {
    const str = asString(input.timeZone, "timeZone", issues);
    if (str !== undefined) {
      if (isValidTimeZone(str)) timeZone = str;
      else issue(issues, "invalid_value", "timeZone");
    }
  }

  let rotation: DisplayRotation | undefined;
  if (hasOwn(input, "rotation")) {
    const raw = input.rotation;
    if (typeof raw !== "number") {
      issue(issues, "invalid_type", "rotation");
    } else if (!ROTATIONS.includes(raw)) {
      issue(issues, "invalid_value", "rotation");
    } else {
      rotation = normalizeZero(raw) as DisplayRotation;
    }
  }

  const page = hasOwn(input, "page") ? parsePage(input.page, "page", issues) : undefined;

  if (
    issues.length > 0 ||
    streamId === undefined ||
    sequence === undefined ||
    revision === undefined ||
    language === undefined ||
    timeZone === undefined ||
    rotation === undefined ||
    page === undefined
  ) {
    if (issues.length === 0) issue(issues, "invalid_value", "$");
    return { success: false, issues };
  }

  return {
    success: true,
    value: { status: "ready", streamId, sequence, revision, language, timeZone, rotation, page },
  };
}

/**
 * Parses an already-decoded value as a `DisplayState` (D3): strict
 * protocol fields for both branches and opaque, deep-copied JSON
 * settings. The input is never mutated, no defaults are substituted,
 * and unreadable input (for example a throwing getter) yields a safe
 * failure instead of an exception. Issues carry only a code and a
 * path — never input values or arbitrary settings keys.
 */
export function parseDisplayState(input: unknown): ParseDisplayStateResult {
  try {
    return parseState(input);
  } catch {
    return { success: false, issues: [{ code: "invalid_value", path: "$" }] };
  }
}
