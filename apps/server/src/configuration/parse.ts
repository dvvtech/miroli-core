import {
  CONFIGURATION_SCHEMA_VERSION,
  type DisplayRotation,
  type JsonValue,
  type LayoutOrientation,
  type MiroliConfiguration,
  type PageConfiguration,
  type WidgetInstance,
  type WidgetLayout,
  type WidgetStyle,
} from "@miroli/shared";
import type { ConfigurationValidationIssue } from "./errors.js";

export type ParseConfigurationResult =
  | { success: true; value: MiroliConfiguration }
  | { success: false; issues: ConfigurationValidationIssue[] };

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

type RecordValue = { [key: string]: unknown };
type Issues = ConfigurationValidationIssue[];

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    if (!(key in obj)) {
      issue(issues, "missing_field", childPath(path, key), `Missing required field "${key}"`);
    }
  }
}

function asRecord(value: unknown, path: string, issues: Issues): RecordValue | undefined {
  if (!isRecord(value)) {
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

function asFiniteNumber(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issue(issues, "invalid_value", path, "Expected a finite number");
    return undefined;
  }
  return value;
}

function asPositiveSafeInt(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    issue(issues, "invalid_value", path, "Expected a positive safe integer");
    return undefined;
  }
  return value;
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
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseJsonValue(
  value: unknown,
  path: string,
  issues: Issues,
  ancestors: Set<object>,
): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      issue(issues, "invalid_value", path, "Settings numbers must be finite");
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path, "Settings must not contain cycles");
      return undefined;
    }
    ancestors.add(value);
    const out: JsonValue[] = [];
    let ok = true;
    for (let i = 0; i < value.length; i++) {
      const item = parseJsonValue(value[i], `${path}[${i}]`, issues, ancestors);
      if (item === undefined) ok = false;
      else out.push(item);
    }
    ancestors.delete(value);
    return ok ? out : undefined;
  }
  if (isRecord(value)) {
    if (ancestors.has(value)) {
      issue(issues, "invalid_value", path, "Settings must not contain cycles");
      return undefined;
    }
    ancestors.add(value);
    const out: { [key: string]: JsonValue } = {};
    let ok = true;
    for (const [key, entry] of Object.entries(value)) {
      const parsed = parseJsonValue(entry, childPath(path, key), issues, ancestors);
      if (parsed === undefined) ok = false;
      else out[key] = parsed;
    }
    ancestors.delete(value);
    return ok ? out : undefined;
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
  if ("opacity" in obj) {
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
  if ("backgroundColor" in obj) {
    const color = asColor(obj.backgroundColor, childPath(path, "backgroundColor"), issues);
    if (color !== undefined) style.backgroundColor = color;
  }
  if ("borderColor" in obj) {
    const color = asColor(obj.borderColor, childPath(path, "borderColor"), issues);
    if (color !== undefined) style.borderColor = color;
  }
  for (const key of ["borderRadius", "borderWidth", "padding"] as const) {
    if (key in obj) {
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
  if ("rotation" in obj) {
    const num = asFiniteNumber(obj.rotation, childPath(path, "rotation"), issues);
    if (num !== undefined) style.rotation = num;
  }
  return style;
}

function parseLayout(value: unknown, path: string, issues: Issues): WidgetLayout | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  const fields = ["x", "y", "width", "height", "zIndex", "locked"];
  checkKeys(obj, fields, fields, path, issues);

  const x = "x" in obj ? asFiniteNumber(obj.x, childPath(path, "x"), issues) : undefined;
  const y = "y" in obj ? asFiniteNumber(obj.y, childPath(path, "y"), issues) : undefined;
  const width =
    "width" in obj ? asFiniteNumber(obj.width, childPath(path, "width"), issues) : undefined;
  const height =
    "height" in obj ? asFiniteNumber(obj.height, childPath(path, "height"), issues) : undefined;
  if (x !== undefined && x < 0)
    issue(issues, "invalid_value", childPath(path, "x"), "Must be non-negative");
  if (y !== undefined && y < 0)
    issue(issues, "invalid_value", childPath(path, "y"), "Must be non-negative");
  if (width !== undefined && width <= 0)
    issue(issues, "invalid_value", childPath(path, "width"), "Must be positive");
  if (height !== undefined && height <= 0)
    issue(issues, "invalid_value", childPath(path, "height"), "Must be positive");

  let zIndex: number | undefined;
  if ("zIndex" in obj) {
    const raw = obj.zIndex;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      issue(
        issues,
        "invalid_value",
        childPath(path, "zIndex"),
        "Expected a non-negative safe integer",
      );
    } else {
      zIndex = raw;
    }
  }
  const locked =
    "locked" in obj ? asBoolean(obj.locked, childPath(path, "locked"), issues) : undefined;

  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    zIndex === undefined ||
    locked === undefined
  ) {
    return undefined;
  }
  return { x, y, width, height, zIndex, locked };
}

function parseLayouts(
  value: unknown,
  path: string,
  issues: Issues,
): MiroliConfiguration["pages"][number]["widgets"][number]["layouts"] | undefined {
  const obj = asRecord(value, path, issues);
  if (!obj) return undefined;
  checkKeys(obj, ORIENTATIONS, [], path, issues);
  const present = ORIENTATIONS.filter((orientation) => orientation in obj);
  if (present.length === 0) {
    issue(issues, "invalid_value", path, "Layouts must contain portrait, landscape, or both");
    return undefined;
  }
  const layouts: WidgetInstance["layouts"] = {};
  let ok = true;
  for (const orientation of present) {
    const layout = parseLayout(obj[orientation], childPath(path, orientation), issues);
    if (layout === undefined) ok = false;
    else layouts[orientation] = layout;
  }
  return ok ? layouts : undefined;
}

interface WidgetParseContext {
  seenWidgetIds: Set<string>;
}

function parseWidget(
  value: unknown,
  path: string,
  issues: Issues,
  ctx: WidgetParseContext,
): WidgetInstance | undefined {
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
  if ("id" in obj) {
    const rawId = asNonBlankString(obj.id, childPath(path, "id"), issues);
    if (rawId !== undefined) {
      if (!UUID_PATTERN.test(rawId)) {
        issue(issues, "invalid_value", childPath(path, "id"), "Expected a UUID");
      } else if (ctx.seenWidgetIds.has(rawId.toLowerCase())) {
        issue(issues, "duplicate_id", childPath(path, "id"), "Widget id is already used");
      } else {
        ctx.seenWidgetIds.add(rawId.toLowerCase());
        id = rawId;
      }
    }
  }
  const type =
    "type" in obj ? asNonBlankString(obj.type, childPath(path, "type"), issues) : undefined;
  const name =
    "name" in obj ? asNonBlankString(obj.name, childPath(path, "name"), issues) : undefined;
  const settingsVersion =
    "settingsVersion" in obj
      ? asPositiveSafeInt(obj.settingsVersion, childPath(path, "settingsVersion"), issues)
      : undefined;
  const visible =
    "visible" in obj ? asBoolean(obj.visible, childPath(path, "visible"), issues) : undefined;
  const layouts =
    "layouts" in obj ? parseLayouts(obj.layouts, childPath(path, "layouts"), issues) : undefined;
  const style = parseStyle(obj.style, childPath(path, "style"), issues);

  let settings: WidgetInstance["settings"] | undefined;
  if ("settings" in obj) {
    const settingsObj = asRecord(obj.settings, childPath(path, "settings"), issues);
    if (settingsObj) {
      const parsed = parseJsonValue(settingsObj, childPath(path, "settings"), issues, new Set());
      if (isRecord(parsed)) settings = parsed;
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
  return { id, type, settingsVersion, name, visible, layouts, style, settings };
}

/**
 * Validates an unknown value as configuration schema v1: strict Core fields
 * (unknown rejected, no coercion), defaults only for omitted widget style
 * fields, arbitrary JSON settings preserved opaquely (deep-copied). The
 * input is never mutated. A future integer schemaVersion yields a single
 * `unsupported_schema_version` issue before any v1 structural checks.
 */
export function parseConfiguration(input: unknown): ParseConfigurationResult {
  const issues: Issues = [];
  if (!isRecord(input)) {
    return {
      success: false,
      issues: [{ code: "invalid_type", path: "$", message: "Expected a configuration object" }],
    };
  }

  // Schema version gate: unsupported future versions are reported distinctly,
  // before any v1 structural validation is attempted.
  if (!("schemaVersion" in input)) {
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
  if (typeof schemaVersion === "number" && Number.isInteger(schemaVersion) && schemaVersion > 1) {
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
  if (schemaVersion !== CONFIGURATION_SCHEMA_VERSION) {
    return {
      success: false,
      issues: [
        {
          code: "invalid_value",
          path: "schemaVersion",
          message: `Expected integer schemaVersion ${CONFIGURATION_SCHEMA_VERSION}`,
        },
      ],
    };
  }

  const topFields = [
    "schemaVersion",
    "revision",
    "device",
    "display",
    "editor",
    "activePageId",
    "pages",
  ];
  checkKeys(input, topFields, topFields, "$", issues);

  const revision =
    "revision" in input ? asPositiveSafeInt(input.revision, "revision", issues) : undefined;

  let device: MiroliConfiguration["device"] | undefined;
  if ("device" in input) {
    const obj = asRecord(input.device, "device", issues);
    if (obj) {
      checkKeys(
        obj,
        ["name", "language", "timeZone"],
        ["name", "language", "timeZone"],
        "device",
        issues,
      );
      const name = "name" in obj ? asNonBlankString(obj.name, "device.name", issues) : undefined;
      let language: string | undefined;
      if ("language" in obj) {
        const raw = asString(obj.language, "device.language", issues);
        if (raw !== undefined) {
          if (isValidLanguageTag(raw)) language = raw;
          else issue(issues, "invalid_value", "device.language", "Expected a BCP 47 language tag");
        }
      }
      let timeZone: string | undefined;
      if ("timeZone" in obj) {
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
      if (name !== undefined && language !== undefined && timeZone !== undefined) {
        device = { name, language, timeZone };
      }
    }
  }

  let rotation: DisplayRotation | undefined;
  if ("display" in input) {
    const obj = asRecord(input.display, "display", issues);
    if (obj) {
      checkKeys(obj, ["rotation"], ["rotation"], "display", issues);
      if ("rotation" in obj) {
        const raw = obj.rotation;
        if (typeof raw !== "number" || !ROTATIONS.includes(raw)) {
          issue(issues, "invalid_value", "display.rotation", "Expected one of 0, 90, 180, 270");
        } else {
          rotation = raw as DisplayRotation;
        }
      }
    }
  }

  let editor: MiroliConfiguration["editor"] | undefined;
  if ("editor" in input) {
    const obj = asRecord(input.editor, "editor", issues);
    if (obj) {
      checkKeys(
        obj,
        ["showGrid", "snapToGrid", "gridSize"],
        ["showGrid", "snapToGrid", "gridSize"],
        "editor",
        issues,
      );
      const showGrid =
        "showGrid" in obj ? asBoolean(obj.showGrid, "editor.showGrid", issues) : undefined;
      const snapToGrid =
        "snapToGrid" in obj ? asBoolean(obj.snapToGrid, "editor.snapToGrid", issues) : undefined;
      let gridSize: number | undefined;
      if ("gridSize" in obj) {
        const raw = asFiniteNumber(obj.gridSize, "editor.gridSize", issues);
        if (raw !== undefined) {
          if (raw <= 0) issue(issues, "invalid_value", "editor.gridSize", "Must be positive");
          else gridSize = raw;
        }
      }
      if (showGrid !== undefined && snapToGrid !== undefined && gridSize !== undefined) {
        editor = { showGrid, snapToGrid, gridSize };
      }
    }
  }

  const activePageIdRaw = "activePageId" in input ? input.activePageId : undefined;
  const activePageId =
    activePageIdRaw === undefined ? undefined : asString(activePageIdRaw, "activePageId", issues);

  let pages: PageConfiguration[] | undefined;
  const pageIds = new Set<string>();
  if ("pages" in input) {
    if (!Array.isArray(input.pages)) {
      issue(issues, "invalid_type", "pages", "Expected an array");
    } else if (input.pages.length === 0) {
      issue(issues, "invalid_value", "pages", "Configuration must contain at least one page");
      pages = [];
    } else {
      const widgetCtx: WidgetParseContext = { seenWidgetIds: new Set() };
      const parsedPages: PageConfiguration[] = [];
      let ok = true;
      input.pages.forEach((rawPage, pageIndex) => {
        const pagePath = `pages[${pageIndex}]`;
        const obj = asRecord(rawPage, pagePath, issues);
        if (!obj) {
          ok = false;
          return;
        }
        const fields = ["id", "name", "background", "widgets"];
        checkKeys(obj, fields, fields, pagePath, issues);

        let id: string | undefined;
        if ("id" in obj) {
          const rawId = asNonBlankString(obj.id, `${pagePath}.id`, issues);
          if (rawId !== undefined) {
            if (!UUID_PATTERN.test(rawId)) {
              issue(issues, "invalid_value", `${pagePath}.id`, "Expected a UUID");
            } else if (pageIds.has(rawId.toLowerCase())) {
              issue(issues, "duplicate_id", `${pagePath}.id`, "Page id is already used");
            } else {
              pageIds.add(rawId.toLowerCase());
              id = rawId;
            }
          }
        }
        const name =
          "name" in obj ? asNonBlankString(obj.name, `${pagePath}.name`, issues) : undefined;

        let background: PageConfiguration["background"] | undefined;
        if ("background" in obj) {
          const bgObj = asRecord(obj.background, `${pagePath}.background`, issues);
          if (bgObj) {
            checkKeys(bgObj, ["color"], ["color"], `${pagePath}.background`, issues);
            const color =
              "color" in bgObj
                ? asColor(bgObj.color, `${pagePath}.background.color`, issues)
                : undefined;
            if (color !== undefined) background = { color };
          }
        }

        let widgets: WidgetInstance[] | undefined;
        if ("widgets" in obj) {
          if (!Array.isArray(obj.widgets)) {
            issue(issues, "invalid_type", `${pagePath}.widgets`, "Expected an array");
          } else {
            widgets = [];
            obj.widgets.forEach((rawWidget, widgetIndex) => {
              const widget = parseWidget(
                rawWidget,
                `${pagePath}.widgets[${widgetIndex}]`,
                issues,
                widgetCtx,
              );
              if (widget === undefined) ok = false;
              else widgets?.push(widget);
            });
          }
        }

        if (id === undefined || name === undefined || !background || !widgets) {
          ok = false;
          return;
        }
        parsedPages.push({ id, name, background, widgets });
      });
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
    !pages
  ) {
    return { success: false, issues };
  }

  return {
    success: true,
    value: {
      schemaVersion: CONFIGURATION_SCHEMA_VERSION,
      revision,
      device,
      display: { rotation },
      editor,
      activePageId,
      pages,
    },
  };
}
