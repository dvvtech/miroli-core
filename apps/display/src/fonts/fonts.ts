/**
 * Shared local font library for Display built-in widgets (MC-003F2).
 *
 * Fonts ship with Miroli as WOFF2 assets registered under unique
 * `Miroli *` family names via the CSS Font Loading API, so a same-named
 * font installed on the host OS can never mask a failed local load.
 * Registration is lazy: a face is created and fetched only when a widget
 * actually requests a family/weight, and concurrent requests share one
 * cached promise per family+resolved weight. The cache holds font data
 * only — never widget instances or DOM nodes.
 *
 * Sources, versions, copyrights and licenses are documented in
 * `docs/fonts.md`; license texts live next to this module in `licenses/`.
 */
import interCyrillicExtUrl from "./assets/inter-cyrillic-ext-wght-normal.woff2?url";
import interCyrillicUrl from "./assets/inter-cyrillic-wght-normal.woff2?url";
import interLatinExtUrl from "./assets/inter-latin-ext-wght-normal.woff2?url";
import interLatinUrl from "./assets/inter-latin-wght-normal.woff2?url";
import montserratCyrillicExtUrl from "./assets/montserrat-cyrillic-ext-wght-normal.woff2?url";
import montserratCyrillicUrl from "./assets/montserrat-cyrillic-wght-normal.woff2?url";
import montserratLatinExtUrl from "./assets/montserrat-latin-ext-wght-normal.woff2?url";
import montserratLatinUrl from "./assets/montserrat-latin-wght-normal.woff2?url";
import robotoCyrillicExtUrl from "./assets/roboto-cyrillic-ext-wght-normal.woff2?url";
import robotoCyrillicUrl from "./assets/roboto-cyrillic-wght-normal.woff2?url";
import robotoLatinExtUrl from "./assets/roboto-latin-ext-wght-normal.woff2?url";
import robotoLatinUrl from "./assets/roboto-latin-wght-normal.woff2?url";
import robotoMonoCyrillicExtUrl from "./assets/roboto-mono-cyrillic-ext-wght-normal.woff2?url";
import robotoMonoCyrillicUrl from "./assets/roboto-mono-cyrillic-wght-normal.woff2?url";
import robotoMonoLatinExtUrl from "./assets/roboto-mono-latin-ext-wght-normal.woff2?url";
import robotoMonoLatinUrl from "./assets/roboto-mono-latin-wght-normal.woff2?url";
import dseg7LightUrl from "./assets/dseg7-classic-latin-300-normal.woff2?url";
import dseg7RegularUrl from "./assets/dseg7-classic-latin-400-normal.woff2?url";
import dseg7BoldUrl from "./assets/dseg7-classic-latin-700-normal.woff2?url";

export interface FontFaceSpec {
  readonly url: string;
  /** CSS font-weight descriptor: a single weight (`"400"`) or a variable range (`"100 900"`). */
  readonly weight: string;
  readonly format: "woff2" | "woff2-variations";
  readonly unicodeRange: string;
}

export interface FontFamilyDefinition {
  /** Stable library key used by widget settings, e.g. `"inter"`. */
  readonly id: string;
  /** Unique registered family name, e.g. `"Miroli Inter"`. */
  readonly family: string;
  /** Readable fallback stack for glyphs a family does not contain. */
  readonly fallback: string;
  /**
   * Weights the family can render for real. Variable families list every
   * schema weight inside their range; static families list their files.
   */
  readonly weights: readonly number[];
  readonly faces: readonly FontFaceSpec[];
}

function variableFace(url: string, weight: string, unicodeRange: string): FontFaceSpec {
  return { url, weight, format: "woff2-variations", unicodeRange };
}

function staticFace(url: string, weight: number, unicodeRange: string): FontFaceSpec {
  return { url, weight: String(weight), format: "woff2", unicodeRange };
}

const SCHEMA_WEIGHTS: readonly number[] = [100, 300, 400, 500, 600, 700];

export const FONT_FAMILIES: Readonly<Record<string, FontFamilyDefinition>> = Object.freeze({
  inter: {
    id: "inter",
    family: "Miroli Inter",
    fallback: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    weights: SCHEMA_WEIGHTS,
    faces: [
      variableFace(
        interCyrillicUrl,
        "100 900",
        "U+0, U+20, U+A0, U+301, U+400-45F, U+490-491, U+4B0-4B1, U+2116",
      ),
      variableFace(
        interCyrillicExtUrl,
        "100 900",
        "U+0, U+20, U+A0, U+460-479, U+480-48F, U+492-49D, U+4A0-4AF, U+4B2-4FF, U+52F, U+20B4, U+2DFF, U+A69F",
      ),
      variableFace(
        interLatinUrl,
        "100 900",
        "U+0, U+20-7E, U+A0-AC, U+AE-FF, U+131, U+152-153, U+1D5-1D8, U+1DB-1DC, U+1DE-1DF, U+1FA-1FB, U+22A-22D, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-30A, U+323, U+327, U+1E08-1E09, U+1E2E-1E2F, U+1E4C-1E4F, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2002, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF",
      ),
      variableFace(
        interLatinExtUrl,
        "100 900",
        "U+0, U+20, U+A0, U+100-130, U+132-148, U+14A-151, U+154-1C3, U+1C5-254, U+256-27B, U+27E-284, U+286-290, U+292-2A4, U+2A6-2BA, U+2BC-2C5, U+2C7-2CC, U+2DD-301, U+303-304, U+308-309, U+323, U+1D00, U+1D0D, U+1D1B, U+1D43, U+1D47-1D49, U+1D4D, U+1D4F-1D50, U+1D52, U+1D56-1D58, U+1D5B, U+1D62-1D65, U+1D9C, U+1DA0, U+1DBB, U+1DBF, U+1E00-1E9B, U+1E9D-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20AF, U+20B1-20B5, U+20B8-20BA, U+20BC-20BF, U+2113, U+2C7C, U+2C7F, U+A7FF",
      ),
    ],
  },
  roboto: {
    id: "roboto",
    family: "Miroli Roboto",
    fallback: 'Roboto, system-ui, -apple-system, "Segoe UI", sans-serif',
    weights: SCHEMA_WEIGHTS,
    faces: [
      variableFace(
        robotoCyrillicUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+301, U+400-45F, U+490-491, U+4B0-4B1, U+2116",
      ),
      variableFace(
        robotoCyrillicExtUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+460-486, U+488-48F, U+492-4AF, U+4B2-513",
      ),
      variableFace(
        robotoLatinUrl,
        "100 900",
        "U+0, U+D, U+20-7E, U+A0-FF, U+131, U+152-153, U+1FA-1FB, U+2BC, U+2C6, U+2DA, U+2DC, U+300-301, U+303, U+309, U+323, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2002, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+FEFF, U+FFFD",
      ),
      variableFace(
        robotoLatinExtUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+100-130, U+132-151, U+154-17F, U+18F, U+192, U+1A0-1A1, U+1AF-1B0, U+1F0, U+1FA-1FF, U+218-21B, U+237, U+259, U+2BC, U+2C7, U+2C9, U+2DD, U+2F3, U+300-301, U+303, U+309, U+323, U+1E00-1E01, U+1E3E-1E3F, U+1E80-1E85, U+1E9E, U+1EF2-1EF9, U+2020, U+20A3-20A4, U+20A6-20AB, U+20B1, U+20B9-20BA, U+20BC-20BD, U+20C1, U+2113",
      ),
    ],
  },
  montserrat: {
    id: "montserrat",
    family: "Miroli Montserrat",
    fallback: 'Montserrat, system-ui, -apple-system, "Segoe UI", sans-serif',
    weights: SCHEMA_WEIGHTS,
    faces: [
      variableFace(
        montserratCyrillicUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+301, U+400-45F, U+490-491, U+4B0-4B1, U+2116",
      ),
      variableFace(
        montserratCyrillicExtUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+462-463, U+46A-46B, U+472-475, U+48A-48F, U+492-4AF, U+4B2-4FF, U+510-513, U+51A-51D, U+524-529, U+52E-52F, U+20B4",
      ),
      variableFace(
        montserratLatinUrl,
        "100 900",
        "U+0, U+D, U+20-7E, U+A0-AC, U+AE-FF, U+131, U+152-153, U+1D5-1D8, U+1DB-1DC, U+1DE-1DF, U+1FA-1FB, U+22A-22D, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-30A, U+323, U+327, U+329, U+1E08-1E09, U+1E2E-1E2F, U+1E4C-1E4F, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215",
      ),
      variableFace(
        montserratLatinExtUrl,
        "100 900",
        "U+0, U+D, U+20, U+A0, U+100-130, U+132-151, U+154-183, U+186-18C, U+18E-194, U+196-1A1, U+1A4-1A6, U+1A9, U+1AC-1B9, U+1C0-1F5, U+1F8-220, U+222-223, U+226-233, U+237, U+23A-23E, U+241-251, U+253-254, U+256-259, U+25B-25C, U+25F-260, U+263-266, U+268-26C, U+26F, U+271-272, U+274-275, U+27D-27E, U+280, U+283, U+287-28C, U+28E, U+292, U+294-295, U+298, U+29D, U+2B0, U+2B7-2BA, U+2BC-2C1, U+2C7-2CC, U+2D7, U+2DD, U+2EC, U+2EE, U+2FB-2FC, U+300-301, U+303-304, U+308-309, U+323, U+329, U+1D3A, U+1D43, U+1D49, U+1D4B, U+1D52-1D53, U+1D58, U+1D5B, U+1D7B, U+1D7D-1D7E, U+1D91, U+1DA4, U+1DB6-1DBB, U+1DBF, U+1E00-1E9B, U+1E9E, U+1EF2-1EF9, U+2020, U+20A1, U+20A3-20A4, U+20A6-20A7, U+20A9, U+20AB, U+20AD-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BC-20BD, U+20BF, U+2113, U+2C60-2C66, U+2C6D-2C6F, U+2C72-2C73, U+A726-A727, U+A740-A741, U+A789-A78D, U+A792-A793, U+A7A8-A7AB, U+A7AD-A7AE, U+A7B1-A7B9, U+A7C7-A7C8, U+A7CB-A7CD, U+A7DA-A7DC",
      ),
    ],
  },
  "roboto-mono": {
    id: "roboto-mono",
    family: "Miroli Roboto Mono",
    fallback: '"Roboto Mono", ui-monospace, Consolas, monospace',
    weights: SCHEMA_WEIGHTS,
    faces: [
      variableFace(
        robotoMonoCyrillicUrl,
        "100 700",
        "U+D, U+20, U+A0, U+301, U+400-45F, U+490-491, U+4B0-4B1, U+2116",
      ),
      variableFace(
        robotoMonoCyrillicExtUrl,
        "100 700",
        "U+D, U+20, U+A0, U+460-486, U+488-48F, U+492-4AF, U+4B2-513",
      ),
      variableFace(
        robotoMonoLatinUrl,
        "100 700",
        "U+0, U+D, U+20-7E, U+A0-FF, U+131, U+152-153, U+1FA-1FB, U+2BC, U+2C6, U+2DA, U+2DC, U+300-301, U+303, U+309, U+323, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2002, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+2215, U+FEFF, U+FFFD",
      ),
      variableFace(
        robotoMonoLatinExtUrl,
        "100 700",
        "U+0, U+D, U+20, U+A0, U+100-130, U+132-151, U+154-17F, U+192, U+1A0-1A1, U+1AF-1B0, U+1F0, U+1FA-1FF, U+218-21B, U+237, U+259, U+2BC, U+2C7, U+2C9, U+2DD, U+2F3, U+300-301, U+303, U+309, U+323, U+1E00-1E01, U+1E3E-1E3F, U+1E80-1E85, U+1EF2-1EF9, U+2020, U+20A3-20A4, U+20A7, U+20AB, U+2113",
      ),
    ],
  },
  digital: {
    // DSEG7 Classic (unmodified files) registered under a local alias,
    // because "DSEG" is a reserved font name under its OFL license.
    id: "digital",
    family: "Miroli Digital 7Seg",
    fallback: '"Roboto Mono", ui-monospace, Consolas, monospace',
    weights: [300, 400, 700],
    faces: [
      staticFace(dseg7LightUrl, 300, "U+20-21, U+2D-2E, U+30-3A, U+41-5A, U+5F, U+61-7A, U+B0"),
      staticFace(dseg7RegularUrl, 400, "U+20-21, U+2D-2E, U+30-3A, U+41-5A, U+5F, U+61-7A, U+B0"),
      staticFace(dseg7BoldUrl, 700, "U+20-21, U+2D-2E, U+30-3A, U+41-5A, U+5F, U+61-7A, U+B0"),
    ],
  },
});

/**
 * Nearest real weight for a requested one. Ties resolve to the lower
 * weight (stable rule); the stored setting value is never rewritten and
 * no synthetic bolding is requested (`font-synthesis` stays untouched).
 */
export function resolveFontWeight(
  definition: FontFamilyDefinition,
  requested: number | string,
): number {
  const value = typeof requested === "string" ? Number.parseInt(requested, 10) : requested;
  const wanted = Number.isFinite(value) ? value : 400;
  let best = definition.weights[0] ?? 400;
  for (const candidate of definition.weights) {
    if (Math.abs(candidate - wanted) < Math.abs(best - wanted)) best = candidate;
  }
  return best;
}

/** CSS `font-family` stack: the unique local family first, then readable fallbacks. */
export function fontFamilyStack(definition: FontFamilyDefinition): string {
  return `"${definition.family}", ${definition.fallback}`;
}

const loadCache = new Map<string, Promise<void>>();

/** Characters of `text` covered by one face's `unicode-range`, if any. */
function relevantText(text: string, unicodeRange: string): string {
  const ranges: Array<[number, number]> = [];
  for (const part of unicodeRange.split(",")) {
    const spec = part.trim().replace(/^U\+/i, "");
    if (spec === "") continue;
    const [start, end] = spec.split("-");
    const from = Number.parseInt(start ?? "", 16);
    const to = end === undefined ? from : Number.parseInt(end, 16);
    if (Number.isFinite(from) && Number.isFinite(to)) ranges.push([from, to]);
  }
  let result = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (ranges.some(([from, to]) => code >= from && code <= to)) result += char;
  }
  return result;
}

/**
 * Register (once per family+resolved weight) and load the family's faces
 * in the given document. Concurrent callers share the same promise; a
 * rejected load is evicted so a later explicit request may retry — there
 * is no automatic retry loop. Resolves immediately when the CSS Font
 * Loading API is unavailable (the fallback stack still applies).
 */
export function ensureFontFace(
  definition: FontFamilyDefinition,
  requestedWeight: number | string,
  ownerDocument: Document | undefined = globalThis.document,
  sampleText?: string,
): Promise<void> {
  const resolvedWeight = resolveFontWeight(definition, requestedWeight);
  // Variable faces cover every resolved weight with one registration;
  // static families register per weight.
  const key = definition.faces.every((face) => face.format === "woff2-variations")
    ? definition.id
    : `${definition.id}:${resolvedWeight}`;
  const existing = loadCache.get(key);
  if (existing !== undefined) return existing;

  const promise = (async (): Promise<void> => {
    const FontFaceCtor = globalThis.FontFace as
      | (new (family: string, source: string, descriptors?: FontFaceDescriptors) => FontFace)
      | undefined;
    const fonts = ownerDocument?.fonts;
    if (
      typeof FontFaceCtor !== "function" ||
      fonts === undefined ||
      typeof fonts.add !== "function"
    ) {
      return;
    }
    const pairs = definition.faces
      .filter((face) => {
        if (face.format === "woff2-variations") {
          const [min, max] = face.weight.split(" ").map((part) => Number(part));
          return (
            min !== undefined && max !== undefined && resolvedWeight >= min && resolvedWeight <= max
          );
        }
        return Number(face.weight) === resolvedWeight;
      })
      .map((spec) => {
        const face = new FontFaceCtor(
          definition.family,
          `url("${spec.url}") format("${spec.format}")`,
          {
            style: "normal",
            weight: spec.weight,
            unicodeRange: spec.unicodeRange,
            display: "swap",
          },
        );
        fonts.add(face);
        return { spec, face };
      });
    // With sample text, only faces whose unicode-range covers actual
    // glyphs are fetched (whitespace shared by every subset does not
    // trigger a fetch on its own); without it every face is loaded.
    await Promise.all(
      pairs.map(({ spec, face }) => {
        if (sampleText === undefined) return face.load();
        const relevant = relevantText(sampleText, spec.unicodeRange);
        if (relevant.trim() === "") return Promise.resolve(face);
        // The DOM lib signature omits the optional text argument that
        // browsers accept to scope loading to covered glyphs.
        const loadable = face as FontFace & { load(text?: string): Promise<FontFace> };
        return loadable.load(relevant);
      }),
    );
  })().catch((error: unknown) => {
    loadCache.delete(key);
    throw error;
  });
  loadCache.set(key, promise);
  return promise;
}

/** Test hook: forget cached loads (font data only, no widget state). */
export function resetFontFaceCacheForTests(): void {
  loadCache.clear();
}
