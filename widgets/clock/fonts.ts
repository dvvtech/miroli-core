import {
  FONT_FAMILIES,
  fontFamilyStack,
  resolveFontWeight,
  type FontFamilyDefinition,
} from "@miroli/display/fonts";
import type { ClockSettings } from "./settings.js";

/**
 * Clock-specific view of the shared Display font library (MC-003F2).
 * The `digital` setting id maps to the DSEG7 Classic files registered as
 * "Miroli Digital 7Seg" (see `docs/fonts.md`); it is only ever combined
 * with the time/seconds elements, never with date or city text.
 */
export type ClockFontId = ClockSettings["timeFont"];

export function clockFontDefinition(id: string): FontFamilyDefinition {
  return FONT_FAMILIES[id] ?? (FONT_FAMILIES.inter as FontFamilyDefinition);
}

export interface ResolvedClockFont {
  readonly definition: FontFamilyDefinition;
  readonly stack: string;
  /** Nearest real weight; the stored setting string is never rewritten. */
  readonly weight: number;
}

export function resolveClockFont(id: string, requestedWeight: string): ResolvedClockFont {
  const definition = clockFontDefinition(id);
  return {
    definition,
    stack: fontFamilyStack(definition),
    weight: resolveFontWeight(definition, requestedWeight),
  };
}
