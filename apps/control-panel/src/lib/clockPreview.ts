import { createDefaultSettings } from "@miroli/shared";
import { formatClock } from "../../../../widgets/clock/format.js";
import clockSchema, { type ClockSettings } from "../../../../widgets/clock/settings.js";

/** In-memory only: defaults overlaid with correctly-typed stored values. */
export function resolveClockSettings(settings: Record<string, unknown>): ClockSettings {
  const base = createDefaultSettings(clockSchema) as unknown as Record<string, unknown>;
  for (const key of Object.keys(base)) {
    if (key in settings && typeof settings[key] === typeof base[key]) base[key] = settings[key];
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
