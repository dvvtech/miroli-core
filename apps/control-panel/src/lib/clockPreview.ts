import { createDefaultSettings } from "@miroli/shared";
import { formatClock } from "../../../../widgets/clock/format.js";
import clockSchema, { type ClockSettings } from "../../../../widgets/clock/settings.js";

const ENUM_FIELDS: Record<string, readonly string[]> = {
  appearance: ["classic", "horizontal", "extended"],
  hourFormat: ["12", "24"],
  weekdayFormat: ["long", "short"],
  dateFormat: ["long", "short", "dot", "dash", "slash"],
  textCase: ["normal", "upper", "lower"],
  timeFont: ["inter", "roboto", "montserrat", "roboto-mono", "digital"],
  dateFont: ["inter", "roboto", "montserrat", "roboto-mono"],
  cityFont: ["inter", "roboto", "montserrat", "roboto-mono"],
  horizontalAlignment: ["left", "center", "right"],
  verticalAlignment: ["top", "center", "bottom"],
};
const SUPPORTED_COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** In-memory only: defaults overlaid with correctly-typed stored values. */
export function resolveClockSettings(settings: Record<string, unknown>): ClockSettings {
  const defaults = createDefaultSettings(clockSchema) as unknown as Record<string, unknown>;
  const base: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(base)) {
    if (key in settings && typeof settings[key] === typeof base[key]) base[key] = settings[key];
  }
  // Safe path for invalid stored values: enums/colors outside the schema
  // fall back to defaults instead of reaching the formatter.
  for (const [key, allowed] of Object.entries(ENUM_FIELDS)) {
    if (typeof base[key] !== "string" || !allowed.includes(base[key] as string))
      base[key] = defaults[key];
  }
  for (const key of ["timeColor", "secondsColor", "dateColor", "cityColor"]) {
    const v = base[key];
    if (v !== "transparent" && !(typeof v === "string" && SUPPORTED_COLOR.test(v)))
      base[key] = defaults[key];
  }
  for (const key of ["timeFontSize", "secondsFontSize", "dateFontSize", "cityFontSize"]) {
    const v = base[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) base[key] = defaults[key];
  }
  return base as unknown as ClockSettings;
}

export interface ClockPreviewText {
  time: string;
  seconds: string;
  dateLine: string;
  city: string;
  error: boolean;
}

export function clockPreviewText(
  nowMs: number,
  settings: Record<string, unknown>,
  deviceLanguage: string,
  deviceTimeZone: string,
): ClockPreviewText {
  try {
    const resolved = resolveClockSettings(settings);
    const parts = formatClock(nowMs, resolved, deviceLanguage, deviceTimeZone);
    const meta = [parts.weekday, parts.date].filter(Boolean).join(", ");
    return {
      time: `${parts.hour}:${parts.minute}`,
      seconds: parts.second,
      dateLine: meta,
      city: resolved.showCity ? resolved.cityName : "",
      error: false,
    };
  } catch {
    return { time: "", seconds: "", dateLine: "", city: "", error: true };
  }
}

export function clockFontStack(id: unknown): string {
  switch (id) {
    case "roboto":
      return '"Miroli Roboto", Roboto, sans-serif';
    case "montserrat":
      return '"Miroli Montserrat", Montserrat, sans-serif';
    case "roboto-mono":
      return '"Miroli Roboto Mono", "Roboto Mono", monospace';
    case "digital":
      return '"Miroli Digital 7Seg", "Roboto Mono", monospace';
    default:
      return '"Panel Inter", Inter, system-ui, sans-serif';
  }
}

export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
export function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
export function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}
