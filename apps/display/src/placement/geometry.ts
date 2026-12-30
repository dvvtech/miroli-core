/**
 * Pure canvas geometry for widget placement (MC-003E, D3).
 *
 * This module has no DOM access: given the available area before the
 * software screen rotation and the configured clockwise rotation, it
 * derives the logical canvas the page layouts are expressed in.
 *
 * Rules (see docs/widget-architecture.md, D3):
 * - at 90°/270° width and height are swapped before orientation is chosen;
 *   the swapped size is `W × H`;
 * - scale is `min(W, H) / 1080`, so the short side of the logical canvas
 *   is exactly 1080 and fractions are preserved;
 * - the canvas centre coincides with the centre of the available area,
 *   and the canvas is rotated once clockwise around that centre. Hence
 *   the four logical corners map onto the four corners of the available
 *   area, with the top-left corner landing top-right at 90°, bottom-right
 *   at 180° and bottom-left at 270°.
 */

import type {
  DisplayLayout,
  DisplayRotation,
  LayoutOrientation,
  WidgetStyle,
} from "@miroli/shared";

export interface AvailableSize {
  readonly width: number;
  readonly height: number;
}

export interface CanvasGeometry {
  /** Available area width before the software rotation, CSS pixels. */
  readonly availableWidth: number;
  /** Available area height before the software rotation, CSS pixels. */
  readonly availableHeight: number;
  readonly rotation: DisplayRotation;
  /** Width after the 90°/270° swap (`W`). */
  readonly width: number;
  /** Height after the 90°/270° swap (`H`). */
  readonly height: number;
  /** `min(W, H) / 1080`. */
  readonly scale: number;
  /** Logical canvas width: `W / scale`. */
  readonly logicalWidth: number;
  /** Logical canvas height: `H / scale`. */
  readonly logicalHeight: number;
  /** Orientation implied by `W`/`H`; `square` when `W === H`. */
  readonly orientation: LayoutOrientation | "square";
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export const LOGICAL_SHORT_SIDE = 1080;

function isUsableSize(size: AvailableSize): boolean {
  return (
    typeof size?.width === "number" &&
    typeof size?.height === "number" &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  );
}

/**
 * Derives the logical canvas for an available area and clockwise rotation.
 * Returns `undefined` for a zero/invalid area (e.g. a hidden container):
 * callers must defer placement until a usable size appears instead of
 * passing invalid sizes on to the Runtime.
 */
export function computeCanvasGeometry(
  available: AvailableSize,
  rotation: DisplayRotation,
): CanvasGeometry | undefined {
  if (!isUsableSize(available)) return undefined;
  if (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270) {
    return undefined;
  }
  const swapped = rotation === 90 || rotation === 270;
  const width = swapped ? available.height : available.width;
  const height = swapped ? available.width : available.height;
  const scale = Math.min(width, height) / LOGICAL_SHORT_SIDE;
  return Object.freeze({
    availableWidth: available.width,
    availableHeight: available.height,
    rotation,
    width,
    height,
    scale,
    logicalWidth: width / scale,
    logicalHeight: height / scale,
    orientation: width > height ? "landscape" : width < height ? "portrait" : "square",
  });
}

/**
 * Maps a logical-canvas point to screen (available-area) coordinates:
 * translate to the canvas centre, scale, rotate clockwise around the
 * centre, then translate to the centre of the available area.
 */
export function canvasPointToScreen(geometry: CanvasGeometry, point: CanvasPoint): CanvasPoint {
  const dx = (point.x - geometry.logicalWidth / 2) * geometry.scale;
  const dy = (point.y - geometry.logicalHeight / 2) * geometry.scale;
  let rotatedX = dx;
  let rotatedY = dy;
  if (geometry.rotation === 90) {
    // Clockwise in screen coordinates (y down): (dx, dy) -> (-dy, dx).
    rotatedX = -dy;
    rotatedY = dx;
  } else if (geometry.rotation === 180) {
    rotatedX = -dx;
    rotatedY = -dy;
  } else if (geometry.rotation === 270) {
    // Clockwise by 270°: (dx, dy) -> (dy, -dx).
    rotatedX = dy;
    rotatedY = -dx;
  }
  return {
    x: geometry.availableWidth / 2 + rotatedX,
    y: geometry.availableHeight / 2 + rotatedY,
  };
}

/**
 * Selects the layout to place one instance with, for a canvas `W × H`
 * (already swapped for 90°/270°).
 *
 * `W > H` uses `landscape`, `W < H` uses `portrait`. For a square canvas
 * either single layout is enough; when both are present `landscape`
 * wins. A missing required layout yields `undefined` (the widget is
 * skipped, never given an invented layout).
 */
export function selectWidgetLayout(
  layouts: Partial<Record<LayoutOrientation, DisplayLayout>>,
  width: number,
  height: number,
): DisplayLayout | undefined {
  if (width > height) return layouts.landscape;
  if (width < height) return layouts.portrait;
  return layouts.landscape ?? layouts.portrait;
}

export interface InnerSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Content size inside the outer rectangle: both border and padding are
 * subtracted from every side, i.e. `2 × (borderWidth + padding)` per axis.
 * The result may be zero or negative; callers must not run widget content
 * with a non-positive size.
 */
export function innerSize(outerWidth: number, outerHeight: number, style: WidgetStyle): InnerSize {
  const inset = 2 * (style.borderWidth + style.padding);
  return { width: outerWidth - inset, height: outerHeight - inset };
}

/** Uniform factor fitting a base rectangle inside the available inner size. */
export function scaleFactorFor(inner: InnerSize, baseWidth: number, baseHeight: number): number {
  return Math.min(inner.width / baseWidth, inner.height / baseHeight);
}
