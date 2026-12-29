import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FONT_FAMILIES,
  ensureFontFace,
  fontFamilyStack,
  resetFontFaceCacheForTests,
  resolveFontWeight,
} from "../src/fonts/fonts";

interface FakeFace {
  family: string;
  source: string;
  descriptors: FontFaceDescriptors | undefined;
  promise: Promise<FakeFace>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
  load: () => Promise<FakeFace>;
}

const faces: FakeFace[] = [];

class FakeFontFace {
  readonly family: string;
  readonly source: string;
  readonly descriptors: FontFaceDescriptors | undefined;
  readonly promise: Promise<FakeFontFace>;
  private readonly resolvePromise: () => void;
  private readonly rejectPromise: (reason?: unknown) => void;

  constructor(family: string, source: string, descriptors?: FontFaceDescriptors) {
    this.family = family;
    this.source = source;
    this.descriptors = descriptors;
    let resolvePromise!: () => void;
    let rejectPromise!: (reason?: unknown) => void;
    this.promise = new Promise<FakeFontFace>((resolve, reject) => {
      resolvePromise = () => resolve(this);
      rejectPromise = reject;
    });
    this.resolvePromise = resolvePromise;
    this.rejectPromise = rejectPromise;
    faces.push(this as unknown as FakeFace);
  }

  load(): Promise<FakeFontFace> {
    return this.promise;
  }

  resolve(): void {
    this.resolvePromise();
  }

  reject(reason?: unknown): void {
    this.rejectPromise(reason ?? new Error("font-load-failed"));
  }
}

function resolveAllFaces(): void {
  for (const face of faces) (face as unknown as FakeFontFace).resolve();
}

function rejectAllFaces(): void {
  for (const face of faces) (face as unknown as FakeFontFace).reject();
}

beforeEach(() => {
  faces.length = 0;
  resetFontFaceCacheForTests();
  vi.stubGlobal("FontFace", FakeFontFace);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { add: vi.fn(() => undefined), delete: vi.fn() },
  });
});

afterEach(() => {
  resetFontFaceCacheForTests();
  Reflect.deleteProperty(document, "fonts");
  vi.unstubAllGlobals();
});

describe("font family metadata", () => {
  it("registers unique Miroli families with the required subsets and weights", () => {
    expect(Object.keys(FONT_FAMILIES).sort()).toEqual([
      "digital",
      "inter",
      "montserrat",
      "roboto",
      "roboto-mono",
    ]);
    const families = Object.values(FONT_FAMILIES).map((definition) => definition.family);
    expect(new Set(families).size).toBe(families.length);
    for (const family of families) expect(family.startsWith("Miroli ")).toBe(true);

    for (const id of ["inter", "roboto", "montserrat", "roboto-mono"] as const) {
      const definition = FONT_FAMILIES[id];
      if (!definition) throw new Error(`missing ${id}`);
      expect(definition.weights).toEqual([100, 300, 400, 500, 600, 700]);
      expect(definition.faces).toHaveLength(4);
      const ranges = definition.faces.map((face) => face.unicodeRange).join(" ");
      // Cyrillic subset must cover Ё U+0401 and ё U+0451; latin-ext and
      // latin subsets together cover the diacritics of the six locales.
      expect(ranges).toContain("U+400-45F");
      expect(ranges).toContain("U+100-");
      expect(ranges).toContain("U+20-7E");
      for (const face of definition.faces) {
        expect(face.url).toContain(".woff2");
        expect(face.weight).toContain("100");
      }
    }

    const digital = FONT_FAMILIES.digital;
    if (!digital) throw new Error("missing digital");
    expect(digital.family).toBe("Miroli Digital 7Seg");
    expect(digital.weights).toEqual([300, 400, 700]);
    expect(digital.faces.map((face) => face.weight).sort()).toEqual(["300", "400", "700"]);
    // Digits and colon are inside U+30-3A.
    expect(digital.faces[0]?.unicodeRange).toContain("U+30-3A");
  });

  it("resolves nearest real weights with ties to the lower weight", () => {
    const inter = FONT_FAMILIES.inter as NonNullable<(typeof FONT_FAMILIES)["inter"]>;
    const digital = FONT_FAMILIES.digital as NonNullable<(typeof FONT_FAMILIES)["digital"]>;
    expect(resolveFontWeight(inter, "300")).toBe(300);
    expect(resolveFontWeight(inter, 500)).toBe(500);
    expect(resolveFontWeight(digital, "100")).toBe(300);
    expect(resolveFontWeight(digital, "500")).toBe(400);
    expect(resolveFontWeight(digital, "600")).toBe(700);
    // 550 is equally distant from 400 and 700: the lower weight wins.
    expect(resolveFontWeight(digital, "550")).toBe(400);
  });

  it("builds stacks with the unique family first and a readable fallback", () => {
    const inter = FONT_FAMILIES.inter as NonNullable<(typeof FONT_FAMILIES)["inter"]>;
    const digital = FONT_FAMILIES.digital as NonNullable<(typeof FONT_FAMILIES)["digital"]>;
    expect(fontFamilyStack(inter)).toContain('"Miroli Inter", Inter, system-ui');
    expect(fontFamilyStack(digital)).toContain('"Miroli Digital 7Seg", "Roboto Mono"');
    expect(fontFamilyStack(digital)).toContain("monospace");
  });
});

describe("ensureFontFace loading", () => {
  it("shares one registration across concurrent identical requests", async () => {
    const inter = FONT_FAMILIES.inter as NonNullable<(typeof FONT_FAMILIES)["inter"]>;
    const first = ensureFontFace(inter, "300");
    const second = ensureFontFace(inter, 300);
    const third = ensureFontFace(inter, "300", document);
    expect(second).toBe(first);
    expect(third).toBe(first);
    // Four subset faces for Inter, each load() pending until resolved.
    expect(faces).toHaveLength(4);
    expect(faces.every((face) => face.family === "Miroli Inter")).toBe(true);
    resolveAllFaces();
    await first;
    const again = ensureFontFace(inter, "300");
    expect(again).toBe(first);
    // Variable faces register once for the whole weight range.
    expect(ensureFontFace(inter, "700")).toBe(first);
    expect(faces).toHaveLength(4);
  });

  it("loads only the resolved static face for Digital weights", async () => {
    const digital = FONT_FAMILIES.digital as NonNullable<(typeof FONT_FAMILIES)["digital"]>;
    const pending = ensureFontFace(digital, "600");
    expect(faces).toHaveLength(1);
    expect(faces[0]?.family).toBe("Miroli Digital 7Seg");
    expect(faces[0]?.descriptors?.weight).toBe("700");
    resolveAllFaces();
    await pending;
  });

  it("evicts a failed load so a later explicit request retries", async () => {
    const roboto = FONT_FAMILIES.roboto as NonNullable<(typeof FONT_FAMILIES)["roboto"]>;
    const failed = ensureFontFace(roboto, "400");
    const expectation = expect(failed).rejects.toThrow();
    rejectAllFaces();
    await expectation;
    const retried = ensureFontFace(roboto, "400");
    expect(retried).not.toBe(failed);
    expect(faces).toHaveLength(8);
    resolveAllFaces();
    await retried;
  });

  it("waits for new subsets and shares overlapping loads across weights", async () => {
    const inter = FONT_FAMILIES.inter!;
    const digits = ensureFontFace(inter, "300", document, "23:45");
    const both = ensureFontFace(inter, "400", document, "23:45 Москва");
    expect(both).not.toBe(digits);
    expect(faces).toHaveLength(2);
    const latin = faces.find((f) => f.source.includes("-latin-"))!;
    const cyrillic = faces.find((f) => f.source.includes("-cyrillic-"))!;
    latin.resolve();
    await digits;
    const failure = expect(both).rejects.toThrow("unavailable");
    cyrillic.reject(new Error("unavailable"));
    await failure;
    expect(document.fonts.delete).toHaveBeenCalledWith(cyrillic);
    expect(document.fonts.delete).toHaveBeenCalledTimes(1);
    const retry = ensureFontFace(inter, "300", document, "00:00 Ёж");
    expect(faces).toHaveLength(3);
    expect(faces[2]?.source).toBe(cyrillic.source);
    faces[2]?.resolve();
    await retry;
    await ensureFontFace(inter, "700", document, "Я");
    expect(faces).toHaveLength(3);
  });

  it("registers fonts independently in different documents", async () => {
    const other = document.implementation.createHTMLDocument();
    const add = vi.fn();
    Object.defineProperty(other, "fonts", { value: { add } });
    const first = ensureFontFace(FONT_FAMILIES.digital!, "400", document, "12");
    const second = ensureFontFace(FONT_FAMILIES.digital!, "400", other, "12");
    expect(add).toHaveBeenCalledTimes(1);
    expect(faces).toHaveLength(2);
    resolveAllFaces();
    await Promise.all([first, second]);
  });

  it("resolves without FontFace support and keeps the fallback stack usable", async () => {
    vi.stubGlobal("FontFace", undefined);
    const mono = FONT_FAMILIES["roboto-mono"] as NonNullable<(typeof FONT_FAMILIES)["roboto-mono"]>;
    await expect(ensureFontFace(mono, "400")).resolves.toBeUndefined();
    expect(faces).toHaveLength(0);
    expect(fontFamilyStack(mono)).toContain("monospace");
  });
});
