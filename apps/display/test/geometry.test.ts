import { describe, expect, it } from "vitest";
import {
  canvasPointToScreen,
  computeCanvasGeometry,
  innerSize,
  scaleFactorFor,
  selectWidgetLayout,
} from "../src/placement/geometry";
import type { WidgetStyle } from "@miroli/shared";

const STYLE: WidgetStyle = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 5,
  borderColor: "#FFFFFF",
  padding: 15,
  rotation: 0,
};

describe("canvas geometry table (MC-003E)", () => {
  const rows = [
    {
      available: { width: 1920, height: 1080 },
      rotation: 0 as const,
      logical: { width: 1920, height: 1080 },
      scale: 1,
      topLeft: { x: 0, y: 0 },
    },
    {
      available: { width: 1920, height: 1080 },
      rotation: 90 as const,
      logical: { width: 1080, height: 1920 },
      scale: 1,
      topLeft: { x: 1920, y: 0 },
    },
    {
      available: { width: 1920, height: 1080 },
      rotation: 180 as const,
      logical: { width: 1920, height: 1080 },
      scale: 1,
      topLeft: { x: 1920, y: 1080 },
    },
    {
      available: { width: 1920, height: 1080 },
      rotation: 270 as const,
      logical: { width: 1080, height: 1920 },
      scale: 1,
      topLeft: { x: 0, y: 1080 },
    },
    {
      available: { width: 720, height: 1280 },
      rotation: 0 as const,
      logical: { width: 1080, height: 1920 },
      scale: 2 / 3,
      topLeft: { x: 0, y: 0 },
    },
    {
      available: { width: 1024, height: 768 },
      rotation: 0 as const,
      logical: { width: 1440, height: 1080 },
      scale: 32 / 45,
      topLeft: { x: 0, y: 0 },
    },
  ];

  for (const row of rows) {
    it(`1920/720/1024 table: ${row.available.width}x${row.available.height} @ ${row.rotation}deg`, () => {
      const geo = computeCanvasGeometry(row.available, row.rotation);
      expect(geo).toBeDefined();
      if (geo === undefined) return;
      expect(geo.logicalWidth).toBeCloseTo(row.logical.width, 10);
      expect(geo.logicalHeight).toBeCloseTo(row.logical.height, 10);
      expect(geo.scale).toBeCloseTo(row.scale, 12);
      expect(canvasPointToScreen(geo, { x: 0, y: 0 })).toEqual(row.topLeft);

      // All four logical corners land exactly on the available corners.
      const corners = [
        { x: 0, y: 0 },
        { x: geo.logicalWidth, y: 0 },
        { x: 0, y: geo.logicalHeight },
        { x: geo.logicalWidth, y: geo.logicalHeight },
      ].map((p) => canvasPointToScreen(geo, p));
      const key = (p: { x: number; y: number }) =>
        `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`;
      expect(new Set(corners.map(key))).toEqual(
        new Set([
          key({ x: 0, y: 0 }),
          key({ x: row.available.width, y: 0 }),
          key({ x: 0, y: row.available.height }),
          key({ x: row.available.width, y: row.available.height }),
        ]),
      );
      // Centre is preserved by the rotation.
      expect(
        canvasPointToScreen(geo, { x: geo.logicalWidth / 2, y: geo.logicalHeight / 2 }),
      ).toEqual({ x: row.available.width / 2, y: row.available.height / 2 });
    });
  }

  it("keeps fractional logical sizes without rounding", () => {
    const geo = computeCanvasGeometry({ width: 1000, height: 700 }, 0);
    expect(geo?.scale).toBeCloseTo(700 / 1080, 12);
    expect(geo?.logicalWidth).toBeCloseTo(1000 / (700 / 1080), 9);
    expect(geo?.logicalHeight).toBeCloseTo(1080, 9);
  });

  it("returns undefined for zero or invalid sizes", () => {
    expect(computeCanvasGeometry({ width: 0, height: 1080 }, 0)).toBeUndefined();
    expect(computeCanvasGeometry({ width: 1920, height: 0 }, 90)).toBeUndefined();
    expect(computeCanvasGeometry({ width: Number.NaN, height: 10 }, 0)).toBeUndefined();
  });

  it("swaps W/H before fixing orientation at 90/270", () => {
    expect(computeCanvasGeometry({ width: 1920, height: 1080 }, 90)?.orientation).toBe("portrait");
    expect(computeCanvasGeometry({ width: 1920, height: 1080 }, 270)?.orientation).toBe("portrait");
    expect(computeCanvasGeometry({ width: 720, height: 1280 }, 90)?.orientation).toBe("landscape");
    expect(computeCanvasGeometry({ width: 1000, height: 1000 }, 0)?.orientation).toBe("square");
  });
});

describe("layout selection", () => {
  const landscape = { x: 1, y: 2, width: 300, height: 200, zIndex: 0, locked: false };
  const portrait = { x: 3, y: 4, width: 200, height: 300, zIndex: 0, locked: false };

  it("picks by W/H and never invents a missing layout", () => {
    expect(selectWidgetLayout({ landscape, portrait }, 1920, 1080)).toBe(landscape);
    expect(selectWidgetLayout({ landscape, portrait }, 1080, 1920)).toBe(portrait);
    expect(selectWidgetLayout({ landscape }, 1080, 1920)).toBeUndefined();
    expect(selectWidgetLayout({ portrait }, 1920, 1080)).toBeUndefined();
    expect(selectWidgetLayout({}, 1920, 1080)).toBeUndefined();
  });

  it("square canvas: either layout works, landscape wins when both exist", () => {
    expect(selectWidgetLayout({ landscape, portrait }, 1000, 1000)).toBe(landscape);
    expect(selectWidgetLayout({ portrait }, 1000, 1000)).toBe(portrait);
    expect(selectWidgetLayout({ landscape }, 1000, 1000)).toBe(landscape);
  });
});

describe("inner size and scale factor", () => {
  it("control example: 440x240 with border 5 and padding 15 leaves 400x200", () => {
    expect(innerSize(440, 240, STYLE)).toEqual({ width: 400, height: 200 });
  });

  it("can go non-positive when border/padding eat the whole rectangle", () => {
    expect(innerSize(40, 40, STYLE).width).toBeLessThanOrEqual(0);
    expect(innerSize(40, 100, STYLE)).toEqual({ width: 0, height: 60 });
  });

  it("scale factor fits the base rectangle uniformly", () => {
    expect(scaleFactorFor({ width: 400, height: 200 }, 400, 150)).toBe(1);
    expect(scaleFactorFor({ width: 200, height: 200 }, 400, 150)).toBeCloseTo(0.5, 12);
    expect(scaleFactorFor({ width: 800, height: 150 }, 400, 150)).toBe(1);
  });
});
