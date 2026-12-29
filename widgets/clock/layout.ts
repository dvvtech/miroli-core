import type { ClockSettings } from "./settings.js";

/**
 * Measured text fitting for the built-in clock (MC-003F3, spec D5–D6).
 *
 * Instead of estimating widths from character counts, every visible string
 * of the chosen composition is measured through a `ClockTextMeasurer` —
 * in the browser a hidden DOM span using the real family, resolved
 * weight and `tabular-nums` (canvas metrics only for ascent/descent);
 * in jsdom tests a deterministic fake. Unit
 * metrics are measured once at a reference size and cached (bounded,
 * per instance); the analytic optimum under the linear model is then
 * verified — and if necessary corrected — with measurements at the
 * actual size, because font hinting makes widths only approximately
 * linear. The search is bounded to a few verification passes.
 *
 * Stability: the time reserve is computed from every hour/minute/second
 * string the locale and settings can produce (both hour formats, one-
 * and two-digit hours), never from the currently displayed string, so
 * ordinary ticks cannot move separators or neighbouring blocks.
 */

export interface ClockFontSpec {
  /** Full CSS font-family stack as applied to the DOM elements. */
  readonly family: string;
  /** Resolved (nearest real) weight. */
  readonly weight: number;
}

export interface MeasuredText {
  readonly width: number;
  readonly ascent: number;
  readonly descent: number;
}

export interface ClockTextMeasurer {
  measure(text: string, font: ClockFontSpec, fontSizePx: number): MeasuredText;
  /** Release any owned measurement nodes/context. Optional for fakes. */
  dispose?(): void;
}

/** Gaps are fixed proportions of the final time size, so they scale with it. */
export const CLOCK_ROW_GAP_RATIO = 0.08;
export const CLOCK_COLUMN_GAP_RATIO = 0.12;
export const CLOCK_META_LINE_GAP_RATIO = 0.1;

const REFERENCE_SIZE = 100;
export const CLOCK_MEASURE_CACHE_LIMIT = 512;
const MAX_VERIFY_PASSES = 8;

export interface ClockLayoutInput {
  readonly appearance: ClockSettings["appearance"];
  readonly hourFormat: ClockSettings["hourFormat"];
  readonly showLeadingZero: boolean;
  readonly showSeconds: boolean;
  readonly showWeekday: boolean;
  readonly showDate: boolean;
  readonly weekdayText: string;
  readonly dateText: string;
  readonly cityText: string;
  /** Separator glyph actually rendered between hours and minutes. */
  readonly separatorText: string;
  /** Locale digits for 0..9 (from `Intl.NumberFormat` of the effective locale). */
  readonly digits: readonly string[];
  readonly invalidZone: boolean;
  readonly timeFontSize: number;
  readonly secondsFontSize: number;
  readonly dateFontSize: number;
  readonly cityFontSize: number;
  readonly timeFont: ClockFontSpec;
  readonly dateFont: ClockFontSpec;
  readonly cityFont: ClockFontSpec;
  readonly width: number;
  readonly height: number;
}

export interface ClockLayoutResult {
  /** Final sizes in logical pixels, after applying every percentage. */
  readonly timePx: number;
  readonly secondsPx: number;
  readonly datePx: number;
  readonly cityPx: number;
  /** Reserved widths (logical px) kept constant while the time ticks. */
  readonly hourReservePx: number;
  readonly minuteReservePx: number;
  readonly secondReservePx: number;
  readonly separatorPx: number;
  readonly secondsSeparatorPx: number;
  /** Line-height factors (ascent+descent over font size) per group. */
  readonly timeLineHeight: number;
  readonly dateLineHeight: number;
  readonly cityLineHeight: number;
  readonly rowGapPx: number;
  readonly columnGapPx: number;
  readonly metaLineGapPx: number;
  /** Totals of the fitted composition at the returned sizes. */
  readonly totalWidthPx: number;
  readonly totalHeightPx: number;
  /** Width/height coefficients per 1 px of time size (linear model). */
  readonly widthPerTimePx: number;
  readonly heightPerTimePx: number;
}

export interface ClockLayoutComputer {
  compute(input: ClockLayoutInput): ClockLayoutResult | null;
  /** Drop every cached measurement (e.g. after a font file loaded). */
  clear(): void;
  readonly cacheSize: number;
}

interface Reserve {
  readonly text: string;
  readonly widthPerEm: number;
}

function positive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function twoDigit(digits: readonly string[], value: number): string {
  const tens = digits[Math.floor(value / 10)] ?? "0";
  const ones = digits[value % 10] ?? "0";
  return `${tens}${ones}`;
}

/**
 * Browser measurer. Widths come from a single reused hidden DOM span
 * inside the widget's shadow tree (appended to `mount`, absolutely
 * positioned, never painted): it is the only measurement that applies
 * `font-variant-numeric: tabular-nums` exactly like the rendered text —
 * measured in Chromium, canvas `measureText` ignores tabular figures
 * (no `fontVariantNumeric` on the 2D context) and reads ~1% narrower
 * than DOM text, which overflowed the fit. Ascent/descent (line-height
 * factors) come from a detached 2D canvas; where no canvas exists at
 * all (jsdom) the canvas width is the fallback, and a coarse estimate
 * only remains for hosts with neither.
 */
export function createTextMeasurer(doc: Document, mount?: HTMLElement): ClockTextMeasurer {
  let ctx: CanvasRenderingContext2D | null | undefined;
  let span: HTMLSpanElement | null | undefined;
  let square: HTMLSpanElement | null | undefined;
  function context(): CanvasRenderingContext2D | null {
    if (ctx !== undefined) return ctx;
    try {
      ctx = doc.createElement("canvas").getContext("2d");
    } catch {
      ctx = null;
    }
    return ctx;
  }
  function ensureSpans(): boolean {
    if (span === undefined) {
      span = null;
      square = null;
      if (mount) {
        try {
          const el = doc.createElement("span");
          el.setAttribute("aria-hidden", "true");
          el.style.position = "absolute";
          el.style.left = "0";
          el.style.top = "0";
          el.style.visibility = "hidden";
          el.style.whiteSpace = "nowrap";
          el.style.pointerEvents = "none";
          el.style.setProperty("font-variant-numeric", "tabular-nums");
          el.style.setProperty("letter-spacing", "normal");
          el.style.lineHeight = "1";
          const sq = doc.createElement("span");
          sq.setAttribute("aria-hidden", "true");
          sq.style.position = "absolute";
          sq.style.left = "0";
          sq.style.top = "0";
          sq.style.visibility = "hidden";
          sq.style.width = "100px";
          sq.style.height = "100px";
          mount.append(el, sq);
          span = el;
          square = sq;
        } catch {
          span = null;
          square = null;
        }
      }
    }
    return span !== null && square !== null;
  }
  function measureSpan(text: string, font: ClockFontSpec, fontSizePx: number): number | null {
    if (!ensureSpans() || !span || !square) return null;
    span.style.fontFamily = font.family;
    span.style.fontWeight = String(font.weight);
    span.style.fontSize = `${fontSizePx}px`;
    span.style.height = `${fontSizePx}px`;
    span.textContent = text;
    const rect = span.getBoundingClientRect();
    // Placement may scale/rotate the whole canvas; rects are post-transform
    // while the layout contract is pre-transform logical pixels. For a
    // uniform scale s and rotation θ the square probe's bounding box side
    // is 100*s*(|cosθ|+|sinθ|); the text box (local width W, height set to
    // fontSizePx) has bbW+bbH = s*(|cosθ|+|sinθ|)*(W+fontSizePx). Dividing
    // out the probe factor yields W in logical pixels at any rotation.
    const sq = square.getBoundingClientRect();
    const factor = (sq.width + sq.height) / 200;
    if (!(factor > 0)) return null;
    const width = (rect.width + rect.height) / factor - fontSizePx;
    return width > 0 || text === "" ? Math.max(0, width) : null;
  }
  return {
    measure(text, font, fontSizePx) {
      const domWidth = measureSpan(text, font, fontSizePx);
      const runtime = context();
      if (!runtime) {
        let units = 0;
        for (const char of text) units += char === " " ? 0.3 : 0.55;
        return {
          width: domWidth ?? units * fontSizePx,
          ascent: fontSizePx * 0.9,
          descent: fontSizePx * 0.3,
        };
      }
      runtime.font = `${font.weight} ${fontSizePx}px ${font.family}`;
      const metrics = runtime.measureText(text);
      const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent ?? 0;
      const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent ?? 0;
      return {
        width: domWidth ?? Math.max(0, metrics.width),
        ascent: Math.max(0, ascent),
        descent: Math.max(0, descent),
      };
    },
    dispose() {
      span?.remove();
      square?.remove();
      span = undefined;
      square = undefined;
      ctx = undefined;
    },
  };
}

/** Previous canvas-only factory name, kept as an alias. */
export const createCanvasTextMeasurer = createTextMeasurer;

export function createClockLayoutComputer(
  measurer: ClockTextMeasurer,
  maxCacheEntries: number = CLOCK_MEASURE_CACHE_LIMIT,
): ClockLayoutComputer {
  // Bounded LRU of measured widths/heights. Key: font stack + resolved
  // weight + exact font size + text. Font loading clears the whole cache,
  // so fallback metrics can never survive a loaded local face.
  const cache = new Map<string, MeasuredText>();
  const limit = Math.max(1, Math.floor(maxCacheEntries));

  function measure(text: string, font: ClockFontSpec, fontSizePx: number): MeasuredText {
    const key = `${font.family}|${font.weight}|${fontSizePx.toFixed(3)}|${text}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const measured = measurer.measure(text, font, fontSizePx);
    cache.set(key, measured);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return measured;
  }

  function unitWidth(text: string, font: ClockFontSpec): number {
    return measure(text, font, REFERENCE_SIZE).width / REFERENCE_SIZE;
  }

  function heightFactor(sample: string, font: ClockFontSpec): number {
    const measured = measure(sample === "" ? "0" : sample, font, REFERENCE_SIZE);
    const total = measured.ascent + measured.descent;
    return total > 0 ? total / REFERENCE_SIZE : 1.2;
  }

  function widest(candidates: Iterable<string>, font: ClockFontSpec): Reserve {
    let best = "";
    let bestWidth = -1;
    for (const candidate of candidates) {
      const width = unitWidth(candidate, font);
      if (width > bestWidth) {
        bestWidth = width;
        best = candidate;
      }
    }
    return { text: best, widthPerEm: Math.max(0, bestWidth) };
  }

  function compute(input: ClockLayoutInput): ClockLayoutResult | null {
    const { width, height } = input;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    const digits = input.digits.length === 10 ? input.digits : [..."0123456789"];
    const timePct = positive(input.timeFontSize, 100) / 100;
    const secondsPct = positive(input.secondsFontSize, 40) / 100;
    const datePct = positive(input.dateFontSize, 25) / 100;
    const cityPct = positive(input.cityFontSize, 20) / 100;
    const separator = input.separatorText === "" ? ":" : input.separatorText;

    // --- Stable time reserve: every string the clock can show. ---------
    const hourValues =
      input.hourFormat === "24"
        ? Array.from({ length: 24 }, (_, i) => i)
        : Array.from({ length: 12 }, (_, i) => i + 1);
    const hourCandidates: string[] = [];
    for (const value of hourValues) {
      hourCandidates.push(twoDigit(digits, value));
      if (!input.showLeadingZero && value < 10) hourCandidates.push(digits[value] ?? "");
    }
    const pairCandidates: string[] = [];
    for (let value = 0; value < 60; value++) pairCandidates.push(twoDigit(digits, value));

    const sep = (text: string, font: ClockFontSpec): Reserve => ({
      text,
      widthPerEm: unitWidth(text, font),
    });

    let hour: Reserve;
    let minute: Reserve = { text: "", widthPerEm: 0 };
    let second: Reserve = { text: "", widthPerEm: 0 };
    let sep1: Reserve = { text: "", widthPerEm: 0 };
    let sep2: Reserve = { text: "", widthPerEm: 0 };
    let timeFactorSample: string;

    if (input.invalidZone) {
      hour = sep("—", input.timeFont);
      timeFactorSample = "—";
    } else {
      hour = widest(hourCandidates, input.timeFont);
      minute = widest(pairCandidates, input.timeFont);
      sep1 = sep(separator, input.timeFont);
      timeFactorSample = hour.text;
      if (input.showSeconds) {
        second = widest(pairCandidates, input.timeFont);
        sep2 = {
          text: separator,
          widthPerEm: unitWidth(separator, input.timeFont) * secondsPct,
        };
      }
    }

    const weekdayText = input.showWeekday && !input.invalidZone ? input.weekdayText : "";
    const dateText = input.showDate && !input.invalidZone ? input.dateText : "";
    const hasMeta = weekdayText !== "" || dateText !== "";
    const horizontal = input.appearance === "horizontal";
    const metaSepText = !horizontal && weekdayText !== "" && dateText !== "" ? ", " : "";

    const dateUnit = (text: string): number =>
      text === "" ? 0 : unitWidth(text, input.dateFont) * datePct;
    const metaWidth = horizontal
      ? Math.max(dateUnit(weekdayText), dateUnit(dateText))
      : dateUnit(weekdayText) + dateUnit(dateText) + dateUnit(metaSepText);
    const metaFactorSample = weekdayText !== "" ? weekdayText : dateText;

    const cityText = input.cityText;
    const hasCity = cityText !== "";
    const cityWidth = hasCity ? unitWidth(cityText, input.cityFont) * cityPct : 0;

    const timeLineHeight = heightFactor(timeFactorSample, input.timeFont);
    const dateLineHeight = heightFactor(metaFactorSample, input.dateFont);
    const cityLineHeight = heightFactor(hasCity ? cityText : "0", input.cityFont);

    const metaLineGapAt = (timePx: number): number =>
      horizontal && weekdayText !== "" && dateText !== ""
        ? timePx * datePct * CLOCK_META_LINE_GAP_RATIO
        : 0;

    // Coefficients per 1 px of the *100%* time size (gaps included), so
    // total(t) = t_per100 * pct * coefficient... expressed directly per
    // 1 px of final time size t:
    const timeWidthPerT =
      hour.widthPerEm +
      sep1.widthPerEm +
      minute.widthPerEm +
      (input.showSeconds && !input.invalidZone
        ? sep2.widthPerEm + second.widthPerEm * secondsPct
        : 0);
    const metaWidthPerT = metaWidth;
    const bodyWidthPerT = horizontal
      ? timeWidthPerT + CLOCK_COLUMN_GAP_RATIO + metaWidthPerT
      : Math.max(timeWidthPerT, metaWidthPerT);
    const widthPerT =
      hasMeta || horizontal
        ? Math.max(bodyWidthPerT, cityWidth)
        : Math.max(timeWidthPerT, cityWidth);
    // When the meta block is absent in A/C, body width is just the time.
    const effectiveWidthPerT = horizontal
      ? widthPerT
      : Math.max(hasMeta ? bodyWidthPerT : timeWidthPerT, cityWidth);

    const timeHeightPerT = timeLineHeight;
    const metaHeightPerT = horizontal
      ? (weekdayText !== "" ? dateLineHeight * datePct : 0) +
        (dateText !== "" ? dateLineHeight * datePct : 0) +
        metaLineGapAt(1)
      : hasMeta
        ? dateLineHeight * datePct
        : 0;
    const bodyHeightPerT = horizontal
      ? Math.max(timeHeightPerT, metaHeightPerT)
      : timeHeightPerT + (hasMeta ? CLOCK_ROW_GAP_RATIO + metaHeightPerT : 0);
    const heightPerT =
      bodyHeightPerT + (hasCity ? CLOCK_ROW_GAP_RATIO + cityLineHeight * cityPct : 0);

    if (!(effectiveWidthPerT > 0) || !(heightPerT > 0)) return null;

    // --- Analytic optimum, then bounded verification at actual size. ---
    // t100 is the largest 100% time size fitting both axes; the final
    // time size is t100 * timePercent, others derive from it.
    const t100 = Math.min(width / effectiveWidthPerT, height / heightPerT);
    let timePx = t100 * timePct;
    // The percent-scaled size is a hard ceiling for verification: the
    // search may shrink below it (hinting overflow) or recover rounding
    // losses up to it, but never exceed it — slack below 100% is the
    // user's explicit `timeFontSize`, not unused room.
    const capPx = timePx;

    const actual = (t: number): { widthPx: number; heightPx: number } => {
      const secondsPx = t * secondsPct;
      const datePx = t * datePct;
      const cityPx = t * cityPct;
      const w = (reserve: Reserve, font: ClockFontSpec, size: number): number =>
        reserve.text === "" ? 0 : measure(reserve.text, font, size).width;
      const timeWidth =
        w(hour, input.timeFont, t) +
        w(sep1, input.timeFont, t) +
        w(minute, input.timeFont, t) +
        (input.showSeconds && !input.invalidZone
          ? w(sep2, input.timeFont, secondsPx) + w(second, input.timeFont, secondsPx)
          : 0);
      const dateW = (text: string): number =>
        text === "" ? 0 : measure(text, input.dateFont, datePx).width;
      const metaW = horizontal
        ? Math.max(dateW(weekdayText), dateW(dateText))
        : dateW(weekdayText) + dateW(dateText) + dateW(metaSepText);
      const bodyW = horizontal
        ? timeWidth + t * CLOCK_COLUMN_GAP_RATIO + metaW
        : Math.max(timeWidth, metaW);
      const cityW = hasCity ? measure(cityText, input.cityFont, cityPx).width : 0;
      const metaH = horizontal
        ? (weekdayText !== "" ? dateLineHeight * datePx : 0) +
          (dateText !== "" ? dateLineHeight * datePx : 0) +
          metaLineGapAt(t)
        : hasMeta
          ? dateLineHeight * datePx
          : 0;
      const bodyH = horizontal
        ? Math.max(timeLineHeight * t, metaH)
        : timeLineHeight * t + (hasMeta ? t * CLOCK_ROW_GAP_RATIO + metaH : 0);
      const heightPx = bodyH + (hasCity ? t * CLOCK_ROW_GAP_RATIO + cityLineHeight * cityPx : 0);
      return { widthPx: Math.max(bodyW, cityW), heightPx };
    };

    let totals = actual(timePx);
    for (let pass = 0; pass < MAX_VERIFY_PASSES; pass++) {
      const overW = totals.widthPx > width;
      const overH = totals.heightPx > height;
      const ratioW = totals.widthPx > 0 ? width / totals.widthPx : 1;
      const ratioH = totals.heightPx > 0 ? height / totals.heightPx : 1;
      if (!overW && !overH) {
        const slack = Math.min(ratioW, ratioH);
        if (slack <= 1.002 || timePx >= capPx * 0.999999) break;
        // Slightly under the optimum (hinting): one bounded step up,
        // never past the percent-scaled ceiling.
        timePx = Math.min(capPx, timePx * Math.min(slack, 1.05) * 0.999);
      } else {
        timePx *= Math.min(ratioW, ratioH) * 0.999;
      }
      if (!(timePx > 0) || !Number.isFinite(timePx)) return null;
      totals = actual(timePx);
    }
    if (totals.widthPx > width || totals.heightPx > height) {
      // Last-resort shrink by the measured overflow: still bounded.
      const shrink = Math.min(
        width / Math.max(totals.widthPx, 1e-9),
        height / Math.max(totals.heightPx, 1e-9),
      );
      timePx *= shrink * 0.999;
      totals = actual(timePx);
      if (totals.widthPx > width || totals.heightPx > height) return null;
    }

    const secondsPx = timePx * secondsPct;
    const datePx = timePx * datePct;
    const cityPx = timePx * cityPct;
    const widthAt = (reserve: Reserve, font: ClockFontSpec, size: number): number =>
      reserve.text === "" ? 0 : measure(reserve.text, font, size).width;

    return {
      timePx,
      secondsPx,
      datePx,
      cityPx,
      hourReservePx: widthAt(hour, input.timeFont, timePx),
      minuteReservePx: widthAt(minute, input.timeFont, timePx),
      secondReservePx:
        input.showSeconds && !input.invalidZone ? widthAt(second, input.timeFont, secondsPx) : 0,
      separatorPx: widthAt(sep1, input.timeFont, timePx),
      secondsSeparatorPx:
        input.showSeconds && !input.invalidZone ? widthAt(sep2, input.timeFont, secondsPx) : 0,
      timeLineHeight,
      dateLineHeight,
      cityLineHeight,
      rowGapPx: timePx * CLOCK_ROW_GAP_RATIO,
      columnGapPx: timePx * CLOCK_COLUMN_GAP_RATIO,
      metaLineGapPx: metaLineGapAt(timePx),
      totalWidthPx: totals.widthPx,
      totalHeightPx: totals.heightPx,
      widthPerTimePx: effectiveWidthPerT,
      heightPerTimePx: heightPerT,
    };
  }

  return {
    compute,
    clear() {
      cache.clear();
    },
    get cacheSize() {
      return cache.size;
    },
  };
}

/** One-shot convenience used by tests; prefer a computer per instance. */
export function computeClockLayout(
  input: ClockLayoutInput,
  measurer: ClockTextMeasurer,
): ClockLayoutResult | null {
  return createClockLayoutComputer(measurer).compute(input);
}
