import type { ClockSettings } from "./settings.js";

/**
 * Pure clock formatting (MC-003F1, D2–D4, D7). One instant, one effective
 * zone and one locale produce every visible part; all calendar elements of
 * a single render come from the same millisecond instant. No host clock,
 * fixed offsets or string-position parsing: `Intl.DateTimeFormat` with an
 * explicit zone and `formatToParts` only. Throws `RangeError` for an
 * unknown zone/locale so the caller can show a neutral placeholder.
 */

export interface EffectiveClockContext {
  readonly locale: string;
  readonly timeZone: string;
}

export interface ClockParts {
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
  readonly weekday: string;
  readonly date: string;
}

/** Inactive per-instance overrides are never evaluated (spec D4). */
export function effectiveContext(
  settings: ClockSettings,
  deviceLocale: string,
  deviceTimeZone: string,
): EffectiveClockContext {
  return {
    locale: settings.useDeviceLanguage ? deviceLocale : settings.language,
    timeZone: settings.useDeviceTimeZone ? deviceTimeZone : settings.timeZone,
  };
}

/**
 * Numeric UTC offsets (`UTC+3`, `+03:00`, `−05:00` with U+2212) are not
 * IANA identifiers. Reject them explicitly even where the host `Intl`
 * implementation would otherwise accept some offset spellings.
 */
export function isNumericOffsetZone(timeZone: string): boolean {
  const zone = timeZone.trim();
  return /^[+\-\u2212]/.test(zone) || /^UTC[+-]/i.test(zone) || /^GMT[+-]/i.test(zone);
}

function partValue(parts: Intl.DateTimeFormatPart[], type: string): string {
  const part = parts.find((candidate) => candidate.type === type);
  return part?.value ?? "";
}

function pad2(value: string): string {
  return value.length >= 2 ? value : value.padStart(2, "0");
}

export function applyTextCase(
  text: string,
  textCase: ClockSettings["textCase"],
  locale: string,
): string {
  if (textCase === "upper") {
    try {
      return text.toLocaleUpperCase(locale);
    } catch {
      return text.toUpperCase();
    }
  }
  if (textCase === "lower") {
    try {
      return text.toLocaleLowerCase(locale);
    } catch {
      return text.toLowerCase();
    }
  }
  return text;
}

/** Delay from `nowMs` to the next second/minute boundary (D7). */
export function nextBoundaryDelay(nowMs: number, showSeconds: boolean): number {
  const period = showSeconds ? 1000 : 60000;
  const remainder = ((nowMs % period) + period) % period;
  return remainder === 0 ? period : period - remainder;
}

export function formatClock(
  nowMs: number,
  settings: ClockSettings,
  deviceLocale: string,
  deviceTimeZone: string,
): ClockParts {
  const effective = effectiveContext(settings, deviceLocale, deviceTimeZone);
  const zone = effective.timeZone.trim();
  if (zone === "" || isNumericOffsetZone(zone)) {
    throw new RangeError("Invalid time zone");
  }
  const locale = effective.locale;
  const instant = new Date(nowMs);

  const timeFormatter = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
    ...(settings.showSeconds ? { second: "2-digit" as const } : {}),
    hourCycle: settings.hourFormat === "24" ? "h23" : "h12",
  });
  const timeParts = timeFormatter.formatToParts(instant);
  const rawHour = Number.parseInt(partValue(timeParts, "hour"), 10);
  let hour: string;
  if (settings.hourFormat === "24") {
    // h23 yields 0–23 (midnight is 0, never 24). Defensive modulo keeps a
    // host that reports 24 from leaking into the display.
    const hour24 = ((rawHour % 24) + 24) % 24;
    hour = settings.showLeadingZero ? pad2(String(hour24)) : String(hour24);
  } else {
    // h12 yields 1–12 (midnight and noon are 12, no day-period is shown).
    const hour12 = ((rawHour + 11) % 12) + 1;
    hour = settings.showLeadingZero ? pad2(String(hour12)) : String(hour12);
  }
  const minute = pad2(partValue(timeParts, "minute"));
  const second = settings.showSeconds ? pad2(partValue(timeParts, "second")) : "";

  let weekday = "";
  if (settings.showWeekday) {
    const weekdayFormatter = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      weekday: settings.weekdayFormat,
    });
    weekday = applyTextCase(
      partValue(weekdayFormatter.formatToParts(instant), "weekday"),
      settings.textCase,
      locale,
    );
  }

  let date = "";
  if (settings.showDate) {
    const numeric =
      settings.dateFormat === "dot" ||
      settings.dateFormat === "dash" ||
      settings.dateFormat === "slash";
    const dateFormatter = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      day: numeric ? "2-digit" : "numeric",
      month:
        settings.dateFormat === "long"
          ? "long"
          : settings.dateFormat === "short"
            ? "short"
            : "2-digit",
      ...(settings.showYear ? { year: "numeric" as const } : {}),
    });
    const parts = dateFormatter.formatToParts(instant);
    const day = partValue(parts, "day");
    const month = partValue(parts, "month");
    const year = settings.showYear ? partValue(parts, "year") : "";
    let assembled: string;
    let yearSeparator = " ";
    if (settings.dateFormat === "dot") {
      assembled = `${pad2(day)}.${pad2(month)}`;
      yearSeparator = ".";
    } else if (settings.dateFormat === "dash") {
      assembled = `${pad2(day)}-${pad2(month)}`;
      yearSeparator = "-";
    } else if (settings.dateFormat === "slash") {
      assembled = `${pad2(day)}/${pad2(month)}`;
      yearSeparator = "/";
    } else assembled = `${day} ${month}`;
    if (year !== "") assembled += `${yearSeparator}${year}`;
    date = applyTextCase(assembled, settings.textCase, locale);
  }

  return { hour, minute, second, weekday, date };
}
