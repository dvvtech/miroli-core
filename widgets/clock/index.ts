import type {
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetSize,
} from "@miroli/display/contracts";
import { formatClock, nextBoundaryDelay, type ClockParts } from "./format.js";
import type { ClockSettings } from "./settings.js";

/**
 * Built-in digital clock `miroli.clock` (MC-003F1, specification D1–D8).
 *
 * One managed one-shot timer per instance, aligned to the next second or
 * minute boundary; all parts of a render share one `Date.now()` instant.
 * Font loading and final text fitting are F2/F3: F1 uses system fallback
 * stacks and a simple proportional size estimate from the container.
 * No network, no direct `window` timers, no `innerHTML`.
 */

const HEALTH_INVALID_TIME_ZONE = "clock-invalid-time-zone";

const FONT_STACKS: Readonly<Record<string, string>> = {
  inter: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  roboto: 'Roboto, system-ui, -apple-system, "Segoe UI", sans-serif',
  montserrat: 'Montserrat, system-ui, -apple-system, "Segoe UI", sans-serif',
  "roboto-mono": '"Roboto Mono", ui-monospace, Consolas, monospace',
  digital: '"Roboto Mono", ui-monospace, Consolas, monospace',
};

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
      const metaVisible = settings.showDate || settings.showWeekday;
      let heightUnits = 1;
      if (settings.appearance !== "horizontal" && metaVisible) heightUnits += 0.3;
      if (cityVisible()) heightUnits += 0.24;
      let timePx = (height / heightUnits) * (settings.timeFontSize / 100);

      // Rough proportional fit (exact fitting is F3): tabular estimate of
      // the widest expected line, then scale the whole group down.
      const hourText = lastParts?.hour ?? (settings.hourFormat === "24" ? "00" : "12");
      const timeChars = hourText.length + 1 + 2 + (settings.showSeconds ? 3 : 0);
      let estimated = timePx * timeChars * 0.6;
      if (settings.appearance === "horizontal" && metaVisible) {
        const metaText =
          weekday.textContent && date.textContent
            ? Math.max(weekday.textContent.length, date.textContent.length)
            : (weekday.textContent?.length ?? 0) + (date.textContent?.length ?? 0);
        estimated += timePx * (settings.dateFontSize / 100) * metaText * 0.55;
      }
      if (estimated > width && estimated > 0) timePx *= width / estimated;
      if (cityVisible()) {
        const cityPx = timePx * (settings.cityFontSize / 100);
        const cityWidth = cityPx * current.settings.cityName.trim().length * 0.55;
        if (cityWidth > width && cityWidth > 0) timePx *= width / cityWidth;
      }
      timePx = Math.max(1, timePx);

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

      const timeFamily = FONT_STACKS[settings.timeFont] ?? FONT_STACKS.inter;
      for (const element of [hour, minute, sep1]) {
        element.style.fontFamily = timeFamily as string;
        element.style.fontWeight = settings.timeFontWeight;
        element.style.color = settings.timeColor;
      }
      for (const element of [sep2, second]) {
        element.style.fontFamily = timeFamily as string;
        element.style.fontWeight = settings.timeFontWeight;
        element.style.color = settings.secondsColor;
      }
      const dateFamily = FONT_STACKS[settings.dateFont] ?? FONT_STACKS.inter;
      for (const element of [weekday, date, metaSep]) {
        element.style.fontFamily = dateFamily as string;
        element.style.fontWeight = settings.dateFontWeight;
        element.style.color = settings.dateColor;
      }
      city.style.fontFamily = (FONT_STACKS[settings.cityFont] ?? FONT_STACKS.inter) as string;
      city.style.fontWeight = settings.cityFontWeight;
      city.style.color = settings.cityColor;

      setHidden(city, !cityVisible());
      setText(city, cityVisible() ? settings.cityName.trim() : "");
      setHidden(seconds, !settings.showSeconds);
      setHidden(meta, !(settings.showDate || settings.showWeekday));
      setHidden(weekday, !settings.showWeekday);
      setHidden(date, !settings.showDate);
      const metaSepVisible =
        settings.appearance !== "horizontal" && settings.showDate && settings.showWeekday;
      setHidden(metaSep, !metaSepVisible);
      applySizes();
    }

    function render(nowMs: number): void {
      if (destroyed) return;
      let parts: ClockParts;
      try {
        parts = formatClock(nowMs, current.settings, current.locale, current.timeZone);
      } catch {
        // Unknown/invalid active zone: never substitute a wrong time.
        // Show a neutral placeholder and report a safe health code only.
        setText(hour, "\u2014");
        setText(minute, "");
        setText(second, "");
        setText(weekday, "");
        setText(date, "");
        setHidden(sep1, true);
        setHidden(sep2, true);
        lastParts = undefined;
        if (!invalidZone) {
          invalidZone = true;
          current.health.setError(HEALTH_INVALID_TIME_ZONE);
        }
        return;
      }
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
      lastParts = parts;
    }

    function clearPending(): void {
      if (timerId !== undefined) {
        const id = timerId;
        timerId = undefined;
        current.timers.clearTimeout(id);
      }
    }

    function schedule(nowMs: number): void {
      clearPending();
      if (destroyed) return;
      const delay = nextBoundaryDelay(nowMs, current.settings.showSeconds);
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
        const showSecondsChanged = next.settings.showSeconds !== current.settings.showSeconds;
        current = next;
        size = next.size;
        applySettings();
        // Immediate content, but keep the pending boundary timer unless the
        // period itself changed (color/size-only updates never reschedule).
        render(Date.now());
        if (showSecondsChanged) {
          schedule(Date.now());
        } else if (timerId === undefined) {
          schedule(Date.now());
        }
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
