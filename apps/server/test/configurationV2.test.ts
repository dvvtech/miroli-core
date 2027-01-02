import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigurationStorage,
  createDefaultConfiguration,
  defaultConfigurationFileSystem,
  loadConfiguration,
  migrateConfigurationV1toV2,
  parseConfiguration,
  parseConfigurationV1,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
} from "../src/configuration/index.js";
import { ConfigurationManager } from "../src/configuration/index.js";
import { checkDataCompatibility } from "../src/deployment/deployLogic.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-mc004a-v2-"));
  dirs.push(dir);
  return dir;
}

function sequenceUuid(): () => string {
  let counter = 0;
  return () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
}

/** Builds a legacy v1 document by stripping every MC-004A field. */
function v1Document(): Record<string, unknown> {
  const created = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: sequenceUuid() });
  const doc = JSON.parse(JSON.stringify(created)) as Record<string, unknown>;
  doc.schemaVersion = 1;
  const device = doc.device as Record<string, unknown>;
  delete device.hourFormat;
  delete device.dateFormat;
  const editor = doc.editor as Record<string, unknown>;
  delete editor.snapToCenter;
  delete editor.snapToWidgets;
  delete editor.showGuides;
  delete doc.pageRotation;
  const pages = doc.pages as Array<Record<string, unknown>>;
  for (const page of pages) {
    delete page.autoRotation;
    const widgets = page.widgets as Array<Record<string, unknown>>;
    for (const widget of widgets) {
      const layouts = widget.layouts as Record<string, Record<string, unknown>>;
      for (const layout of Object.values(layouts)) delete layout.source;
      // Legacy clock: blink explicitly off in stored settings.
      (widget.settings as Record<string, unknown>).blinkSeparator = false;
    }
  }
  return doc;
}

describe("Configuration v2 factory and parser (MC-004A)", () => {
  it("factory emits every v2 default, including blinking new clocks", () => {
    const created = createDefaultConfiguration({ timeZone: "UTC", uuid: sequenceUuid() });
    expect(created.schemaVersion).toBe(2);
    expect(created.pageRotation).toEqual({ enabled: false, intervalSeconds: 30 });
    expect(created.device).toMatchObject({ hourFormat: "24", dateFormat: "inherit" });
    expect(created.editor).toMatchObject({
      showGrid: true,
      snapToGrid: true,
      snapToCenter: true,
      snapToWidgets: true,
      showGuides: true,
    });
    const page = created.pages[0]!;
    expect(page.autoRotation).toEqual({ enabled: true, intervalSeconds: null });
    const widget = page.widgets[0]!;
    expect(widget.settings.blinkSeparator).toBe(true);
    expect(widget.layouts.landscape?.source).toBe("user");
    expect(widget.layouts.portrait?.source).toBe("user");
    expect(parseConfiguration(created).success).toBe(true);
  });

  it("strictly validates interval bounds, regional formats and layout source", () => {
    const base = createDefaultConfiguration({ timeZone: "UTC", uuid: sequenceUuid() });
    const mutated = (mutate: (doc: typeof base) => void): unknown => {
      const doc = structuredClone(base);
      mutate(doc);
      return doc;
    };
    const variants: Array<[string, (doc: typeof base) => void]> = [
      ["global interval below minimum", (d) => void (d.pageRotation.intervalSeconds = 4)],
      ["global interval above maximum", (d) => void (d.pageRotation.intervalSeconds = 86_401)],
      ["fractional interval", (d) => void (d.pageRotation.intervalSeconds = 30.5)],
      ["page interval below minimum", (d) => void (d.pages[0]!.autoRotation.intervalSeconds = 4)],
      ["bad hour format", (d) => void ((d.device as { hourFormat: string }).hourFormat = "25")],
      ["bad date format", (d) => void ((d.device as { dateFormat: string }).dateFormat = "bogus")],
      [
        "bad layout source",
        (d) =>
          void ((d.pages[0]!.widgets[0]!.layouts.landscape as { source: string }).source = "x"),
      ],
    ];
    for (const [label, mutate] of variants) {
      const result = parseConfiguration(mutated(mutate));
      expect(result.success, label).toBe(false);
    }
    // Boundary and null-inherit values are accepted.
    const ok = parseConfiguration(
      mutated((d) => {
        d.pageRotation.intervalSeconds = 86_400;
        d.pages[0]!.autoRotation.intervalSeconds = 5;
        d.device.hourFormat = "12";
        d.device.dateFormat = "dot";
      }),
    );
    expect(ok.success).toBe(true);
    // Unknown Core fields at every new level stay rejected.
    const unknownTop = { ...structuredClone(base), surprise: 1 };
    expect(parseConfiguration(unknownTop).success).toBe(false);
    const unknownDevice = mutated((d) => Object.assign(d.device, { surprise: 1 }));
    expect(parseConfiguration(unknownDevice).success).toBe(false);
  });

  it("preserves opaque widget settings and future settingsVersions untouched", () => {
    const base = createDefaultConfiguration({ timeZone: "UTC", uuid: sequenceUuid() });
    const widget = base.pages[0]!.widgets[0]!;
    widget.type = "future-widget";
    widget.settingsVersion = 42;
    widget.settings = { nested: { list: [1, 2, { deep: true }] }, futureKey: "kept" };
    const parsed = parseConfiguration(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.value.pages[0]?.widgets[0]).toMatchObject({
        type: "future-widget",
        settingsVersion: 42,
        settings: { futureKey: "kept" },
      });
    }
  });

  it("future schemaVersion remains a distinct unsupported-version issue", () => {
    const result = parseConfiguration({ schemaVersion: 3, revision: 1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.issues[0]?.code).toBe("unsupported_schema_version");
  });
});

describe("v1 → v2 migration (MC-004A)", () => {
  it("migrates in memory preserving ids, order, settings, blink absence and settings", () => {
    const v1 = v1Document();
    // One clock variant without an explicit blink field keeps it absent.
    const pages = v1.pages as Array<{ widgets: Array<{ settings: Record<string, unknown> }> }>;
    delete pages[0]!.widgets[0]!.settings.blinkSeparator;
    const parsedV1 = parseConfigurationV1(v1);
    expect(parsedV1.success).toBe(true);

    const migrated = migrateConfigurationV1toV2(JSON.parse(JSON.stringify(v1)) as unknown);
    const parsed = parseConfiguration(migrated);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsedV1.success) return;
    expect(parsed.value.schemaVersion).toBe(2);
    expect(parsed.value.revision).toBe(parsedV1.value.revision);
    expect(parsed.value.activePageId).toBe(parsedV1.value.activePageId);
    expect(parsed.value.pages.map((p) => p.id)).toEqual(parsedV1.value.pages.map((p) => p.id));
    const widget = parsed.value.pages[0]!.widgets[0]!;
    expect(widget.id).toBe(parsedV1.value.pages[0]!.widgets[0]!.id);
    expect(widget.settings).toEqual(parsedV1.value.pages[0]!.widgets[0]!.settings);
    expect(Object.hasOwn(widget.settings, "blinkSeparator")).toBe(false);
    expect(widget.layouts.landscape?.source).toBe("user");
    expect(parsed.value.pageRotation).toEqual({ enabled: false, intervalSeconds: 30 });
    expect(parsed.value.pages[0]?.autoRotation).toEqual({ enabled: true, intervalSeconds: null });
  });

  it("loader migrates once: archive + backup hold exact v1 bytes, second load is stable", async () => {
    const dir = await tempDir();
    const v1 = v1Document();
    const v1Bytes = Buffer.from(`${JSON.stringify(v1, null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), v1Bytes);

    const storage = new ConfigurationStorage(dir);
    const first = await loadConfiguration(storage);
    expect(first).toMatchObject({ status: "ready", migrated: true, schemaVersion: 2 });
    if (first.status === "ready") expect(first.configuration.revision).toBe(2);

    // Durable rollback source: exact v1 bytes archived under a dedicated
    // name and as the backup; the archive still validates as v1.
    const entries = await readdir(dir);
    const archives = entries.filter((name) => name.startsWith("miroli.pre-v2-migration."));
    expect(archives).toHaveLength(1);
    const archiveBytes = await readFile(join(dir, archives[0]!));
    expect(archiveBytes).toEqual(v1Bytes);
    expect(parseConfigurationV1(JSON.parse(archiveBytes.toString("utf8")) as unknown).success).toBe(
      true,
    );
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(v1Bytes);
    const primaryNow = JSON.parse(await readFile(join(dir, PRIMARY_FILE_NAME), "utf8")) as {
      schemaVersion: number;
      revision: number;
    };
    expect(primaryNow).toMatchObject({ schemaVersion: 2, revision: 2 });

    const second = await loadConfiguration(new ConfigurationStorage(dir));
    expect(second).toMatchObject({ status: "ready", migrated: false, schemaVersion: 2 });
    if (second.status === "ready") expect(second.configuration.revision).toBe(2);
    expect(
      (await readdir(dir)).filter((n) => n.startsWith("miroli.pre-v2-migration.")),
    ).toHaveLength(1);
  });

  it("damaged v1 never migrates: recovery leaves bytes untouched", async () => {
    const dir = await tempDir();
    const v1 = v1Document();
    (v1.device as Record<string, unknown>).timeZone = "Mars/Olympus";
    const bytes = Buffer.from(`${JSON.stringify(v1, null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), bytes);

    const result = await loadConfiguration(new ConfigurationStorage(dir));
    expect(result).toMatchObject({ status: "recovery", code: "migration-failed" });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(bytes);
  });

  it("archive write failure aborts migration before publishing anything", async () => {
    const dir = await tempDir();
    const v1Bytes = Buffer.from(`${JSON.stringify(v1Document(), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), v1Bytes);
    const fileSystem = {
      ...defaultConfigurationFileSystem,
      open: async (path: string, flags: string, mode?: number) => {
        if (path.includes("pre-v2-migration")) {
          const error = new Error("injected archive failure") as Error & { code: string };
          error.code = "EIO";
          throw error;
        }
        return defaultConfigurationFileSystem.open(path, flags, mode);
      },
    };
    const result = await loadConfiguration(new ConfigurationStorage(dir, { fileSystem }));
    expect(result).toMatchObject({ status: "recovery", code: "write-not-committed" });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(v1Bytes);
  });
});

// MC-004A-R1 F4: manual rollback v2 → v1 on isolated temporary data.
// The pre-MC-004A binary is modelled exactly as its loader was wired
// then: target schema 1 with only the v1 validator and no migration
// steps. Real release switching/installation is NOT performed; the
// deployment compatibility gate is the production function itself.
describe("MC-004A-R1 F4: full v1 → v2 → v1 rollback cycle on temporary data", () => {
  const v1OnlyLoader = {
    targetSchemaVersion: 1,
    validators: { 1: parseConfigurationV1 },
    migrations: {},
  } as const;

  async function releaseDir(supported: number[]): Promise<string> {
    const dir = await tempDir();
    await writeFile(
      join(dir, "release.json"),
      JSON.stringify({ supportedSchemaVersions: supported }),
      "utf8",
    );
    return dir;
  }

  async function migratedDir(): Promise<{
    dir: string;
    v1Bytes: Buffer;
    archiveName: string;
  }> {
    const dir = await tempDir();
    const v1Bytes = Buffer.from(`${JSON.stringify(v1Document(), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), v1Bytes);
    const loaded = await loadConfiguration(new ConfigurationStorage(dir));
    expect(loaded).toMatchObject({ status: "ready", migrated: true, schemaVersion: 2 });
    const archives = (await readdir(dir)).filter((n) => n.startsWith("miroli.pre-v2-migration."));
    expect(archives).toHaveLength(1);
    return { dir, v1Bytes, archiveName: archives[0]! };
  }

  it("negative: restoring only miroli.json from the archive leaves a v2 .bak as a write obstacle, archive untouched", async () => {
    const { dir, v1Bytes, archiveName } = await migratedDir();
    // One real v2 save: .bak now holds the migrated v2 document.
    const manager = new ConfigurationManager(new ConfigurationStorage(dir));
    const loaded = await manager.load({ allowInitialization: false });
    expect(loaded.status).toBe("ready");
    if (loaded.status !== "ready") return;
    const candidate = structuredClone(loaded.configuration);
    candidate.device.name = "V2 edit";
    const saved = await manager.save({ expected: { ...loaded.version }, candidate });
    expect(saved.status).toBe("saved");
    const backupSchema = JSON.parse(await readFile(join(dir, BACKUP_FILE_NAME), "utf8")) as {
      schemaVersion: number;
    };
    expect(backupSchema.schemaVersion).toBe(2);

    // The old, incomplete rollback recipe: only the primary is restored.
    await writeFile(join(dir, PRIMARY_FILE_NAME), v1Bytes);
    const result = await loadConfiguration(new ConfigurationStorage(dir), v1OnlyLoader);
    expect(result).toMatchObject({ status: "ready", migrated: false, schemaVersion: 1 });
    if (result.status === "ready") {
      expect(result.writeObstacles).toContainEqual(
        expect.objectContaining({ code: "backup-unsupported-version", role: "backup" }),
      );
    }
    expect(await readFile(join(dir, archiveName))).toEqual(v1Bytes);
  });

  it("full cycle: two v2 saves → gate blocks v1-only release → compatible v1 pair loads clean → saved v2 pair restores losslessly", async () => {
    const { dir, v1Bytes, archiveName } = await migratedDir();
    const v1Release = await releaseDir([1]);
    const v2Release = await releaseDir([1, 2]);

    // Two real manager saves on top of the migration.
    const manager = new ConfigurationManager(new ConfigurationStorage(dir));
    const loaded = await manager.load({ allowInitialization: false });
    if (loaded.status !== "ready") throw new Error("expected ready");
    const edit1 = structuredClone(loaded.configuration);
    edit1.device.name = "V2 edit 1";
    const save1 = await manager.save({ expected: { ...loaded.version }, candidate: edit1 });
    expect(save1.status).toBe("saved");
    if (save1.status !== "saved") return;
    const edit2 = structuredClone(save1.snapshot.configuration);
    edit2.pages[0]!.name = "V2 page edit 2";
    const save2 = await manager.save({ expected: { ...save1.snapshot.version }, candidate: edit2 });
    expect(save2.status).toBe("saved");
    if (save2.status !== "saved") return;
    expect(save2.snapshot.configuration.revision).toBe(4);

    // The deployment gate refuses a v1-only release over v2 data,
    // before any switch (production function, real manifest files).
    expect(() => checkDataCompatibility(dir, v1Release)).toThrow(/not supported/);
    expect(checkDataCompatibility(dir, v2Release)).toEqual({ schemaVersion: 2 });

    // Preserve the current v2 pair aside, byte-exactly, before any change.
    const savedPairDir = await tempDir();
    await mkdir(join(savedPairDir, "pair"), { recursive: true });
    const savedPrimary = await readFile(join(dir, PRIMARY_FILE_NAME));
    const savedBackup = await readFile(join(dir, BACKUP_FILE_NAME));
    await writeFile(join(savedPairDir, "pair", PRIMARY_FILE_NAME), savedPrimary);
    await writeFile(join(savedPairDir, "pair", BACKUP_FILE_NAME), savedBackup);
    expect(parseConfiguration(JSON.parse(savedPrimary.toString("utf8")) as unknown).success).toBe(
      true,
    );

    // Choose the concrete archive by listing and verifying it (no
    // wildcard substitution): exact pre-migration v1 bytes, valid v1.
    const candidates = (await readdir(dir)).filter((n) => n.startsWith("miroli.pre-v2-migration."));
    expect(candidates).toEqual([archiveName]);
    const archiveBytes = await readFile(join(dir, archiveName));
    expect(archiveBytes).toEqual(v1Bytes);
    expect(parseConfigurationV1(JSON.parse(archiveBytes.toString("utf8")) as unknown).success).toBe(
      true,
    );

    // Prepare a compatible v1 pair: BOTH files from the verified archive.
    await writeFile(join(dir, PRIMARY_FILE_NAME), archiveBytes);
    await writeFile(join(dir, BACKUP_FILE_NAME), archiveBytes);
    expect(checkDataCompatibility(dir, v1Release)).toEqual({ schemaVersion: 1 });

    // The modelled v1 loader accepts the pair with no write obstacles.
    const v1Loaded = await loadConfiguration(new ConfigurationStorage(dir), v1OnlyLoader);
    expect(v1Loaded).toMatchObject({
      status: "ready",
      migrated: false,
      schemaVersion: 1,
      warnings: [],
      writeObstacles: [],
    });

    // Isolated-copy trial write through the loader's own storage
    // publication: with the primary removed, the v1 loader restores it
    // from the backup (a real write in the copy only).
    const copyDir = await tempDir();
    await writeFile(join(copyDir, PRIMARY_FILE_NAME), archiveBytes);
    await writeFile(join(copyDir, BACKUP_FILE_NAME), archiveBytes);
    await rm(join(copyDir, PRIMARY_FILE_NAME));
    const trial = await loadConfiguration(new ConfigurationStorage(copyDir), v1OnlyLoader);
    expect(trial).toMatchObject({ status: "ready", source: "recovery", schemaVersion: 1 });
    expect(await readFile(join(copyDir, PRIMARY_FILE_NAME))).toEqual(archiveBytes);

    // Rollback failure path: restoring the saved v2 pair brings back
    // every v2 edit; the archive was never modified by any loader.
    await writeFile(join(dir, PRIMARY_FILE_NAME), savedPrimary);
    await writeFile(join(dir, BACKUP_FILE_NAME), savedBackup);
    const restored = await loadConfiguration(new ConfigurationStorage(dir));
    expect(restored).toMatchObject({
      status: "ready",
      migrated: false,
      schemaVersion: 2,
      writeObstacles: [],
    });
    if (restored.status === "ready") {
      expect(restored.configuration.revision).toBe(4);
      expect(restored.configuration.device.name).toBe("V2 edit 1");
      expect(restored.configuration.pages[0]?.name).toBe("V2 page edit 2");
    }
    expect(await readFile(join(dir, archiveName))).toEqual(v1Bytes);
    expect(checkDataCompatibility(dir, v2Release)).toEqual({ schemaVersion: 2 });
  });
});
