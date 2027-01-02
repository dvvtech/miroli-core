import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinWidgetRegistry, resolveSettings, type MiroliConfiguration } from "@miroli/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import {
  parseConfiguration,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
} from "../src/configuration/index.js";

const DEMO_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "examples",
  "clock-demo",
  "miroli.json",
);

const apps: BuiltApp[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function readDemo(): Promise<{ text: string; config: MiroliConfiguration }> {
  const text = await readFile(DEMO_PATH, "utf8");
  const parsed = parseConfiguration(JSON.parse(text) as unknown);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.issues)).toBe(true);
  if (!parsed.success) throw new Error("demo must parse");
  return { text, config: parsed.value };
}

function effective(config: MiroliConfiguration, widgetId: string) {
  const record = builtinWidgetRegistry.get("miroli.clock");
  expect(record).toBeDefined();
  for (const page of config.pages) {
    const widget = page.widgets.find((w) => w.id === widgetId);
    if (!widget) continue;
    const resolved = resolveSettings(record!.settings, widget.settings);
    expect(resolved.success).toBe(true);
    if (!resolved.success) throw new Error("unreachable");
    const s = resolved.value as Record<string, unknown>;
    return {
      widget,
      settings: s,
      language: s.useDeviceLanguage ? config.device.language : (s.language as string),
      timeZone: s.useDeviceTimeZone ? config.device.timeZone : (s.timeZone as string),
    };
  }
  throw new Error(`widget ${widgetId} not found`);
}

describe("clock demo configuration (MC-003G7)", () => {
  it("is a valid v2 document with three pages, 1/3/4 real clock instances and stable UUIDs", async () => {
    const { text, config } = await readDemo();
    // JSON round-trip stays valid and structurally identical.
    const roundTrip = parseConfiguration(JSON.parse(JSON.stringify(config)) as unknown);
    expect(roundTrip.success).toBe(true);
    expect(roundTrip.success && roundTrip.value).toEqual(config);

    expect(config.schemaVersion).toBe(2);
    expect(config.revision).toBe(1);
    expect(config.device).toEqual({
      name: "Miroli",
      language: "ru-RU",
      timeZone: "Europe/Moscow",
      hourFormat: "24",
      dateFormat: "inherit",
    });
    expect(config.display.rotation).toBe(0);
    expect(config.pages.map((p) => p.name)).toEqual([
      "Основная",
      "Мировое время",
      "Оформление часов",
    ]);
    expect(config.activePageId).toBe(config.pages[0]!.id);
    for (const page of config.pages) expect(page.background.color).toBe("#000000");

    const widgets = config.pages.flatMap((p) => p.widgets);
    expect(config.pages.map((p) => p.widgets.length)).toEqual([1, 3, 4]);
    expect(widgets).toHaveLength(8);
    expect(new Set(widgets.map((w) => w.id)).size).toBe(8);
    expect(new Set(config.pages.map((p) => p.id)).size).toBe(3);

    const record = builtinWidgetRegistry.get("miroli.clock");
    expect(record).toBeDefined();
    for (const widget of widgets) {
      expect(widget.type).toBe("miroli.clock");
      expect(widget.settingsVersion).toBe(record!.manifest.settingsVersion);
      expect(widget.visible).toBe(true);
      expect(widget.name.trim()).not.toBe("");
      expect(widget.layouts.landscape).toBeDefined();
      expect(widget.layouts.portrait).toBeDefined();
      // No unknown settings keys in the shipped example itself.
      for (const key of Object.keys(widget.settings)) {
        expect(Object.hasOwn(record!.settings, key), key).toBe(true);
      }
      const resolved = resolveSettings(record!.settings, widget.settings);
      expect(resolved.success, widget.id).toBe(true);
    }
    void text;
  });

  it("carries the required effective language, zones, visibility and compositions", async () => {
    const { config } = await readDemo();
    const [main, ...rest] = config.pages.flatMap((p) => p.widgets);
    expect(main).toBeDefined();

    const mainEff = effective(config, main!.id);
    expect(mainEff.settings.appearance).toBe("classic");
    expect(mainEff.settings.timeFont).toBe("inter");
    expect(mainEff.settings.timeFontWeight).toBe("300");
    expect(mainEff.settings.hourFormat).toBe("24");
    expect(mainEff.language).toBe("ru-RU");
    expect(mainEff.timeZone).toBe("Europe/Moscow");
    expect(mainEff.settings.showCity).toBe(false);
    expect(mainEff.settings.showDate).toBe(true);
    expect(mainEff.settings.showWeekday).toBe(true);
    expect(mainEff.settings.showSeconds).toBe(false);
    expect(mainEff.settings.blinkSeparator).toBe(false);
    expect(mainEff.widget.settings.cityName).toBe("Москва");

    const world = config.pages[1]!.widgets;
    expect(world.map((w) => w.settings.cityName)).toEqual(["Москва", "Лондон", "Токио"]);
    expect(world.map((w) => w.settings.timeZone)).toEqual([
      "Europe/Moscow",
      "Europe/London",
      "Asia/Tokyo",
    ]);
    for (const widget of world) {
      const eff = effective(config, widget.id);
      expect(eff.settings.appearance).toBe("classic");
      expect(eff.settings.timeFont).toBe("inter");
      expect(eff.settings.useDeviceTimeZone).toBe(false);
      expect(eff.settings.showCity).toBe(true);
      expect(eff.settings.showDate).toBe(true);
      expect(eff.settings.showWeekday).toBe(true);
      expect(eff.settings.showSeconds).toBe(true);
      expect(eff.language).toBe("ru-RU");
      expect(eff.timeZone).toBe(eff.settings.timeZone);
    }

    const styling = config.pages[2]!.widgets;
    expect(
      styling.map((w) => [w.settings.appearance, w.settings.timeFont, w.settings.dateFont]),
    ).toEqual([
      ["classic", "inter", "inter"],
      ["horizontal", "roboto", "roboto"],
      ["extended", "montserrat", "montserrat"],
      ["classic", "digital", "inter"],
    ]);
    for (const widget of styling) {
      const eff = effective(config, widget.id);
      expect(eff.settings.hourFormat).toBe("24");
      expect(eff.settings.showDate).toBe(true);
      expect(eff.settings.showWeekday).toBe(true);
      expect(eff.settings.showSeconds).toBe(true);
      expect(eff.language).toBe("ru-RU");
      expect(eff.timeZone).toBe("Europe/Moscow");
    }
    void rest;
  });

  it("places every rectangle inside the minimal logical canvas without overlap, centred main clock", async () => {
    const { config } = await readDemo();
    // Minimal canvas per orientation: short side 1080, long side from 1024x600 = 1843.2.
    const minimal = {
      landscape: { width: 1843.2, height: 1080 },
      portrait: { width: 1080, height: 1843.2 },
    } as const;
    for (const page of config.pages) {
      for (const orientation of ["landscape", "portrait"] as const) {
        const rects = page.widgets.map((w) => ({ id: w.id, ...w.layouts[orientation]! }));
        for (const r of rects) {
          expect(r.width).toBeGreaterThan(0);
          expect(r.height).toBeGreaterThan(0);
          expect(r.x).toBeGreaterThanOrEqual(0);
          expect(r.y).toBeGreaterThanOrEqual(0);
          expect(r.x + r.width, `${page.name}/${orientation}/${r.id}`).toBeLessThanOrEqual(
            minimal[orientation].width,
          );
          expect(r.y + r.height, `${page.name}/${orientation}/${r.id}`).toBeLessThanOrEqual(
            minimal[orientation].height,
          );
        }
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i]!;
            const b = rects[j]!;
            const overlap =
              a.x < b.x + b.width &&
              b.x < a.x + a.width &&
              a.y < b.y + b.height &&
              b.y < a.y + a.height;
            expect(overlap, `${page.name}/${orientation}`).toBe(false);
          }
        }
      }
    }
    // Main clock centred on the 16:9 reference canvases.
    const mainWidget = config.pages[0]!.widgets[0]!;
    const land = mainWidget.layouts.landscape!;
    expect(land.x + land.width / 2).toBe(960);
    expect(land.y + land.height / 2).toBe(540);
    const port = mainWidget.layouts.portrait!;
    expect(port.x + port.width / 2).toBe(540);
    expect(port.y + port.height / 2).toBe(960);

    // World time: one row landscape, one column portrait, declared order.
    const world = config.pages[1]!.widgets;
    expect(new Set(world.map((w) => w.layouts.landscape!.y)).size).toBe(1);
    const xs = world.map((w) => w.layouts.landscape!.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(world.map((w) => w.layouts.portrait!.x)).size).toBe(1);
    const ys = world.map((w) => w.layouts.portrait!.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });

  it("loads through buildApp as sequence 1 start page; selectPage is projection-only and 1000 switches keep revision/files", async () => {
    const { text } = await readDemo();
    const sourceHash = createHash("sha256").update(text).digest("hex");
    const dir = await mkdtemp(join(tmpdir(), "miroli-clock-demo-"));
    tempDirs.push(dir);
    await writeFile(join(dir, PRIMARY_FILE_NAME), text, "utf8");

    const built = await buildApp({ logger: false, dataDir: dir });
    apps.push(built);
    const first = built.displayStateService.getSnapshot();
    expect(first.status).toBe("ready");
    if (first.status !== "ready") throw new Error("unreachable");
    expect(first.sequence).toBe(1);
    expect(first.revision).toBe(1);
    expect(first.page.id).toBe("10000000-0000-4000-8000-000000000001");
    expect(first.page.widgets.map((w) => w.id)).toEqual(["20000000-0000-4000-8000-000000000001"]);

    const fileBefore = await readFile(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = existsSync(join(dir, BACKUP_FILE_NAME))
      ? await readFile(join(dir, BACKUP_FILE_NAME))
      : null;

    // Repeat of the current page: unchanged, no sequence/revision/file change.
    expect(built.displayStateService.selectPage(first.page.id)).toBe("unchanged");
    expect(built.displayStateService.getSnapshot().sequence).toBe(1);

    expect(built.displayStateService.selectPage("10000000-0000-4000-8000-000000000002")).toBe(
      "changed",
    );
    const second = built.displayStateService.getSnapshot();
    expect(second.status).toBe("ready");
    if (second.status === "ready") {
      expect(second.page.widgets).toHaveLength(3);
      expect(second.revision).toBe(1);
    }

    expect(built.displayStateService.selectPage("10000000-0000-4000-8000-000000000003")).toBe(
      "changed",
    );
    const third = built.displayStateService.getSnapshot();
    if (third.status === "ready") expect(third.page.widgets).toHaveLength(4);

    // 1000 real (changed) switches between two different pages.
    const seqBefore = built.displayStateService.getSnapshot().sequence;
    const pages = ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002"];
    for (let i = 0; i < 1000; i++) {
      const nextId = pages[i % 2]!;
      // Current page is page3 at loop start; first iteration changes, then alternates.
      expect(built.displayStateService.selectPage(nextId)).toBe("changed");
    }
    const after = built.displayStateService.getSnapshot();
    expect(after.sequence).toBe(seqBefore + 1000);
    if (after.status === "ready") expect(after.revision).toBe(1);
    expect(after.status).toBe("ready");

    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(fileBefore);
    const backupAfter = existsSync(join(dir, BACKUP_FILE_NAME))
      ? await readFile(join(dir, BACKUP_FILE_NAME))
      : null;
    expect(backupAfter).toEqual(backupBefore);

    // Shipped example itself untouched.
    const sourceAfter = await readFile(DEMO_PATH, "utf8");
    expect(createHash("sha256").update(sourceAfter).digest("hex")).toBe(sourceHash);
  });
});
