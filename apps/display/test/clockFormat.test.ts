import {
  createDefaultSettings,
  isSettingVisible,
  parseSettingsSchema,
  parseWidgetManifest,
  resolveSettings,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";
import clockManifest from "../../../widgets/clock/manifest.json";
import {
  effectiveContext,
  formatClock,
  isNumericOffsetZone,
  nextBoundaryDelay,
} from "../../../widgets/clock/format";
import clockSettingsSchema, { type ClockSettings } from "../../../widgets/clock/settings";

function settings(overrides: Partial<ClockSettings> = {}): ClockSettings {
  return { ...createDefaultSettings(clockSettingsSchema), ...overrides };
}

const INSTANT = Date.parse("2026-12-29T20:45:00Z");

describe("clock contract (manifest and settings schema)", () => {
  it("accepts the real manifest and schema through the shared validators", () => {
    const manifest = parseWidgetManifest(clockManifest);
    expect(manifest.success).toBe(true);
    if (manifest.success) {
      expect(manifest.value.id).toBe("miroli.clock");
      expect(manifest.value.settingsVersion).toBe(1);
      expect(manifest.value.layout).toEqual({
        resizeMode: "responsive",
        defaultWidth: 400,
        defaultHeight: 150,
        minWidth: 150,
        minHeight: 60,
        lockAspectRatio: false,
      });
    }
    expect(parseSettingsSchema(clockSettingsSchema).success).toBe(true);
  });

  it("defaults match D8 for all 33 keys exactly", () => {
    const defaults = createDefaultSettings(clockSettingsSchema);
    expect(Object.keys(defaults)).toHaveLength(33);
    expect(defaults).toEqual({
      appearance: "classic",
      hourFormat: "24",
      showLeadingZero: true,
      showSeconds: false,
      blinkSeparator: false,
      showDate: true,
      showWeekday: true,
      weekdayFormat: "long",
      dateFormat: "long",
      showYear: false,
      textCase: "normal",
      showCity: false,
      cityName: "",
      useDeviceTimeZone: true,
      timeZone: "UTC",
      useDeviceLanguage: true,
      language: "ru-RU",
      timeFont: "inter",
      timeFontWeight: "300",
      timeFontSize: 100,
      timeColor: "#FFFFFF",
      secondsFontSize: 40,
      secondsColor: "#BDBDBD",
      dateFont: "inter",
      dateFontWeight: "400",
      dateFontSize: 25,
      dateColor: "#D0D0D0",
      cityFont: "inter",
      cityFontWeight: "400",
      cityFontSize: 20,
      cityColor: "#A0A0A0",
      horizontalAlignment: "center",
      verticalAlignment: "center",
    });
    expect(Object.hasOwn(clockSettingsSchema, "showAmPm")).toBe(false);
  });

  it("enforces range extremes and rejects invalid select values, even hidden ones", () => {
    const at = (patch: Record<string, unknown>) => resolveSettings(clockSettingsSchema, patch);
    expect(at({ timeFontSize: 50 }).success).toBe(true);
    expect(at({ timeFontSize: 100 }).success).toBe(true);
    expect(at({ timeFontSize: 49 }).success).toBe(false);
    expect(at({ timeFontSize: 101 }).success).toBe(false);
    expect(at({ secondsFontSize: 20 }).success).toBe(true);
    expect(at({ secondsFontSize: 100 }).success).toBe(true);
    expect(at({ secondsFontSize: 19 }).success).toBe(false);
    expect(at({ dateFontSize: 10 }).success).toBe(true);
    expect(at({ dateFontSize: 60 }).success).toBe(true);
    expect(at({ dateFontSize: 61 }).success).toBe(false);
    expect(at({ cityFontSize: 10 }).success).toBe(true);
    expect(at({ cityFontSize: 60 }).success).toBe(true);
    expect(at({ cityFontSize: 9 }).success).toBe(false);
    expect(at({ hourFormat: "25" }).success).toBe(false);
    expect(at({ appearance: "round" }).success).toBe(false);
    expect(at({ language: "ja-JP" }).success).toBe(false);
    // Hidden fields keep their values but are still validated.
    expect(at({ showDate: false, dateFormat: "iso" }).success).toBe(false);
    expect(at({ showSeconds: false, secondsFontSize: 500 }).success).toBe(false);
    const hidden = at({ showDate: false, dateFormat: "dot" });
    expect(hidden.success).toBe(true);
    if (hidden.success) expect(hidden.value.dateFormat).toBe("dot");
  });

  it("wires visibleWhen exactly as specified and leaves shared date styling always visible", () => {
    const schema = clockSettingsSchema;
    const visible = (field: string, values: Partial<ClockSettings>) =>
      isSettingVisible(schema, field, { ...createDefaultSettings(schema), ...values });
    expect(visible("weekdayFormat", { showWeekday: true })).toBe(true);
    expect(visible("weekdayFormat", { showWeekday: false })).toBe(false);
    expect(visible("dateFormat", { showDate: true })).toBe(true);
    expect(visible("dateFormat", { showDate: false })).toBe(false);
    expect(visible("showYear", { showDate: false })).toBe(false);
    expect(visible("secondsFontSize", { showSeconds: true })).toBe(true);
    expect(visible("secondsFontSize", { showSeconds: false })).toBe(false);
    expect(visible("secondsColor", { showSeconds: false })).toBe(false);
    expect(visible("cityName", { showCity: true })).toBe(true);
    expect(visible("cityName", { showCity: false })).toBe(false);
    expect(visible("cityFont", { showCity: false })).toBe(false);
    expect(visible("timeZone", { useDeviceTimeZone: false })).toBe(true);
    expect(visible("timeZone", { useDeviceTimeZone: true })).toBe(false);
    expect(visible("language", { useDeviceLanguage: false })).toBe(true);
    expect(visible("language", { useDeviceLanguage: true })).toBe(false);
    // Shared date/weekday styling stays accessible when only one is shown.
    expect(visible("textCase", { showDate: true, showWeekday: false })).toBe(true);
    expect(visible("textCase", { showDate: false, showWeekday: true })).toBe(true);
    expect(visible("dateFontSize", { showDate: false, showWeekday: true })).toBe(true);
  });
});

describe("clock formatting", () => {
  it("formats Moscow 23:45 Tuesday and Tokyo 05:45 Wednesday from one instant", () => {
    const moscow = formatClock(INSTANT, settings(), "ru-RU", "Europe/Moscow");
    expect(moscow).toMatchObject({
      hour: "23",
      minute: "45",
      weekday: "вторник",
      date: "29 декабря",
    });
    const tokyo = formatClock(INSTANT, settings(), "ru-RU", "Asia/Tokyo");
    expect(tokyo).toMatchObject({ hour: "05", minute: "45", weekday: "среда", date: "30 декабря" });
  });

  it("handles 12-hour clock without AM/PM and the leading-zero rule", () => {
    const at = (iso: string, overrides: Partial<ClockSettings> = {}) =>
      formatClock(Date.parse(iso), settings(overrides), "en-GB", "UTC");
    expect(at("2026-01-01T00:00:00Z")).toMatchObject({ hour: "00", minute: "00" });
    expect(at("2026-01-01T12:00:00Z")).toMatchObject({ hour: "12", minute: "00" });
    expect(at("2026-01-01T00:00:00Z", { hourFormat: "12" })).toMatchObject({ hour: "12" });
    expect(at("2026-01-01T12:00:00Z", { hourFormat: "12" })).toMatchObject({ hour: "12" });
    expect(at("2026-01-01T18:05:00Z", { hourFormat: "12" })).toMatchObject({ hour: "06" });
    expect(at("2026-01-01T18:05:00Z", { hourFormat: "12", showLeadingZero: false })).toMatchObject({
      hour: "6",
    });
    expect(at("2026-01-01T05:05:00Z", { showLeadingZero: false })).toMatchObject({ hour: "5" });
    expect(at("2026-01-01T00:05:00Z", { hourFormat: "12", showLeadingZero: false })).toMatchObject({
      hour: "12",
    });
    const noon12 = at("2026-01-01T12:05:37Z", { hourFormat: "12", showSeconds: true });
    expect(noon12.second).toBe("37");
    expect(noon12.hour).not.toContain("PM");
  });

  it("combines date and weekday independently across all four toggles", () => {
    const combos: Array<[Partial<ClockSettings>, boolean, boolean]> = [
      [{ showDate: true, showWeekday: true }, true, true],
      [{ showDate: true, showWeekday: false }, true, false],
      [{ showDate: false, showWeekday: true }, false, true],
      [{ showDate: false, showWeekday: false }, false, false],
    ];
    for (const [overrides, hasDate, hasWeekday] of combos) {
      const parts = formatClock(INSTANT, settings(overrides), "ru-RU", "Europe/Moscow");
      expect(parts.date !== "").toBe(hasDate);
      expect(parts.weekday !== "").toBe(hasWeekday);
    }
  });

  it("renders all five date formats, optional year and text case", () => {
    const at = (overrides: Partial<ClockSettings>) =>
      formatClock(INSTANT, settings(overrides), "ru-RU", "Europe/Moscow").date;
    expect(at({ dateFormat: "long" })).toBe("29 декабря");
    expect(at({ dateFormat: "short" })).toContain("дек");
    expect(at({ dateFormat: "short" })).toMatch(/^29 /);
    expect(at({ dateFormat: "dot" })).toBe("29.12");
    expect(at({ dateFormat: "dash" })).toBe("29-12");
    expect(at({ dateFormat: "slash" })).toBe("29/12");
    expect(at({ dateFormat: "long", showYear: true })).toBe("29 декабря 2026");
    expect(at({ dateFormat: "dot", showYear: true })).toBe("29.12.2026");
    expect(at({ dateFormat: "dash", showYear: true })).toBe("29-12-2026");
    const upper = formatClock(INSTANT, settings({ textCase: "upper" }), "ru-RU", "Europe/Moscow");
    expect(upper.weekday).toBe("ВТОРНИК");
    expect(upper.date).toBe("29 ДЕКАБРЯ");
    const lower = formatClock(
      INSTANT,
      settings({ textCase: "lower", weekdayFormat: "short" }),
      "ru-RU",
      "Europe/Moscow",
    );
    expect(lower.weekday).toBe(lower.weekday.toLocaleLowerCase("ru-RU"));
    const shortWeekday = formatClock(
      INSTANT,
      settings({ weekdayFormat: "short" }),
      "ru-RU",
      "Europe/Moscow",
    );
    expect(shortWeekday.weekday.length).toBeLessThan("вторник".length);
    expect(shortWeekday.weekday.length).toBeGreaterThan(0);
  });

  it("handles leap day, month and year boundaries in the instance zone", () => {
    const leap = formatClock(Date.parse("2024-02-29T12:00:00Z"), settings(), "ru-RU", "UTC");
    expect(leap).toMatchObject({ weekday: "четверг", date: "29 февраля" });
    const yearEnd = formatClock(Date.parse("2026-12-31T23:59:00Z"), settings(), "ru-RU", "UTC");
    expect(yearEnd).toMatchObject({ hour: "23", minute: "59", date: "31 декабря" });
    const yearStart = formatClock(
      Date.parse("2027-01-01T00:00:00Z"),
      settings({ showYear: true }),
      "ru-RU",
      "UTC",
    );
    expect(yearStart).toMatchObject({ hour: "00", date: "1 января 2027" });
    // Month boundary crossed by zone shift, not by UTC date.
    const shifted = formatClock(
      Date.parse("2026-01-31T21:30:00Z"),
      settings(),
      "ru-RU",
      "Europe/Moscow",
    );
    expect(shifted.date).toBe("1 февраля");
  });

  it("formats weekdays in all six individual locales without brittle space matching", () => {
    const expected: Array<[ClockSettings["language"], string, string]> = [
      ["ru-RU", "вторник", "декабря"],
      ["en-GB", "Tuesday", "December"],
      ["de-DE", "Dienstag", "Dezember"],
      ["fr-FR", "mardi", "décembre"],
      ["es-ES", "martes", "diciembre"],
      ["it-IT", "martedì", "dicembre"],
    ];
    for (const [language, weekday, month] of expected) {
      const parts = formatClock(
        INSTANT,
        settings({ useDeviceLanguage: false, language }),
        "ru-RU",
        "Europe/Moscow",
      );
      expect(parts.weekday).toBe(weekday);
      expect(parts.date).toContain(month);
    }
  });

  it("follows both DST transitions through Intl instead of fixed offsets", () => {
    const ny = (iso: string) =>
      formatClock(
        Date.parse(iso),
        settings({ showDate: false, showWeekday: false }),
        "en-GB",
        "America/New_York",
      );
    // Spring forward 2026-03-08: 2:00 EST becomes 3:00 EDT.
    expect(ny("2026-03-08T06:30:00Z")).toMatchObject({ hour: "01", minute: "30" });
    expect(ny("2026-03-08T07:30:00Z")).toMatchObject({ hour: "03", minute: "30" });
    // Fall back 2026-11-01: the 1:30 hour repeats in EDT then EST.
    expect(ny("2026-11-01T05:30:00Z")).toMatchObject({ hour: "01", minute: "30" });
    expect(ny("2026-11-01T06:30:00Z")).toMatchObject({ hour: "01", minute: "30" });
    expect(ny("2026-11-01T07:30:00Z")).toMatchObject({ hour: "02", minute: "30" });
  });

  it("rejects unknown and numeric-offset zones but never evaluates inactive overrides", () => {
    expect(() =>
      formatClock(
        INSTANT,
        settings({ useDeviceTimeZone: false, timeZone: "Nowhere/Special" }),
        "ru-RU",
        "UTC",
      ),
    ).toThrow(RangeError);
    for (const zone of ["+03:00", "-05:00", "\u221205:00", "UTC+3", ""]) {
      expect(isNumericOffsetZone(zone)).toBe(zone !== "");
      expect(() =>
        formatClock(
          INSTANT,
          settings({ useDeviceTimeZone: false, timeZone: zone }),
          "ru-RU",
          "UTC",
        ),
      ).toThrow(RangeError);
    }
    // Inactive garbage zone/language must not affect output.
    const inheritedZone = formatClock(
      INSTANT,
      settings({ useDeviceTimeZone: true, timeZone: "Nowhere/Special" }),
      "ru-RU",
      "Europe/Moscow",
    );
    expect(inheritedZone.hour).toBe("23");
    const inheritedLanguage = formatClock(
      INSTANT,
      settings({ useDeviceLanguage: true, language: "not-a-locale" as ClockSettings["language"] }),
      "ru-RU",
      "Europe/Moscow",
    );
    expect(inheritedLanguage.weekday).toBe("вторник");
    expect(
      effectiveContext(settings({ useDeviceTimeZone: false, timeZone: "Asia/Tokyo" }), "ru", "UTC"),
    ).toEqual({
      locale: "ru",
      timeZone: "Asia/Tokyo",
    });
  });

  it("computes the next-boundary delay for both periods", () => {
    const at = Date.parse("2026-01-01T12:45:37.250Z");
    expect(nextBoundaryDelay(at, true)).toBe(750);
    expect(nextBoundaryDelay(at, false)).toBe(22750);
    const boundary = Date.parse("2026-01-01T12:45:00.000Z");
    expect(nextBoundaryDelay(boundary, true)).toBe(1000);
    expect(nextBoundaryDelay(boundary, false)).toBe(60000);
  });
});

describe("localized digits and calendar literals (MC-003F1-R1)", () => {
  it("handles non-Latin device digits without parsing localized hours as ASCII", () => {
    const instant = Date.parse("2026-12-29T05:04:03Z");
    const locale = "ar-EG-u-nu-arab";
    const parts = formatClock(instant, settings({ showSeconds: true }), locale, "UTC");
    expect(parts).toMatchObject({ hour: "٠٥", minute: "٠٤", second: "٠٣" });
    expect(formatClock(instant, settings({ showLeadingZero: false }), locale, "UTC").hour).toBe(
      "٥",
    );
    expect(
      formatClock(
        Date.parse("2026-12-29T00:00:00Z"),
        settings({ showLeadingZero: false }),
        locale,
        "UTC",
      ).hour,
    ).toBe("٠");
  });

  it("keeps the language's separators for text dates", () => {
    for (const locale of ["de-DE", "es-ES"]) {
      const expected = new Intl.DateTimeFormat(locale, {
        timeZone: "UTC",
        day: "numeric",
        month: "long",
        year: "numeric",
      }).format(INSTANT);
      expect(formatClock(INSTANT, settings({ showYear: true }), locale, "UTC").date).toBe(expected);
    }
  });
});
