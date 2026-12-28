/**
 * Built-in widget type manifest (MC-003A).
 *
 * Pure, browser-safe parser from `unknown` to the normalized manifest
 * described in docs/widget-architecture.md (D2). It does not read files,
 * accept JSON text, or fall back to defaults for explicitly invalid values.
 */

export type WidgetResizeMode = "responsive" | "scale";

/** Author-facing layout description before normalization. */
export interface WidgetManifestLayoutInput {
  resizeMode?: WidgetResizeMode;
  defaultWidth?: number;
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  lockAspectRatio?: boolean;
}

/** Normalized layout: defaults applied, `maxWidth`/`maxHeight` stay absent unless given. */
export interface WidgetManifestLayout {
  resizeMode: WidgetResizeMode;
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
  maxWidth?: number;
  maxHeight?: number;
  lockAspectRatio: boolean;
}

/** Author-facing manifest description before normalization. */
export interface WidgetManifestInput {
  id: string;
  name: string;
  description?: string;
  category?: string;
  keywords?: string[];
  settingsVersion?: number;
  layout?: WidgetManifestLayoutInput;
}

/** Normalized built-in widget type manifest. */
export interface WidgetManifest {
  id: string;
  name: string;
  description?: string;
  category?: string;
  keywords?: string[];
  settingsVersion: number;
  layout: WidgetManifestLayout;
}

export type WidgetManifestIssueCode =
  "missing_field" | "unknown_field" | "invalid_type" | "invalid_value";

export interface WidgetManifestIssue {
  code: WidgetManifestIssueCode;
  path: string;
  message: string;
}

export type ParseWidgetManifestResult =
  { success: true; value: WidgetManifest } | { success: false; issues: WidgetManifestIssue[] };

type RecordValue = { [key: string]: unknown };
type Issues = WidgetManifestIssue[];

const WIDGET_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const ROOT_FIELDS = [
  "id",
  "name",
  "description",
  "category",
  "keywords",
  "settingsVersion",
  "layout",
];
const LAYOUT_FIELDS = [
  "resizeMode",
  "defaultWidth",
  "defaultHeight",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "lockAspectRatio",
];

const DEFAULT_SETTINGS_VERSION = 1;
const DEFAULT_RESIZE_MODE: WidgetResizeMode = "responsive";
const DEFAULT_WIDTH = 300;
const DEFAULT_HEIGHT = 200;
const DEFAULT_MIN_WIDTH = 50;
const DEFAULT_MIN_HEIGHT = 50;
const DEFAULT_LOCK_ASPECT_RATIO = false;

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

function issue(issues: Issues, code: WidgetManifestIssueCode, path: string, message: string): void {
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
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key === "symbol") {
      issue(issues, "unknown_field", path, "Unexpected symbol key");
    } else if (!allowed.includes(key)) {
      issue(issues, "unknown_field", childPath(path, key), "Unknown field");
    }
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) {
      issue(issues, "missing_field", childPath(path, key), "Missing required field");
    }
  }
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

/** A present size must be a finite number strictly greater than zero. */
function asSize(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path, "Expected a number");
    return undefined;
  }
  if (!Number.isFinite(value) || value <= 0) {
    issue(issues, "invalid_value", path, "Expected a finite number greater than zero");
    return undefined;
  }
  return value;
}

function parseKeywords(value: unknown, path: string, issues: Issues): string[] | undefined {
  if (!Array.isArray(value)) {
    issue(issues, "invalid_type", path, "Expected an array");
    return undefined;
  }
  const keywords: string[] = [];
  let ok = true;
  for (let i = 0; i < value.length; i++) {
    const itemPath = `${path}[${i}]`;
    if (!hasOwn(value, String(i))) {
      issue(issues, "invalid_value", itemPath, "Array must not contain holes");
      return undefined;
    }
    const item = asNonBlankString(value[i], itemPath, issues);
    if (item === undefined) ok = false;
    else keywords.push(item);
  }
  return ok ? keywords : undefined;
}

function parseLayout(
  value: unknown,
  path: string,
  issues: Issues,
): WidgetManifestLayout | undefined {
  if (!isPlainObject(value)) {
    issue(issues, "invalid_type", path, "Expected an object");
    return undefined;
  }
  checkKeys(value, LAYOUT_FIELDS, [], path, issues);

  let resizeMode: WidgetResizeMode | undefined = DEFAULT_RESIZE_MODE;
  if (hasOwn(value, "resizeMode")) {
    const raw = value.resizeMode;
    if (typeof raw !== "string") {
      issue(issues, "invalid_type", childPath(path, "resizeMode"), "Expected a string");
      resizeMode = undefined;
    } else if (raw !== "responsive" && raw !== "scale") {
      issue(issues, "invalid_value", childPath(path, "resizeMode"), "Unsupported resize mode");
      resizeMode = undefined;
    } else {
      resizeMode = raw;
    }
  }

  let lockAspectRatio: boolean | undefined = DEFAULT_LOCK_ASPECT_RATIO;
  if (hasOwn(value, "lockAspectRatio")) {
    const raw = value.lockAspectRatio;
    if (typeof raw !== "boolean") {
      issue(issues, "invalid_type", childPath(path, "lockAspectRatio"), "Expected a boolean");
      lockAspectRatio = undefined;
    } else {
      lockAspectRatio = raw;
    }
  }

  const size = (key: string, fallback: number | undefined): number | undefined => {
    if (!hasOwn(value, key)) return fallback;
    return asSize(value[key], childPath(path, key), issues);
  };

  const defaultWidth = size("defaultWidth", DEFAULT_WIDTH);
  const defaultHeight = size("defaultHeight", DEFAULT_HEIGHT);
  const minWidth = size("minWidth", DEFAULT_MIN_WIDTH);
  const minHeight = size("minHeight", DEFAULT_MIN_HEIGHT);
  const maxWidth = size("maxWidth", undefined);
  const maxHeight = size("maxHeight", undefined);

  // Each axis is checked independently after defaults are applied.
  if (minWidth !== undefined && defaultWidth !== undefined && minWidth > defaultWidth) {
    issue(
      issues,
      "invalid_value",
      childPath(path, "defaultWidth"),
      "Default size is below the minimum",
    );
  }
  if (defaultWidth !== undefined && maxWidth !== undefined && defaultWidth > maxWidth) {
    issue(
      issues,
      "invalid_value",
      childPath(path, "defaultWidth"),
      "Default size is above the maximum",
    );
  }
  if (minHeight !== undefined && defaultHeight !== undefined && minHeight > defaultHeight) {
    issue(
      issues,
      "invalid_value",
      childPath(path, "defaultHeight"),
      "Default size is below the minimum",
    );
  }
  if (defaultHeight !== undefined && maxHeight !== undefined && defaultHeight > maxHeight) {
    issue(
      issues,
      "invalid_value",
      childPath(path, "defaultHeight"),
      "Default size is above the maximum",
    );
  }

  if (
    resizeMode === undefined ||
    lockAspectRatio === undefined ||
    defaultWidth === undefined ||
    defaultHeight === undefined ||
    minWidth === undefined ||
    minHeight === undefined ||
    (hasOwn(value, "maxWidth") && maxWidth === undefined) ||
    (hasOwn(value, "maxHeight") && maxHeight === undefined)
  ) {
    return undefined;
  }

  const layout: WidgetManifestLayout = {
    resizeMode,
    defaultWidth,
    defaultHeight,
    minWidth,
    minHeight,
    ...(maxWidth !== undefined ? { maxWidth } : {}),
    ...(maxHeight !== undefined ? { maxHeight } : {}),
    lockAspectRatio,
  };
  return issues.length === 0 ? layout : undefined;
}

/**
 * Parses an unknown value as a built-in widget type manifest, applying the
 * documented defaults only to absent fields. The input is never mutated and
 * the result shares no mutable arrays or objects with it.
 */
export function parseWidgetManifest(input: unknown): ParseWidgetManifestResult {
  try {
    return parseManifest(input);
  } catch {
    // Accessors and proxies can throw even during inspection of an unknown value.
    return {
      success: false,
      issues: [{ code: "invalid_value", path: "$", message: "Cannot read manifest" }],
    };
  }
}

function parseManifest(input: unknown): ParseWidgetManifestResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    return {
      success: false,
      issues: [{ code: "invalid_type", path: "$", message: "Expected an object" }],
    };
  }

  checkKeys(input, ROOT_FIELDS, ["id", "name"], "$", issues);

  let id: string | undefined;
  if (hasOwn(input, "id")) {
    const raw = input.id;
    if (typeof raw !== "string") {
      issue(issues, "invalid_type", "id", "Expected a string");
    } else if (!WIDGET_ID_PATTERN.test(raw)) {
      issue(issues, "invalid_value", "id", "Invalid widget type identifier");
    } else {
      id = raw;
    }
  }

  const name = hasOwn(input, "name") ? asNonBlankString(input.name, "name", issues) : undefined;
  const description = hasOwn(input, "description")
    ? asNonBlankString(input.description, "description", issues)
    : undefined;
  const category = hasOwn(input, "category")
    ? asNonBlankString(input.category, "category", issues)
    : undefined;
  const keywords = hasOwn(input, "keywords")
    ? parseKeywords(input.keywords, "keywords", issues)
    : undefined;

  let settingsVersion: number | undefined = DEFAULT_SETTINGS_VERSION;
  if (hasOwn(input, "settingsVersion")) {
    const raw = input.settingsVersion;
    if (typeof raw !== "number") {
      issue(issues, "invalid_type", "settingsVersion", "Expected a number");
      settingsVersion = undefined;
    } else if (!Number.isSafeInteger(raw) || raw <= 0) {
      issue(issues, "invalid_value", "settingsVersion", "Expected a positive safe integer");
      settingsVersion = undefined;
    } else {
      settingsVersion = raw;
    }
  }

  let layout: WidgetManifestLayout | undefined;
  if (hasOwn(input, "layout")) {
    layout = parseLayout(input.layout, "layout", issues);
  } else {
    layout = {
      resizeMode: DEFAULT_RESIZE_MODE,
      defaultWidth: DEFAULT_WIDTH,
      defaultHeight: DEFAULT_HEIGHT,
      minWidth: DEFAULT_MIN_WIDTH,
      minHeight: DEFAULT_MIN_HEIGHT,
      lockAspectRatio: DEFAULT_LOCK_ASPECT_RATIO,
    };
  }

  if (
    issues.length > 0 ||
    id === undefined ||
    name === undefined ||
    settingsVersion === undefined ||
    !layout ||
    (hasOwn(input, "description") && description === undefined) ||
    (hasOwn(input, "category") && category === undefined) ||
    (hasOwn(input, "keywords") && keywords === undefined)
  ) {
    if (issues.length === 0) {
      issue(issues, "invalid_value", "$", "Manifest is invalid");
    }
    return { success: false, issues };
  }

  const value: WidgetManifest = {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(keywords !== undefined ? { keywords } : {}),
    settingsVersion,
    layout,
  };
  return { success: true, value };
}
