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

type Slot = "time" | "weekday" | "date";
type CachedFormat = {
  key: string;
  formatter: Intl.DateTimeFormat;
  zero: string;
};

/** Three bounded slots owned by one mounted clock. No shared cross-widget state. */
export type ClockFormatCache = Partial<Record<Slot, CachedFormat>>;

function getFormat(
  cache: ClockFormatCache,
  slot: Slot,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): CachedFormat {
  const key = JSON.stringify([locale, options]);
  const existing = cache[slot];
  if (existing?.key === key) return existing;
  const formatter = new Intl.DateTimeFormat(locale, options);
  // A localized hour is not necessarily ASCII. Keep the digits from Intl.
  const zero =
    slot === "time"
      ? new Intl.NumberFormat(locale, {
          numberingSystem: formatter.resolvedOptions().numberingSystem,
        }).format(0)
      : "";
  return (cache[slot] = { key, formatter, zero });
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
  cache: ClockFormatCache = {},
): ClockParts {
  const effective = effectiveContext(settings, deviceLocale, deviceTimeZone);
  const zone = effective.timeZone.trim();
  if (zone === "" || isNumericOffsetZone(zone)) {
    throw new RangeError("Invalid time zone");
  }
  const locale = effective.locale;
  const instant = new Date(nowMs);

  const timeFormat = getFormat(cache, "time", locale, {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    ...(settings.showSeconds ? { second: "2-digit" as const } : {}),
    hourCycle: settings.hourFormat === "24" ? "h23" : "h12",
  });
  const timeParts = timeFormat.formatter.formatToParts(instant);
  const twoDigits = partValue(timeParts, "hour");
  const { zero } = timeFormat;
  const hour =
    !settings.showLeadingZero && twoDigits !== zero && twoDigits.startsWith(zero)
      ? twoDigits.slice(zero.length)
      : twoDigits;
  const minute = partValue(timeParts, "minute");
  const second = settings.showSeconds ? partValue(timeParts, "second") : "";

  let weekday = "";
  if (settings.showWeekday) {
    const weekdayFormatter = getFormat(cache, "weekday", locale, {
      timeZone: zone,
      weekday: settings.weekdayFormat,
    });
    weekday = applyTextCase(
      partValue(weekdayFormatter.formatter.formatToParts(instant), "weekday"),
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
    const dateFormatter = getFormat(cache, "date", locale, {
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
    const parts = dateFormatter.formatter.formatToParts(instant);
    let assembled: string;
    if (numeric) {
      const separator =
        settings.dateFormat === "dot" ? "." : settings.dateFormat === "dash" ? "-" : "/";
      const fields = [partValue(parts, "day"), partValue(parts, "month")];
      if (settings.showYear) fields.push(partValue(parts, "year"));
      assembled = fields.join(separator);
    } else {
      // Preserve grammatical literals such as "29. Dezember" and "29 de diciembre".
      // Russian D3 deliberately omits the year suffix "г.".
      assembled = parts.map((part) => part.value).join("");
      if (settings.showYear && /^ru(?:-|$)/i.test(locale)) {
        assembled = assembled.replace(/\s*г\.?\s*$/u, "");
      }
    }
    date = applyTextCase(assembled, settings.textCase, locale);
  }

  return { hour, minute, second, weekday, date };
}
