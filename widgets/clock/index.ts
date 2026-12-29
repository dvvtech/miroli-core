import type {
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetSize,
} from "@miroli/display/contracts";
import { ensureFontFace } from "@miroli/display/fonts";
import {
  formatClock,
  nextBoundaryDelay,
  type ClockFormatCache,
  type ClockParts,
} from "./format.js";
import { resolveClockFont } from "./fonts.js";
import type { ClockSettings } from "./settings.js";

/**
 * Built-in digital clock `miroli.clock` (MC-003F1/F2, specification D1–D8).
 *
 * One managed one-shot timer per instance, aligned to the next second or
 * minute boundary; all parts of a render share one `Date.now()` instant.
 * Local fonts load lazily through the shared Display font library with a
 * readable fallback stack while loading; final text fitting is F3 and
 * this stage only estimates sizes proportionally from the container.
 * No network, no direct `window` timers, no `innerHTML`.
 */

const HEALTH_INVALID_TIME_ZONE = "clock-invalid-time-zone";

const LAYOUT_KEYS: readonly (keyof ClockSettings)[] = [
  "appearance",
  "hourFormat",
  "showSeconds",
  "showCity",
  "cityName",
  "timeFont",
  "timeFontWeight",
  "timeFontSize",
  "secondsFontSize",
  "dateFont",
  "dateFontWeight",
  "dateFontSize",
  "cityFont",
  "cityFontWeight",
  "cityFontSize",
];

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

    function applySizes(): void {
      const settings = current.settings;
      const width = size.width > 0 && Number.isFinite(size.width) ? size.width : 400;
      const height = size.height > 0 && Number.isFinite(size.height) ? size.height : 150;
      // F1 only estimates line lengths. Use the freshly rendered text and
      // reserve two hour digits even at 9:59 with the leading zero disabled.
      const horizontal = settings.appearance === "horizontal";
      const dateRatio = settings.dateFontSize / 100;
      const cityRatio = settings.cityFontSize / 100;
      const dayLength = weekday.textContent?.length ?? 0;
      const dateLength = date.textContent?.length ?? 0;
      const lines = Number(dayLength > 0) + Number(dateLength > 0);
      const lineLength = horizontal
        ? Math.max(dayLength, dateLength)
        : dayLength + dateLength + (lines === 2 ? 2 : 0);
      const dateWidth = lineLength * dateRatio * 0.6;
      // The seven-segment digital face is much wider than proportional
      // fonts; reserve its real advance so seconds are not clipped.
      const timeWidth =
        settings.timeFont === "digital"
          ? 4.4 + (settings.showSeconds ? (1.1 * settings.secondsFontSize) / 100 : 0)
          : 3.1 + (settings.showSeconds ? (1.6 * settings.secondsFontSize) / 100 : 0);
      const cityWidth = (city.textContent?.length ?? 0) * cityRatio * 0.6;
      const widthUnits = Math.max(
        cityWidth,
        horizontal ? timeWidth + dateWidth : Math.max(timeWidth, dateWidth),
      );
      const heightUnits =
        (horizontal ? Math.max(1, lines * dateRatio) : 1 + (lines ? dateRatio : 0)) +
        (cityVisible() ? cityRatio : 0);
      const room = horizontal && lines > 0 ? Math.max(1, width - 8) : width;
      // Allow for the system fallback font’s line metrics until F3.
      const fit = Math.min(height / (1.2 * heightUnits), room / widthUnits);
      const timePx = Math.max(1, (fit * settings.timeFontSize) / 100);

      const datePx = timePx * (settings.dateFontSize / 100);
      const cityPx = timePx * (settings.cityFontSize / 100);
      const secondsPx = timePx * (settings.secondsFontSize / 100);

      hour.style.fontSize = px(timePx);
      minute.style.fontSize = px(timePx);
      sep1.style.fontSize = px(timePx);
      sep2.style.fontSize = px(secondsPx);
      second.style.fontSize = px(secondsPx);
      weekday.style.fontSize = px(datePx);
      date.style.fontSize = px(datePx);
      metaSep.style.fontSize = px(datePx);
      city.style.fontSize = px(cityPx);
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
          applySizes();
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

    function render(nowMs: number, layoutChanged = false): void {
      if (destroyed) return;
      let parts: ClockParts;
      try {
        parts = formatClock(nowMs, current.settings, current.locale, current.timeZone, cache);
      } catch {
        // Unknown/invalid active zone: never substitute a wrong time.
        // Show a neutral placeholder and report a safe health code only.
        setText(hour, "\u2014");
        setText(minute, "");
        setText(second, "");
        setText(weekday, "");
        setText(date, "");
        setHidden(meta, true);
        setHidden(sep1, true);
        setHidden(sep2, true);
        if (!invalidZone || layoutChanged) applySizes();
        lastParts = undefined;
        if (!invalidZone) {
          invalidZone = true;
          current.health.setError(HEALTH_INVALID_TIME_ZONE);
          ensureFonts();
        }
        return;
      }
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
      if (layoutChanged || parts.date !== lastParts?.date || parts.weekday !== lastParts?.weekday) {
        applySizes();
        ensureFonts();
      }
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
        const layoutChanged =
          size.width !== next.size.width ||
          size.height !== next.size.height ||
          LAYOUT_KEYS.some((key) => previous[key] !== next.settings[key]);
        current = next;
        size = next.size;
        applySettings();
        // Immediate content, but keep the pending boundary timer unless the
        // period itself changed (color/size-only updates never reschedule).
        const now = Date.now();
        render(now, layoutChanged);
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
