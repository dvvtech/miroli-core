import { describe, expect, it } from "vitest";
import {
  CLOCK_COLUMN_GAP_RATIO,
  CLOCK_ROW_GAP_RATIO,
  computeClockLayout,
  createClockLayoutComputer,
  type ClockLayoutInput,
  type ClockTextMeasurer,
} from "../../../widgets/clock/layout";

/**
 * Deterministic measurer: wide digits are wide, "1" is narrow, letters
 * vary by char code. Width is exactly linear in font size, so the
 * analytic optimum is exact; a second measurer adds size-dependent
 * rounding to prove the verification passes correct the result.
 */
function fakeMeasurer(roundToPixel = false): ClockTextMeasurer & { calls: number } {
  const measurer: ClockTextMeasurer & { calls: number } = {
    calls: 0,
    measure(text, font, fontSizePx) {
      measurer.calls += 1;
      const weightFactor = 1 + font.weight / 5000;
      let units = 0;
      for (const char of text) {
        if (char === "1") units += 0.3;
        else if (char >= "0" && char <= "9") units += 0.65;
        else if (char === ":") units += 0.32;
        else if (char === " ") units += 0.28;
        else if (char === ",") units += 0.3;
        else units += 0.52 + ((char.codePointAt(0) ?? 0) % 5) * 0.01;
      }
      const width = units * fontSizePx * weightFactor;
      return {
        width: roundToPixel ? Math.ceil(width) : width,
        ascent: fontSizePx * 0.92,
        descent: fontSizePx * 0.28,
      };
    },
  };
  return measurer;
}

const DIGITS = [..."0123456789"];
const FONT = { family: '"Fake", sans-serif', weight: 300 };

function baseInput(overrides: Partial<ClockLayoutInput> = {}): ClockLayoutInput {
  return {
    appearance: "classic",
    hourFormat: "24",
    showLeadingZero: true,
    showSeconds: false,
    showWeekday: true,
    showDate: true,
    weekdayText: "Tuesday",
    dateText: "29 December",
    cityText: "",
    separatorText: ":",
    digits: DIGITS,
    invalidZone: false,
    timeFontSize: 100,
    secondsFontSize: 40,
    dateFontSize: 25,
    cityFontSize: 20,
    timeFont: FONT,
    dateFont: { family: FONT.family, weight: 400 },
    cityFont: { family: FONT.family, weight: 400 },
    width: 400,
    height: 150,
    ...overrides,
  };
}

describe("clock measured layout (MC-003F3)", () => {
  it("is limited by height when the box is tall and narrow enough", () => {
    const measurer = fakeMeasurer();
    const result = computeClockLayout(baseInput({ width: 4000, height: 150 }), measurer);
    expect(result).not.toBeNull();
    // Height is the binding axis: totals reach the container height.
    expect(result!.totalHeightPx).toBeLessThanOrEqual(150);
    expect(result!.totalHeightPx).toBeGreaterThan(149);
    expect(result!.totalWidthPx).toBeLessThan(4000);
  });

  it("is limited by width when the box is wide and flat", () => {
    const result = computeClockLayout(baseInput({ width: 200, height: 4000 }), fakeMeasurer());
    expect(result).not.toBeNull();
    expect(result!.totalWidthPx).toBeLessThanOrEqual(200);
    expect(result!.totalWidthPx).toBeGreaterThan(199);
    // A 5% probe past the optimum (same reserves) must overflow width.
    expect(result!.widthPerTimePx * result!.timePx * 1.05).toBeGreaterThan(200);
  });

  it("applies percentages in order: 100% optimum, then time %, then the rest from it", () => {
    // Task example numbers: with only the time visible the 100% optimum
    // is exactly 120px (reserve 88 + : + 88 = 2.92em at weight factor
    // 1.06), so 80% yields 96px and 40%/25%/20% derive from 96px.
    const only = {
      showWeekday: false,
      showDate: false,
      weekdayText: "",
      dateText: "",
      width: 2.92 * 1.06 * 120,
      height: 10000,
    } as const;
    const at100 = computeClockLayout(baseInput(only), fakeMeasurer());
    expect(at100!.timePx).toBeCloseTo(120, 6);
    const at80 = computeClockLayout(baseInput({ ...only, timeFontSize: 80 }), fakeMeasurer());
    expect(at80!.timePx).toBeCloseTo(96, 6);
    expect(at80!.secondsPx).toBeCloseTo(38.4, 6);
    expect(at80!.datePx).toBeCloseTo(24, 6);
    expect(at80!.cityPx).toBeCloseTo(19.2, 6);
  });

  it("keeps fixed proportional gaps between rows and columns", () => {
    const result = computeClockLayout(
      baseInput({ cityText: "Moscow", appearance: "horizontal" }),
      fakeMeasurer(),
    );
    expect(result!.rowGapPx).toBeCloseTo(result!.timePx * CLOCK_ROW_GAP_RATIO, 9);
    expect(result!.columnGapPx).toBeCloseTo(result!.timePx * CLOCK_COLUMN_GAP_RATIO, 9);
    // Height model: city row + gap + tallest of time / meta column.
    expect(result!.totalHeightPx).toBeLessThanOrEqual(150);
  });

  it("reserves the widest hour, minute and second strings of the locale", () => {
    const result = computeClockLayout(
      baseInput({ showSeconds: true, showLeadingZero: false }),
      fakeMeasurer(),
    );
    // Widest two-digit strings use wide digits (8/9 = 0.65em each, x1.06 weight factor).
    expect(result!.hourReservePx).toBeCloseTo(1.3 * 1.06 * result!.timePx, 6);
    expect(result!.minuteReservePx).toBeCloseTo(1.3 * 1.06 * result!.timePx, 6);
    expect(result!.secondReservePx).toBeCloseTo(1.3 * 1.06 * result!.secondsPx, 6);
    // The reserve does not depend on any current time text at all.
    const again = computeClockLayout(
      baseInput({ showSeconds: true, showLeadingZero: false }),
      fakeMeasurer(),
    );
    expect(again!.hourReservePx).toBe(result!.hourReservePx);
  });

  it("handles 12-hour ranges and both compositions B and C", () => {
    const twelve = computeClockLayout(
      baseInput({ hourFormat: "12", showLeadingZero: false }),
      fakeMeasurer(),
    );
    expect(twelve).not.toBeNull();
    expect(twelve!.totalWidthPx).toBeLessThanOrEqual(400);
    for (const appearance of ["classic", "horizontal", "extended"] as const) {
      const result = computeClockLayout(baseInput({ appearance }), fakeMeasurer());
      expect(result).not.toBeNull();
      expect(result!.totalWidthPx).toBeLessThanOrEqual(400);
      expect(result!.totalHeightPx).toBeLessThanOrEqual(150);
    }
  });

  it("omits gaps and rows for empty parts", () => {
    const timeOnly = computeClockLayout(
      baseInput({ showWeekday: false, showDate: false, weekdayText: "", dateText: "" }),
      fakeMeasurer(),
    );
    expect(timeOnly!.totalHeightPx).toBeCloseTo(timeOnly!.timeLineHeight * timeOnly!.timePx, 6);
    const weekdayOnly = computeClockLayout(
      baseInput({ showDate: false, dateText: "" }),
      fakeMeasurer(),
    );
    expect(weekdayOnly!.totalHeightPx).toBeLessThan(timeOnly!.totalHeightPx + 1);
    expect(weekdayOnly!.totalHeightPx).toBeGreaterThan(
      timeOnly!.timeLineHeight * weekdayOnly!.timePx,
    );
  });

  it("corrects hinting-style rounding at the actual size", () => {
    const result = computeClockLayout(baseInput({ width: 200, height: 4000 }), fakeMeasurer(true));
    expect(result).not.toBeNull();
    expect(result!.totalWidthPx).toBeLessThanOrEqual(200);
    // Still close to the optimum despite per-string rounding up.
    expect(result!.totalWidthPx).toBeGreaterThan(190);
  });

  it("accepts fractional container sizes", () => {
    const result = computeClockLayout(baseInput({ width: 400.37, height: 150.73 }), fakeMeasurer());
    expect(result).not.toBeNull();
    expect(result!.totalWidthPx).toBeLessThanOrEqual(400.37);
    expect(result!.totalHeightPx).toBeLessThanOrEqual(150.73);
  });

  it("returns null for a degenerate container without measuring", () => {
    const measurer = fakeMeasurer();
    expect(computeClockLayout(baseInput({ width: 0, height: 150 }), measurer)).toBeNull();
    expect(computeClockLayout(baseInput({ width: 400, height: 0 }), measurer)).toBeNull();
    expect(computeClockLayout(baseInput({ width: Number.NaN, height: 150 }), measurer)).toBeNull();
    expect(measurer.calls).toBe(0);
  });

  it("fits a long unbroken city label in a tiny box with bounded work", () => {
    const measurer = fakeMeasurer();
    const city = "Sankt-Peterburg-" + "x".repeat(400);
    const result = computeClockLayout(
      baseInput({ cityText: city, width: 150, height: 60 }),
      measurer,
    );
    expect(result).not.toBeNull();
    expect(result!.totalWidthPx).toBeLessThanOrEqual(150);
    expect(result!.totalHeightPx).toBeLessThanOrEqual(60);
    expect(result!.timePx).toBeGreaterThan(0);
    expect(measurer.calls).toBeLessThan(2000);
  });

  it("bounds the measurement cache and clears it on demand", () => {
    const computer = createClockLayoutComputer(fakeMeasurer(), 24);
    for (let i = 0; i < 40; i++) {
      computer.compute(baseInput({ cityText: `City-${i}` }));
    }
    expect(computer.cacheSize).toBeLessThanOrEqual(24);
    computer.clear();
    expect(computer.cacheSize).toBe(0);
  });

  it("reuses cached unit metrics across recomputes of one instance", () => {
    const measurer = fakeMeasurer();
    const computer = createClockLayoutComputer(measurer);
    computer.compute(baseInput());
    const afterFirst = measurer.calls;
    computer.compute(baseInput({ width: 500, height: 200 }));
    // Only actual-size verification of the new size may measure again;
    // the candidate set at the reference size is fully cached.
    expect(measurer.calls).toBeLessThan(afterFirst + 40);
  });

  it("fits the invalid-zone placeholder alone", () => {
    const result = computeClockLayout(
      baseInput({ invalidZone: true, cityText: "Moscow" }),
      fakeMeasurer(),
    );
    expect(result).not.toBeNull();
    expect(result!.minuteReservePx).toBe(0);
    expect(result!.totalWidthPx).toBeLessThanOrEqual(400);
    expect(result!.totalHeightPx).toBeLessThanOrEqual(150);
  });
});

describe("clock fitting regressions (MC-003F3-R1)", () => {
  it("finds a valid size below a rounding plateau instead of keeping a stale layout", () => {
    const sizes: number[] = [];
    const result = computeClockLayout(baseInput({ width: 40, height: 60, invalidZone: true }), {
      measure(text, _font, size) {
        if (text === "—" && size !== 100) sizes.push(size);
        const width = size >= 39 && size <= 40 ? 40.01 : size;
        return { width, ascent: 0.9 * size, descent: 0.3 * size };
      },
    });
    expect(result).not.toBeNull();
    expect(result!.timePx).toBeGreaterThan(38.5);
    expect(result!.timePx).toBeLessThan(39);
    expect(result!.totalWidthPx).toBeLessThanOrEqual(40);
    expect(sizes.length).toBeLessThanOrEqual(10);
  });

  it("gives time alone in horizontal mode the same width as classic", () => {
    const onlyTime = baseInput({ showDate: false, showWeekday: false, width: 180, height: 300 });
    const classic = computeClockLayout(onlyTime, fakeMeasurer())!;
    const horizontal = computeClockLayout(
      { ...onlyTime, appearance: "horizontal" },
      fakeMeasurer(),
    )!;
    expect(horizontal.timePx).toBeCloseTo(classic.timePx, 6);
    expect(horizontal.columnGapPx).toBe(0);
  });
});
