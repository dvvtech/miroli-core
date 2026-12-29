import type {
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetSize,
} from "@miroli/display/contracts";
import { ensureFontFace } from "@miroli/display/fonts";
import {
  effectiveContext,
  formatClock,
  nextBoundaryDelay,
  type ClockFormatCache,
  type ClockParts,
} from "./format.js";
import { resolveClockFont } from "./fonts.js";
import {
  createClockLayoutComputer,
  createTextMeasurer,
  type ClockLayoutComputer,
  type ClockLayoutInput,
  type ClockTextMeasurer,
} from "./layout.js";
import type { ClockSettings } from "./settings.js";

/**
 * Built-in digital clock `miroli.clock` (MC-003F1/F2/F3, specification D1–D8).
 *
 * One managed one-shot timer per instance, aligned to the next second or
 * minute boundary; all parts of a render share one `Date.now()` instant.
 * Local fonts load lazily through the shared Display font library with a
 * readable fallback stack while loading. Text fitting lives in
 * `layout.ts`: measured composition sizes with a stable time reserve
 * (`layout.ts` header), recomputed only when the layout key changes —
 * never on ordinary ticks, repaints or moves.
 * No network, no direct `window` timers, no `innerHTML`.
 */

const HEALTH_INVALID_TIME_ZONE = "clock-invalid-time-zone";

function createElement(doc: Document, className: string, text = ""): HTMLElement {
  const element = doc.createElement("span");
  element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function setText(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

function setHidden(element: HTMLElement, hidden: boolean): void {
  if (element.hidden !== hidden) element.hidden = hidden;
}

function px(value: number): string {
  return `${Math.max(0, value)}px`;
}

const clockDefinition: WidgetDefinition<ClockSettings> = {
  mount(context) {
    const doc = context.container.ownerDocument ?? document;
    let current: WidgetContext<ClockSettings> = context;
    let size: WidgetSize = context.size;
    let destroyed = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let invalidZone = false;
    let fontGeneration = 0;
    let lastFontKey: string | undefined;
    const cache: ClockFormatCache = {};
    let lastParts: ClockParts | undefined;
    const textMeasurer: ClockTextMeasurer = createTextMeasurer(doc, context.container);
    const layoutComputer: ClockLayoutComputer = createClockLayoutComputer(textMeasurer);
    let lastLayoutKey: string | undefined;
    let digitsForLocale: { locale: string; digits: readonly string[] } | undefined;

    function localeDigits(locale: string): readonly string[] {
      if (digitsForLocale?.locale === locale) return digitsForLocale.digits;
      let digits: string[];
      try {
        const formatter = new Intl.NumberFormat(locale);
        digits = Array.from({ length: 10 }, (_, i) => formatter.format(i));
      } catch {
        digits = [..."0123456789"];
      }
      digitsForLocale = { locale, digits };
      return digits;
    }

    const root = doc.createElement("div");
    root.className = "clock-root";
    const city = createElement(doc, "clock-city");
    const body = doc.createElement("div");
    body.className = "clock-body";
    const time = doc.createElement("span");
    time.className = "clock-time";
    const hour = createElement(doc, "clock-hour");
    const sep1 = createElement(doc, "clock-sep", ":");
    const minute = createElement(doc, "clock-minute");
    const seconds = doc.createElement("span");
    seconds.className = "clock-seconds";
    const sep2 = createElement(doc, "clock-sep", ":");
    const second = createElement(doc, "clock-second");
    seconds.append(sep2, second);
    time.append(hour, sep1, minute, seconds);
    const meta = doc.createElement("span");
    meta.className = "clock-meta";
    const weekday = createElement(doc, "clock-weekday");
    const metaSep = createElement(doc, "clock-meta-sep", ", ");
    const date = createElement(doc, "clock-date");
    meta.append(weekday, metaSep, date);
    body.append(time, meta);
    root.append(city, body);
    context.container.append(root);

    function cityVisible(): boolean {
      return current.settings.showCity && current.settings.cityName.trim() !== "";
    }

    function applySizes(force = false): void {
      if (destroyed) return;
      const settings = current.settings;
      const { locale } = effectiveContext(settings, current.locale, current.timeZone);
      const cityText = cityVisible() ? settings.cityName.trim() : "";
      const timeFont = resolveClockFont(settings.timeFont, settings.timeFontWeight);
      const dateFont = resolveClockFont(settings.dateFont, settings.dateFontWeight);
      const cityFont = resolveClockFont(settings.cityFont, settings.cityFontWeight);
      // The layout key covers everything that can change the measured
      // geometry: size, composition, formats, rendered date/weekday and
      // city texts, effective locale/zone state and every font/size
      // setting. Alignment and colors are absent on purpose — they only
      // move or repaint the group. Ordinary ticks keep the same key.
      const key = JSON.stringify([
        size.width,
        size.height,
        settings.appearance,
        settings.hourFormat,
        settings.showLeadingZero,
        settings.showSeconds,
        settings.showDate,
        settings.showWeekday,
        settings.weekdayFormat,
        settings.dateFormat,
        settings.showYear,
        settings.textCase,
        weekday.textContent ?? "",
        date.textContent ?? "",
        cityText,
        locale,
        invalidZone,
        settings.timeFontSize,
        settings.secondsFontSize,
        settings.dateFontSize,
        settings.cityFontSize,
        timeFont.stack,
        timeFont.weight,
        dateFont.stack,
        dateFont.weight,
        cityFont.stack,
        cityFont.weight,
        sep1.textContent ?? ":",
      ]);
      if (!force && key === lastLayoutKey) return;
      const input: ClockLayoutInput = {
        appearance: settings.appearance,
        hourFormat: settings.hourFormat,
        showLeadingZero: settings.showLeadingZero,
        showSeconds: settings.showSeconds,
        showWeekday: settings.showWeekday && !invalidZone,
        showDate: settings.showDate && !invalidZone,
        weekdayText: weekday.textContent ?? "",
        dateText: date.textContent ?? "",
        cityText,
        separatorText: sep1.textContent ?? ":",
        digits: localeDigits(locale),
        invalidZone,
        timeFontSize: settings.timeFontSize,
        secondsFontSize: settings.secondsFontSize,
        dateFontSize: settings.dateFontSize,
        cityFontSize: settings.cityFontSize,
        timeFont: { family: timeFont.stack, weight: timeFont.weight },
        dateFont: { family: dateFont.stack, weight: dateFont.weight },
        cityFont: { family: cityFont.stack, weight: cityFont.weight },
        width: size.width,
        height: size.height,
      };
      const result = layoutComputer.compute(input);
      // No usable area (zero/invalid size): keep the last good sizes and
      // do not record the failed key, so a later usable size recomputes.
      if (!result) return;
      lastLayoutKey = key;

      hour.style.fontSize = px(result.timePx);
      minute.style.fontSize = px(result.timePx);
      sep1.style.fontSize = px(result.timePx);
      sep2.style.fontSize = px(result.secondsPx);
      second.style.fontSize = px(result.secondsPx);
      weekday.style.fontSize = px(result.datePx);
      date.style.fontSize = px(result.datePx);
      metaSep.style.fontSize = px(result.datePx);
      city.style.fontSize = px(result.cityPx);
      seconds.style.fontSize = px(result.secondsPx);
      // Extended seconds may be as large as the minutes. Keep their
      // inset inside the main line instead of growing the flex row.
      const spare = (result.timePx - result.secondsPx) * result.timeLineHeight;
      seconds.style.paddingTop = px(
        settings.appearance === "extended" && !invalidZone
          ? Math.min(0.18 * result.secondsPx, spare / 2)
          : 0,
      );

      // Stable reserves: the hour box is right-aligned inside the widest
      // hour string, so a one-digit hour (leading zero suppressed) ends
      // where a two-digit hour ends; minute/second boxes keep every
      // following block at a fixed offset while the values tick.
      hour.style.minWidth = px(result.hourReservePx);
      minute.style.minWidth = px(result.minuteReservePx);
      second.style.minWidth = px(result.secondReservePx);

      hour.style.lineHeight = String(result.timeLineHeight);
      minute.style.lineHeight = String(result.timeLineHeight);
      sep1.style.lineHeight = String(result.timeLineHeight);
      sep2.style.lineHeight = String(result.timeLineHeight);
      second.style.lineHeight = String(result.timeLineHeight);
      weekday.style.lineHeight = String(result.dateLineHeight);
      date.style.lineHeight = String(result.dateLineHeight);
      metaSep.style.lineHeight = String(result.dateLineHeight);
      city.style.lineHeight = String(result.cityLineHeight);

      root.style.gap = cityText === "" ? "0px" : px(result.rowGapPx);
      if (settings.appearance === "horizontal") {
        body.style.columnGap = px(result.columnGapPx);
        body.style.rowGap = "0px";
        meta.style.rowGap = px(result.metaLineGapPx);
      } else {
        body.style.rowGap = px(result.rowGapPx);
        body.style.columnGap = "0px";
        meta.style.rowGap = "0px";
      }
    }

    function applyFontStyles(): void {
      const settings = current.settings;
      const time = resolveClockFont(settings.timeFont, settings.timeFontWeight);
      for (const element of [hour, minute, sep1]) {
        element.style.fontFamily = time.stack;
        element.style.fontWeight = String(time.weight);
        element.style.color = settings.timeColor;
      }
      for (const element of [sep2, second]) {
        element.style.fontFamily = time.stack;
        element.style.fontWeight = String(time.weight);
        element.style.color = settings.secondsColor;
      }
      const dateFont = resolveClockFont(settings.dateFont, settings.dateFontWeight);
      for (const element of [weekday, date, metaSep]) {
        element.style.fontFamily = dateFont.stack;
        element.style.fontWeight = String(dateFont.weight);
        element.style.color = settings.dateColor;
      }
      const cityFont = resolveClockFont(settings.cityFont, settings.cityFontWeight);
      city.style.fontFamily = cityFont.stack;
      city.style.fontWeight = String(cityFont.weight);
      city.style.color = settings.cityColor;
    }

    /**
     * Lazily load the fonts the current settings actually use. Repeated
     * updates/ticks with the same font key never re-request; a stale
     * completion (newer request, destroy, or aborted signal) is ignored.
     * Failures keep the fallback stack and never touch health.
     */
    function ensureFonts(): void {
      const settings = current.settings;
      // Sample text is the actually rendered glyphs of each group, so only
      // the unicode-range subsets needed right now are fetched.
      const groups: Array<{ id: string; weight: string; text: string }> = [
        {
          id: settings.timeFont,
          weight: settings.timeFontWeight,
          text: invalidZone ? "—" : ":0123456789",
        },
      ];
      if (settings.showDate || settings.showWeekday) {
        groups.push({
          id: settings.dateFont,
          weight: settings.dateFontWeight,
          text: `${weekday.textContent ?? ""}${metaSep.hidden ? "" : ", "}${date.textContent ?? ""}`,
        });
      }
      if (cityVisible()) {
        groups.push({
          id: settings.cityFont,
          weight: settings.cityFontWeight,
          text: city.textContent ?? settings.cityName,
        });
      }
      const resolved = groups.map((group) => ({
        font: resolveClockFont(group.id, group.weight),
        text: group.text,
      }));
      // The same family can need a new subset after a language or city change.
      const key = JSON.stringify(
        resolved.map(({ font, text }) => [font.definition.id, font.weight, text]),
      );
      if (key === lastFontKey) return;
      lastFontKey = key;
      const generation = ++fontGeneration;
      void Promise.allSettled(
        resolved.map(({ font, text }) => ensureFontFace(font.definition, font.weight, doc, text)),
      )
        .then(async (results) => {
          // Also wait for lazy subset loads triggered by the rendered text
          // itself (faces may already be cached by another instance).
          await doc.fonts?.ready;
          if (destroyed || generation !== fontGeneration || current.signal.aborted) return;
          if (results.some((result) => result.status === "rejected"))
            current.logger.warn("clock-font-load-failed");
          applyFontStyles();
          // Metrics taken with the fallback stack are now stale.
          layoutComputer.clear();
          applySizes(true);
        })
        .catch(() => {
          if (destroyed || generation !== fontGeneration || current.signal.aborted) return;
          current.logger.warn("clock-font-load-failed");
        });
    }

    function applySettings(): void {
      const settings = current.settings;
      root.dataset.appearance = settings.appearance;
      root.dataset.blink = settings.blinkSeparator ? "true" : "false";
      root.style.alignItems =
        settings.horizontalAlignment === "left"
          ? "flex-start"
          : settings.horizontalAlignment === "right"
            ? "flex-end"
            : "center";
      root.style.justifyContent =
        settings.verticalAlignment === "top"
          ? "flex-start"
          : settings.verticalAlignment === "bottom"
            ? "flex-end"
            : "center";

      applyFontStyles();

      setHidden(city, !cityVisible());
      setText(city, cityVisible() ? settings.cityName.trim() : "");
      setHidden(seconds, !settings.showSeconds);
      setHidden(weekday, !settings.showWeekday);
      setHidden(date, !settings.showDate);
      const metaSepVisible =
        settings.appearance !== "horizontal" && settings.showDate && settings.showWeekday;
      setHidden(metaSep, !metaSepVisible);
    }

    function render(nowMs: number): void {
      if (destroyed) return;
      let parts: ClockParts;
      try {
        parts = formatClock(nowMs, current.settings, current.locale, current.timeZone, cache);
      } catch {
        // Unknown/invalid active zone: never substitute a wrong time.
        // Show a neutral placeholder and report a safe health code only.
        const wasInvalid = invalidZone;
        invalidZone = true;
        setText(hour, "\u2014");
        setText(minute, "");
        setText(second, "");
        setText(weekday, "");
        setText(date, "");
        setHidden(meta, true);
        setHidden(sep1, true);
        setHidden(sep2, true);
        applySizes();
        lastParts = undefined;
        if (!wasInvalid) {
          current.health.setError(HEALTH_INVALID_TIME_ZONE);
          ensureFonts();
        }
        return;
      }
      const dateChanged =
        parts.date !== lastParts?.date || parts.weekday !== lastParts?.weekday || invalidZone;
      setHidden(meta, !(current.settings.showDate || current.settings.showWeekday));
      setHidden(sep1, false);
      setHidden(sep2, !current.settings.showSeconds);
      setText(hour, parts.hour);
      setText(minute, parts.minute);
      setText(second, current.settings.showSeconds ? parts.second : "");
      setText(weekday, current.settings.showWeekday ? parts.weekday : "");
      setText(date, current.settings.showDate ? parts.date : "");
      if (invalidZone) {
        invalidZone = false;
        current.health.setOk();
      }
      // `applySizes` itself decides from the layout key whether anything
      // measurable changed; a plain tick within one date never measures.
      applySizes();
      if (dateChanged) ensureFonts();
      lastParts = parts;
    }

    function clearPending(): void {
      if (timerId !== undefined) {
        const id = timerId;
        timerId = undefined;
        current.timers.clearTimeout(id);
      }
    }

    function schedule(renderedAt: number): void {
      clearPending();
      if (destroyed || doc.hidden) return;
      const nowMs = Date.now();
      const period = current.settings.showSeconds ? 1000 : 60000;
      // A slow first render may cross the boundary. Refresh immediately
      // instead of displaying the previous minute for another full period.
      const delay =
        Math.floor(renderedAt / period) === Math.floor(nowMs / period)
          ? nextBoundaryDelay(nowMs, current.settings.showSeconds)
          : 0;
      timerId = current.timers.setTimeout(() => {
        timerId = undefined;
        if (destroyed) return;
        const now = Date.now();
        render(now);
        schedule(now);
      }, delay);
    }

    function refreshAndSchedule(): void {
      const now = Date.now();
      render(now);
      schedule(now);
    }

    function onVisibilityChange(): void {
      if (destroyed) return;
      if (doc.hidden) {
        clearPending();
        return;
      }
      refreshAndSchedule();
    }

    function cleanup(): void {
      if (destroyed) return;
      destroyed = true;
      fontGeneration += 1;
      layoutComputer.clear();
      textMeasurer.dispose?.();
      clearPending();
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      root.remove();
    }

    doc.addEventListener("visibilitychange", onVisibilityChange);
    if (context.signal) {
      context.signal.addEventListener("abort", cleanup, { once: true });
    }

    applySettings();
    refreshAndSchedule();

    const controller: WidgetController<ClockSettings> = {
      update(next) {
        if (destroyed) return;
        const previous = current.settings;
        const showSecondsChanged = next.settings.showSeconds !== previous.showSeconds;
        current = next;
        size = next.size;
        applySettings();
        // Immediate content, but keep the pending boundary timer unless the
        // period itself changed (color/size-only updates never reschedule).
        const now = Date.now();
        render(now);
        ensureFonts();
        if (showSecondsChanged || timerId === undefined) schedule(now);
      },
      resize(nextSize) {
        if (destroyed) return;
        size = nextSize;
        applySizes();
      },
      destroy() {
        cleanup();
      },
    };
    return controller;
  },
};

export default clockDefinition;
