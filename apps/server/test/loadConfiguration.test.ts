import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MiroliConfiguration, WidgetInstance } from "@miroli/shared";
import {
  BACKUP_FILE_NAME,
  ConfigurationStorage,
  createDefaultConfiguration,
  defaultConfigurationFileSystem,
  loadConfiguration,
  parseConfiguration,
  PRIMARY_FILE_NAME,
  type ConfigurationFileSystem,
  type ConfigurationSchemaValidator,
  type ConfigurationValidationIssue,
  type LoadConfigurationOptions,
} from "../src/configuration/index.js";

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-loader-"));
  tempRoots.push(dir);
  return dir;
}

function config(revision: number, name = `Device${revision}`): MiroliConfiguration {
  const created = createDefaultConfiguration({
    timeZone: "Europe/Moscow",
    uuid: () => `11111111-1111-4111-8111-${String(revision).padStart(12, "0")}`,
  });
  created.revision = revision;
  created.device.name = name;
  return created;
}

async function seedTo(dir: string, upToRevision: number): Promise<void> {
  const storage = new ConfigurationStorage(dir);
  expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });
  for (let revision = 2; revision <= upToRevision; revision++) {
    expect(await storage.replace(config(revision))).toMatchObject({ status: "saved" });
  }
}

async function bytes(path: string): Promise<Uint8Array> {
  return readFile(path);
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

async function archives(dir: string): Promise<string[]> {
  return (await entries(dir)).filter((name) => name.startsWith("miroli.corrupted."));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function specialConfig(): { value: MiroliConfiguration; bytes: Uint8Array } {
  const value = config(5, "Зеркало");
  const widget: WidgetInstance = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    type: "future-widget",
    settingsVersion: 42,
    name: "Виджет",
    visible: false,
    layouts: {
      landscape: { x: 1.5, y: 2, width: 300, height: 100, zIndex: 1, locked: true, source: "user" },
    },
    style: {
      opacity: 0.5,
      backgroundColor: "#11223344",
      borderRadius: 4,
      borderWidth: 1,
      borderColor: "#FFFFFF",
      padding: 8,
      rotation: 45,
    },
    settings: JSON.parse(
      '{"__proto__":{"x":1},"текст":"значение","секрет":"SECRET-SETTING"}',
    ) as WidgetInstance["settings"],
  };
  value.pages[0]!.widgets = [widget];
  return { value, bytes: Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8") };
}

interface BooleanFaultFlags {
  failArchiveCreate?: boolean;
  archiveNameConflict?: boolean;
  failPrimaryRenameBefore?: boolean;
  failPrimaryRenameAfter?: boolean;
  failSyncDirectoryAfterPrimary?: boolean;
  failReadPrimary?: boolean;
  gatePrimaryRename?: boolean;
  failReaddirOnce?: boolean;
}

interface FaultFlags extends BooleanFaultFlags {
  readdirEntriesOnce?: string[] | undefined;
  changePrimaryAfterReadOnce?: Uint8Array | undefined;
  changeBackupAfterReadOnce?: Uint8Array | undefined;
}

function secretError(): Error & { code: string } {
  const error = new Error("injected-secret-boom") as Error & { code: string };
  error.code = "EIO";
  return error;
}

/** Real filesystem with one-shot fault injection and publication counts. */
function faultFileSystem(flags: FaultFlags): {
  fileSystem: ConfigurationFileSystem;
  state: {
    primaryRenameAttempts: number;
    primaryRenames: number;
    backupRenames: number;
    archiveConflictPath?: string | undefined;
  };
  entered: Promise<void>;
  release: () => void;
} {
  const real = defaultConfigurationFileSystem;
  const state = {
    primaryRenameAttempts: 0,
    primaryRenames: 0,
    backupRenames: 0,
    archiveConflictPath: undefined as string | undefined,
  };
  let primaryPublished = false;
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => (enteredResolve = resolve));
  const gate = new Promise<void>((resolve) => (releaseResolve = resolve));
  const oneShot = (key: keyof BooleanFaultFlags): boolean => {
    if (!flags[key]) return false;
    flags[key] = false;
    return true;
  };

  const fileSystem: ConfigurationFileSystem = {
    ...real,
    open: async (path, flagsArg, mode) => {
      if (path.includes("miroli.corrupted.")) {
        if (oneShot("archiveNameConflict")) {
          state.archiveConflictPath = path;
          await writeFile(path, "foreign-archive", "utf8");
          const error = new Error("injected-secret-boom") as Error & { code: string };
          error.code = "EEXIST";
          throw error;
        }
        if (oneShot("failArchiveCreate")) throw secretError();
      }
      return real.open(path, flagsArg, mode);
    },
    readFile: async (path) => {
      if (path.endsWith(PRIMARY_FILE_NAME) && oneShot("failReadPrimary")) throw secretError();
      const data = await real.readFile(path);
      if (path.endsWith(PRIMARY_FILE_NAME) && flags.changePrimaryAfterReadOnce !== undefined) {
        const replacement = flags.changePrimaryAfterReadOnce;
        flags.changePrimaryAfterReadOnce = undefined;
        await writeFile(path, replacement);
      }
      if (path.endsWith(BACKUP_FILE_NAME) && flags.changeBackupAfterReadOnce !== undefined) {
        const replacement = flags.changeBackupAfterReadOnce;
        flags.changeBackupAfterReadOnce = undefined;
        await writeFile(path, replacement);
      }
      return data;
    },
    readdir: async (path) => {
      if (oneShot("failReaddirOnce")) throw secretError();
      if (flags.readdirEntriesOnce !== undefined) {
        const fake = flags.readdirEntriesOnce;
        flags.readdirEntriesOnce = undefined;
        return fake;
      }
      return real.readdir(path);
    },
    rename: async (from, to) => {
      if (to.endsWith(BACKUP_FILE_NAME)) {
        await real.rename(from, to);
        state.backupRenames += 1;
        return;
      }
      if (to.endsWith(PRIMARY_FILE_NAME) && from.includes(".tmp-primary")) {
        state.primaryRenameAttempts += 1;
        if (flags.gatePrimaryRename) {
          flags.gatePrimaryRename = false;
          enteredResolve();
          await gate;
        }
        if (oneShot("failPrimaryRenameBefore")) throw secretError();
        await real.rename(from, to);
        state.primaryRenames += 1;
        primaryPublished = true;
        if (oneShot("failPrimaryRenameAfter")) throw secretError();
        return;
      }
      await real.rename(from, to);
    },
    syncDirectory: async (path) => {
      if (primaryPublished && oneShot("failSyncDirectoryAfterPrimary")) throw secretError();
      await real.syncDirectory(path);
    },
  };

  return { fileSystem, state, entered, release: releaseResolve };
}

function loaderStorage(dir: string, fileSystem?: ConfigurationFileSystem): ConfigurationStorage {
  return new ConfigurationStorage(dir, fileSystem ? { fileSystem } : {});
}

// ---------------------------------------------------------------------------
// Normal selection (no writes on the happy path).

describe("ready from a valid primary, without any writes", () => {
  it("loads B/A and leaves every byte and the directory listing unchanged", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));
    const listingBefore = await entries(dir);

    const { fileSystem, state } = faultFileSystem({});
    const result = await loadConfiguration(loaderStorage(dir, fileSystem));

    expect(result).toMatchObject({
      status: "ready",
      source: "primary",
      migrated: false,
      schemaVersion: 2,
      warnings: [],
      writeObstacles: [],
    });
    if (result.status === "ready") expect(result.configuration.revision).toBe(2);
    expect(state.primaryRenameAttempts).toBe(0);
    expect(state.backupRenames).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
    expect(await entries(dir)).toEqual(listingBefore);
  });

  it("valid primary + damaged backup: ready with a warning, nothing overwritten", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const damagedBackup = Buffer.from('{"backup":"SECRET-BACKUP"', "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), damagedBackup);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.configuration.revision).toBe(2);
      expect(result.warnings).toEqual([
        { code: "backup-damaged", role: "backup", stage: "parse-json" },
      ]);
      expect(result.writeObstacles).toEqual([]);
    }
    expect(JSON.stringify(result.status === "ready" ? result.warnings : result)).not.toContain(
      "SECRET-BACKUP",
    );
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(damagedBackup);
  });

  it("valid primary + future backup: ready, replacement reported as blocked", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const futureBackup = Buffer.from(JSON.stringify({ schemaVersion: 99 }), "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), futureBackup);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.configuration.revision).toBe(2);
      expect(result.warnings).toContainEqual({
        code: "backup-unsupported-version",
        role: "backup",
        stage: "validate",
      });
      expect(result.writeObstacles).toContainEqual({
        code: "backup-unsupported-version",
        role: "backup",
        stage: "validate",
      });
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(futureBackup);
  });

  it("valid primary + backup is a directory: ready with a write obstacle", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    await rm(join(dir, BACKUP_FILE_NAME));
    await mkdir(join(dir, BACKUP_FILE_NAME));
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.writeObstacles).toContainEqual({
        code: "backup-not-regular-file",
        role: "backup",
        stage: "stat",
      });
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
  });

  it("valid primary + backup symlink: ready with obstacle, link target untouched", async (ctx) => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const target = join(dir, "target.txt");
    await writeFile(target, "target-bytes", "utf8");
    try {
      await rm(join(dir, BACKUP_FILE_NAME));
      await symlink(target, join(dir, BACKUP_FILE_NAME), "file");
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EOPNOTSUPP") {
        ctx.skip(); // Symlinks unavailable for this account/OS (e.g. Windows without privilege).
      }
      throw error;
    }
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.writeObstacles).toContainEqual({
        code: "backup-symlink",
        role: "backup",
        stage: "stat",
      });
    }
    expect(await readFile(target, "utf8")).toBe("target-bytes");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
  });
});

// ---------------------------------------------------------------------------
// Recovery from the backup.

describe("recovery from a valid backup", () => {
  it.each([
    ["invalid UTF-8", Buffer.from([0xff, 0x00, 0x41])],
    ["invalid JSON", Buffer.from('{"broken":"SECRET-PRIMARY"', "utf8")],
    ["invalid v1 schema", Buffer.from(JSON.stringify({ ...config(9), revision: 0 }), "utf8")],
  ])(
    "damaged primary (%s): archived byte-exactly, restored, backup untouched",
    async (_label, damaged) => {
      const dir = await makeDir();
      const special = specialConfig();
      await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
      await writeFile(join(dir, BACKUP_FILE_NAME), special.bytes);

      const result = await loadConfiguration(loaderStorage(dir));
      expect(result).toMatchObject({
        status: "ready",
        source: "recovery",
        migrated: false,
        schemaVersion: 2,
      });
      if (result.status === "ready") expect(result.configuration.revision).toBe(5);

      const found = await archives(dir);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^miroli\.corrupted\..+\.json$/);
      expect(await bytes(join(dir, found[0] as string))).toEqual(damaged);
      expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(special.bytes);
      expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(special.bytes);

      // Re-opened by a fresh instance: Cyrillic, __proto__, unknown widget
      // and future settingsVersion all survive.
      const reopened = await new ConfigurationStorage(dir).readPrimary();
      expect(reopened.status).toBe("ok");
      if (reopened.status === "ok") {
        expect(reopened.value.device.name).toBe("Зеркало");
        const widget = reopened.value.pages[0]?.widgets[0];
        expect(widget?.type).toBe("future-widget");
        expect(widget?.settingsVersion).toBe(42);
        expect(Object.hasOwn(widget?.settings ?? {}, "__proto__")).toBe(true);
        expect(widget?.settings["текст"]).toBe("значение");
      }
    },
  );

  it("missing primary: restored from the backup without an archive", async () => {
    const dir = await makeDir();
    const special = specialConfig();
    await writeFile(join(dir, BACKUP_FILE_NAME), special.bytes);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({ status: "ready", source: "recovery", migrated: false });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(special.bytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(special.bytes);
    expect(await archives(dir)).toEqual([]);
  });

  it("both files damaged: Recovery Mode, everything preserved, no archive", async () => {
    const dir = await makeDir();
    const damagedPrimary = Buffer.from('{"primary":"SECRET-PRIMARY"', "utf8");
    const damagedBackup = Buffer.from([0xff, 0xfe]);
    await writeFile(join(dir, PRIMARY_FILE_NAME), damagedPrimary);
    await writeFile(join(dir, BACKUP_FILE_NAME), damagedBackup);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toEqual({
      status: "recovery",
      code: "primary-damaged-no-usable-backup",
      role: "primary",
      stage: "parse-json",
      warnings: [],
    });
    expect(JSON.stringify(result)).not.toContain("SECRET-PRIMARY");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damagedPrimary);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(damagedBackup);
    expect(await archives(dir)).toEqual([]);
  });

  it("missing primary + damaged backup: Recovery Mode, files preserved", async () => {
    const dir = await makeDir();
    const damagedBackup = Buffer.from("{oops", "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), damagedBackup);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "backup-damaged-no-usable-backup",
      role: "backup",
      stage: "parse-json",
    });
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(damagedBackup);
    expect(await pathExists(join(dir, PRIMARY_FILE_NAME))).toBe(false);
  });

  it("future primary + valid backup: Recovery Mode, no fallback, nothing written", async () => {
    const dir = await makeDir();
    const future = Buffer.from(JSON.stringify({ schemaVersion: 99, any: "future" }), "utf8");
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), future);
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-unsupported-version",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(future);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    expect(await archives(dir)).toEqual([]);
  });

  it("missing primary + future backup: Recovery Mode, backup preserved", async () => {
    const dir = await makeDir();
    const futureBackup = Buffer.from(JSON.stringify({ schemaVersion: 99 }), "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), futureBackup);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "backup-unsupported-version",
      role: "backup",
    });
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(futureBackup);
    expect(await pathExists(join(dir, PRIMARY_FILE_NAME))).toBe(false);
  });

  it("directory in place of the primary: Recovery Mode even with a valid backup", async () => {
    const dir = await makeDir();
    await mkdir(join(dir, PRIMARY_FILE_NAME));
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-not-regular-file",
      role: "primary",
      stage: "stat",
    });
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("primary symlink: Recovery Mode, target untouched", async (ctx) => {
    const dir = await makeDir();
    const target = join(dir, "target.txt");
    await writeFile(target, "target-bytes", "utf8");
    try {
      await symlink(target, join(dir, PRIMARY_FILE_NAME), "file");
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EOPNOTSUPP") {
        ctx.skip();
      }
      throw error;
    }

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-symlink",
      role: "primary",
      stage: "stat",
    });
    expect(await readFile(target, "utf8")).toBe("target-bytes");
  });

  it("primary read error (adapter): Recovery Mode without the exception text; explicit retry on the same instance succeeds", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const flags: FaultFlags = { failReadPrimary: true };
    const { fileSystem } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const first = await loadConfiguration(storage);
    expect(first).toMatchObject({
      status: "recovery",
      code: "primary-unavailable",
      role: "primary",
      stage: "read",
    });
    expect(JSON.stringify(first)).not.toContain("injected-secret-boom");

    flags.failReadPrimary = false;
    const second = await loadConfiguration(storage);
    expect(second).toMatchObject({ status: "ready", source: "primary" });
    if (second.status === "ready") expect(second.configuration.revision).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Restore failure injection.

async function seedDamagedPrimary(dir: string): Promise<{
  damaged: Uint8Array;
  backupBytes: Uint8Array;
}> {
  await seedTo(dir, 2);
  const backupBytes = await bytes(join(dir, BACKUP_FILE_NAME));
  const damaged = Buffer.from('{"damaged":true', "utf8");
  await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
  return { damaged, backupBytes };
}

describe("restore failure injection", () => {
  it("archive creation failure: primary not replaced, explicit retry succeeds", async () => {
    const dir = await makeDir();
    const { damaged, backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { failArchiveCreate: true };
    const { fileSystem } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const first = await loadConfiguration(storage);
    expect(first).toMatchObject({
      status: "recovery",
      code: "write-not-committed",
      role: "primary",
      stage: "create-archive",
    });
    expect(JSON.stringify(first)).not.toContain("injected-secret-boom");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    expect(await archives(dir)).toEqual([]);

    const second = await loadConfiguration(storage);
    expect(second).toMatchObject({ status: "ready", source: "recovery" });
    const found = await archives(dir);
    expect(found).toHaveLength(1);
    expect(await bytes(join(dir, found[0] as string))).toEqual(damaged);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("archive name conflict: existing archive preserved, primary untouched", async () => {
    const dir = await makeDir();
    const { damaged, backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { archiveNameConflict: true };
    const { fileSystem, state } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const result = await loadConfiguration(storage);
    expect(result).toMatchObject({
      status: "recovery",
      code: "write-not-committed",
      stage: "create-archive",
    });
    expect(state.archiveConflictPath).toBeDefined();
    if (state.archiveConflictPath) {
      expect(await readFile(state.archiveConflictPath, "utf8")).toBe("foreign-archive");
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("rename refusal before publication: commit-uncertain, primary still damaged, single rename attempt", async () => {
    const dir = await makeDir();
    const { damaged, backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { failPrimaryRenameBefore: true };
    const { fileSystem, state } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const result = await loadConfiguration(storage);
    expect(result).toMatchObject({
      status: "recovery",
      code: "write-commit-uncertain",
      role: "primary",
      stage: "publish-primary",
    });
    expect(state.primaryRenameAttempts).toBe(1);
    expect(state.primaryRenames).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    // The archive was durably saved before the publish attempt.
    expect(await archives(dir)).toHaveLength(1);

    // Explicit retry re-reads the disk and completes the restore.
    const retry = await loadConfiguration(storage);
    expect(retry).toMatchObject({ status: "ready", source: "recovery" });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);
  });

  it("confirmation lost after rename: commit-uncertain but primary restored; retry reads it as-is", async () => {
    const dir = await makeDir();
    const { backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { failPrimaryRenameAfter: true };
    const { fileSystem, state } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const result = await loadConfiguration(storage);
    expect(result).toMatchObject({
      status: "recovery",
      code: "write-commit-uncertain",
      stage: "publish-primary",
    });
    expect(state.primaryRenames).toBe(1);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    const archiveCount = (await archives(dir)).length;

    const retry = await loadConfiguration(storage);
    expect(retry).toMatchObject({ status: "ready", source: "primary", migrated: false });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);
    expect((await archives(dir)).length).toBe(archiveCount);
  });

  it("directory sync failure after publication: commit-uncertain, primary restored", async () => {
    const dir = await makeDir();
    const { backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { failSyncDirectoryAfterPrimary: true };
    const { fileSystem } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const result = await loadConfiguration(storage);
    expect(result).toMatchObject({
      status: "recovery",
      code: "write-commit-uncertain",
      stage: "sync-directory",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);

    const retry = await loadConfiguration(storage);
    expect(retry).toMatchObject({ status: "ready", source: "primary" });
  });

  it("parallel loads: a second restore on the same instance is busy, lock released afterwards", async () => {
    const dir = await makeDir();
    const { backupBytes } = await seedDamagedPrimary(dir);
    const flags: FaultFlags = { gatePrimaryRename: true };
    const { fileSystem, entered, release } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);

    const firstCall = loadConfiguration(storage);
    await entered;
    const second = await loadConfiguration(storage);
    expect(second).toMatchObject({ status: "recovery", code: "write-busy" });

    release();
    const first = await firstCall;
    expect(first).toMatchObject({ status: "ready", source: "recovery" });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);

    // Lock released: a later load reads the restored primary normally.
    const third = await loadConfiguration(storage);
    expect(third).toMatchObject({ status: "ready", source: "primary" });
  });
});

// ---------------------------------------------------------------------------
// First launch.

describe("first launch (allowInitialization)", () => {
  function countingFactory(): {
    factory: () => MiroliConfiguration;
    calls: () => number;
  } {
    let calls = 0;
    return {
      factory: () => {
        calls += 1;
        return createDefaultConfiguration({
          timeZone: "Europe/Moscow",
          uuid: () => "11111111-1111-4111-8111-000000000001",
        });
      },
      calls: () => calls,
    };
  }

  it("missing directory + permission: initializes once; reload preserves UUID and revision without writes", async () => {
    const dir = join(await makeDir(), "data");
    const { factory, calls } = countingFactory();
    const storage = loaderStorage(dir);

    const first = await loadConfiguration(storage, {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(first).toMatchObject({
      status: "ready",
      source: "initialization",
      migrated: false,
    });
    expect(calls()).toBe(1);
    if (first.status === "ready") {
      expect(first.configuration.revision).toBe(1);
      expect(first.configuration.activePageId).toBe("11111111-1111-4111-8111-000000000001");
    }
    const primaryAfterInit = await bytes(join(dir, PRIMARY_FILE_NAME));
    const listingAfterInit = await entries(dir);
    expect(listingAfterInit).toEqual([PRIMARY_FILE_NAME]);

    const second = await loadConfiguration(storage, {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(second).toMatchObject({ status: "ready", source: "primary" });
    expect(calls()).toBe(1);
    if (second.status === "ready") {
      expect(second.configuration.activePageId).toBe("11111111-1111-4111-8111-000000000001");
      expect(second.configuration.revision).toBe(1);
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryAfterInit);
    expect(await entries(dir)).toEqual(listingAfterInit);
  });

  it("existing empty directory + permission: initializes", async () => {
    const dir = await makeDir();
    const { factory, calls } = countingFactory();

    const result = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(result).toMatchObject({ status: "ready", source: "initialization" });
    expect(calls()).toBe(1);
  });

  it("missing directory without permission: Recovery Mode, factory never called, nothing created", async () => {
    const dir = join(await makeDir(), "data");
    const { factory, calls } = countingFactory();

    const explicit = await loadConfiguration(loaderStorage(dir), {
      createDefaultConfiguration: factory,
    });
    expect(explicit).toMatchObject({
      status: "recovery",
      code: "initialization-not-allowed",
      role: "primary",
    });
    const defaulted = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: false,
      createDefaultConfiguration: factory,
    });
    expect(defaulted).toMatchObject({ status: "recovery", code: "initialization-not-allowed" });
    expect(calls()).toBe(0);
    expect(await pathExists(dir)).toBe(false);
  });

  it("permission but foreign file in the directory: refuses initialization, factory not called", async () => {
    const dir = await makeDir();
    await writeFile(join(dir, "keep.txt"), "keep", "utf8");
    const { factory, calls } = countingFactory();

    const result = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "initialization-directory-not-empty",
      role: "primary",
    });
    expect(calls()).toBe(0);
    expect(await entries(dir)).toEqual(["keep.txt"]);
    expect(await readFile(join(dir, "keep.txt"), "utf8")).toBe("keep");
  });

  it("permission but only a damaged backup exists: not a first launch, factory not called", async () => {
    const dir = await makeDir();
    const damagedBackup = Buffer.from("{oops", "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), damagedBackup);
    const { factory, calls } = countingFactory();

    const result = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "backup-damaged-no-usable-backup",
    });
    expect(calls()).toBe(0);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(damagedBackup);
    expect(await pathExists(join(dir, PRIMARY_FILE_NAME))).toBe(false);
  });

  it("permission but primary damaged and no backup: Recovery Mode, factory not called, file preserved", async () => {
    const dir = await makeDir();
    const damaged = Buffer.from('{"x":', "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
    const { factory, calls } = countingFactory();

    const result = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-damaged-no-usable-backup",
      stage: "parse-json",
    });
    expect(calls()).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
  });
});

// ---------------------------------------------------------------------------
// Remnants of interrupted writes.

const TEMP_NAME = ".miroli.json.tmp-primary-4242-550e8400-e29b-41d4-a716-446655440000";

async function plantTemp(dir: string): Promise<string> {
  const content = Buffer.from(`${JSON.stringify(config(3), null, 2)}\n`, "utf8");
  await writeFile(join(dir, TEMP_NAME), content);
  return TEMP_NAME;
}

describe("interrupted-write remnants", () => {
  it.each([
    ["B/A", 2],
    ["C/B", 3],
  ])(
    "pair %s with a leftover temp: ready, remnant reported and preserved",
    async (_label, revision) => {
      const dir = await makeDir();
      await seedTo(dir, revision);
      const tempName = await plantTemp(dir);
      const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));
      const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));
      const tempBefore = await bytes(join(dir, tempName));

      const result = await loadConfiguration(loaderStorage(dir));
      expect(result.status).toBe("ready");
      if (result.status === "ready") {
        expect(result.configuration.revision).toBe(revision);
        expect(result.warnings).toContainEqual({ code: "interrupted-write-remnants" });
      }
      expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
      expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
      expect(await bytes(join(dir, tempName))).toEqual(tempBefore);
    },
  );

  it("pair B/B (crash after backup publication) with a leftover temp: ready B", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    await writeFile(join(dir, BACKUP_FILE_NAME), await bytes(join(dir, PRIMARY_FILE_NAME)));
    await plantTemp(dir);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.configuration.revision).toBe(2);
      expect(result.warnings).toContainEqual({ code: "interrupted-write-remnants" });
    }
    expect(await pathExists(join(dir, TEMP_NAME))).toBe(true);
    expect(await pathExists(join(dir, "keep.me"))).toBe(false);
  });

  it("only a temp file, no permission: Recovery Mode, remnant preserved, factory not called", async () => {
    const dir = await makeDir();
    await plantTemp(dir);
    let calls = 0;

    const result = await loadConfiguration(loaderStorage(dir), {
      createDefaultConfiguration: () => {
        calls += 1;
        return config(1);
      },
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "initialization-not-allowed",
    });
    if (result.status === "recovery") {
      expect(result.warnings).toContainEqual({ code: "interrupted-write-remnants" });
    }
    expect(calls).toBe(0);
    expect(await pathExists(join(dir, TEMP_NAME))).toBe(true);
  });

  it("only a temp file, with permission: directory is not empty, no initialization", async () => {
    const dir = await makeDir();
    await plantTemp(dir);
    let calls = 0;

    const result = await loadConfiguration(loaderStorage(dir), {
      allowInitialization: true,
      createDefaultConfiguration: () => {
        calls += 1;
        return config(1);
      },
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "initialization-directory-not-empty",
    });
    expect(calls).toBe(0);
    expect(await entries(dir)).toEqual([TEMP_NAME]);
  });
});

// ---------------------------------------------------------------------------
// Sequential migrations on synthetic test schemas (A=10, B=11, C=12).

interface TestDocument {
  schemaVersion: number;
  revision: number;
  label: string;
  b?: boolean;
  c?: boolean;
  [key: string]: unknown;
}

function testValidator(version: number): ConfigurationSchemaValidator {
  return (input: unknown) => {
    const fail = (path: string): { success: false; issues: ConfigurationValidationIssue[] } => ({
      success: false,
      issues: [{ code: "invalid_value", path, message: "invalid test document" }],
    });
    if (typeof input !== "object" || input === null || Array.isArray(input)) return fail("$");
    const doc = input as Record<string, unknown>;
    if (doc.schemaVersion !== version) return fail("schemaVersion");
    if (
      typeof doc.revision !== "number" ||
      !Number.isSafeInteger(doc.revision) ||
      doc.revision <= 0
    ) {
      return fail("revision");
    }
    if (typeof doc.label !== "string" || doc.label === "") return fail("label");
    return { success: true, value: JSON.parse(JSON.stringify(doc)) as unknown };
  };
}

const testValidators: Record<number, ConfigurationSchemaValidator> = {
  10: testValidator(10),
  11: testValidator(11),
  12: testValidator(12),
};

const step10 = (doc: unknown): unknown => ({
  ...(doc as TestDocument),
  schemaVersion: 11,
  b: true,
});

const step11 = (doc: unknown): unknown => ({
  ...(doc as TestDocument),
  schemaVersion: 12,
  c: true,
});

function migrationOptions(
  overrides: Partial<LoadConfigurationOptions> = {},
): LoadConfigurationOptions {
  return {
    targetSchemaVersion: 12,
    validators: testValidators,
    migrations: { 10: step10, 11: step11 },
    ...overrides,
  };
}

async function writeDoc(path: string, doc: TestDocument): Promise<Uint8Array> {
  const content = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf8");
  await writeFile(path, content);
  return content;
}

describe("sequential migrations (test schemas A=10 -> B=11 -> C=12)", () => {
  it("two-step chain on the primary: one publication, revision +1, original bytes become the backup", async () => {
    const dir = await makeDir();
    const original = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });
    const { fileSystem, state } = faultFileSystem({});
    const storage = loaderStorage(dir, fileSystem);

    const result = await loadConfiguration(storage, migrationOptions());
    expect(result).toMatchObject({
      status: "ready",
      source: "primary",
      migrated: true,
      schemaVersion: 12,
    });
    if (result.status === "ready") {
      expect(result.configuration).toEqual({
        schemaVersion: 12,
        revision: 8,
        label: "A",
        b: true,
        c: true,
      });
    }
    expect(state.primaryRenames).toBe(1);
    expect(state.backupRenames).toBe(1);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(original);
    const primaryNow = await bytes(join(dir, PRIMARY_FILE_NAME));
    const parsed = JSON.parse(new TextDecoder().decode(primaryNow)) as TestDocument;
    expect(parsed.schemaVersion).toBe(12);
    expect(parsed.revision).toBe(8);

    // Second load: already current — no migration, no rename, same bytes.
    const again = await loadConfiguration(storage, migrationOptions());
    expect(again).toMatchObject({ status: "ready", source: "primary", migrated: false });
    expect(state.primaryRenames).toBe(1);
    expect(state.backupRenames).toBe(1);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryNow);
  });

  it("already-current test schema: ready without writes", async () => {
    const dir = await makeDir();
    const content = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 12,
      revision: 3,
      label: "C",
      b: true,
      c: true,
    });
    const { fileSystem, state } = faultFileSystem({});

    const result = await loadConfiguration(loaderStorage(dir, fileSystem), migrationOptions());
    expect(result).toMatchObject({ status: "ready", migrated: false, schemaVersion: 12 });
    expect(state.primaryRenameAttempts).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(content);
  });

  it("restore from an old backup migrates in memory and leaves the backup byte-identical", async () => {
    const dir = await makeDir();
    const damaged = Buffer.from('{"primary":"SECRET-PRIMARY"', "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
    const backupBytes = await writeDoc(join(dir, BACKUP_FILE_NAME), {
      schemaVersion: 10,
      revision: 3,
      label: "A",
    });

    const result = await loadConfiguration(loaderStorage(dir), migrationOptions());
    expect(result).toMatchObject({
      status: "ready",
      source: "recovery",
      migrated: true,
      schemaVersion: 12,
    });
    if (result.status === "ready") {
      expect(result.configuration).toEqual({
        schemaVersion: 12,
        revision: 4,
        label: "A",
        b: true,
        c: true,
      });
    }
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    const found = await archives(dir);
    expect(found).toHaveLength(1);
    expect(await bytes(join(dir, found[0] as string))).toEqual(damaged);
    const primaryNow = JSON.parse(
      await readFile(join(dir, PRIMARY_FILE_NAME), "utf8"),
    ) as TestDocument;
    expect(primaryNow.schemaVersion).toBe(12);
    expect(primaryNow.revision).toBe(4);
  });

  it("missing step: Recovery Mode, no fallback to a usable older backup, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });
    const backupBytes = await writeDoc(join(dir, BACKUP_FILE_NAME), {
      schemaVersion: 11,
      revision: 6,
      label: "B",
      b: true,
    });

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({ migrations: { 11: step11 } }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "missing-step",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("step throws: Recovery Mode without the exception text, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        migrations: {
          10: () => {
            throw new Error("step-secret-boom");
          },
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "step-threw",
      role: "primary",
    });
    expect(JSON.stringify(result)).not.toContain("step-secret-boom");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("step returns the wrong version: Recovery Mode, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        migrations: {
          10: (doc) => ({ ...(doc as TestDocument), schemaVersion: 99, b: true }),
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "wrong-version",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("intermediate result fails its schema: Recovery Mode, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        migrations: {
          10: () => ({ schemaVersion: 11, revision: 7 }),
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "validation-failed",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("final result fails its schema: Recovery Mode, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });

    const strictValidators: Record<number, ConfigurationSchemaValidator> = {
      ...testValidators,
      12: (input) => {
        const base = testValidators[12]?.(input);
        if (!base?.success) return base ?? { success: false };
        const doc = base.value as TestDocument;
        return doc.c === true
          ? base
          : {
              success: false as const,
              issues: [{ code: "invalid_value" as const, path: "c", message: "c is required" }],
            };
      },
    };
    const strict = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        validators: strictValidators,
        migrations: {
          10: step10,
          11: (doc) => ({ ...(doc as TestDocument), schemaVersion: 12 }),
        },
      }),
    );
    expect(strict).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "validation-failed",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("source fails its own validator: Recovery Mode before any step runs", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "",
    });
    let stepCalls = 0;

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        migrations: {
          10: (doc) => {
            stepCalls += 1;
            return step10(doc);
          },
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "validation-failed",
      role: "primary",
    });
    expect(stepCalls).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("revision overflow: Recovery Mode before any step runs, files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: Number.MAX_SAFE_INTEGER,
      label: "A",
    });
    let stepCalls = 0;

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        migrations: {
          10: (doc) => {
            stepCalls += 1;
            return step10(doc);
          },
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "revision-overflow",
      role: "primary",
    });
    expect(stepCalls).toBe(0);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });

  it("future test schema: Recovery Mode, no fallback to the older backup", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 13,
      revision: 9,
      label: "Future",
    });
    const backupBytes = await writeDoc(join(dir, BACKUP_FILE_NAME), {
      schemaVersion: 12,
      revision: 8,
      label: "C",
      b: true,
      c: true,
    });

    const result = await loadConfiguration(loaderStorage(dir), migrationOptions());
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-unsupported-version",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("migration publish blocked by a future backup: Recovery Mode, both files preserved", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });
    const futureBackup = await writeDoc(join(dir, BACKUP_FILE_NAME), {
      schemaVersion: 13,
      revision: 8,
      label: "Future",
    });

    const result = await loadConfiguration(loaderStorage(dir), migrationOptions());
    expect(result).toMatchObject({
      status: "recovery",
      code: "write-not-committed",
      role: "backup",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(futureBackup);
  });

  it("missing migration validator for the source version: Recovery Mode", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({ validators: { 11: testValidator(11), 12: testValidator(12) } }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "missing-validator",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
  });
});

// ---------------------------------------------------------------------------
// MC-002C-R1 regressions.

function v1ValidatorThrowingForRevision(
  badRevision: number,
): Record<number, ConfigurationSchemaValidator> {
  return {
    2: (input: unknown) => {
      const revision = (input as { revision?: unknown }).revision;
      if (revision === badRevision) throw new Error("validator-secret-boom");
      const parsed = parseConfiguration(input);
      return parsed.success
        ? { success: true, value: parsed.value }
        : { success: false, issues: parsed.issues };
    },
  };
}

describe("MC-002C-R1 F1: validator exceptions are not damage", () => {
  it("throwing validator for the primary: recovery, no archive, no writes; retry loads revision 2", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));
    const listingBefore = await entries(dir);
    const storage = loaderStorage(dir);

    const result = await loadConfiguration(storage, {
      validators: v1ValidatorThrowingForRevision(2),
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-validation-unverifiable",
      role: "primary",
      stage: "validate",
    });
    expect(JSON.stringify(result)).not.toContain("validator-secret-boom");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
    expect(await entries(dir)).toEqual(listingBefore);
    expect(await archives(dir)).toEqual([]);

    const retry = await loadConfiguration(storage);
    expect(retry).toMatchObject({ status: "ready", source: "primary" });
    if (retry.status === "ready") expect(retry.configuration.revision).toBe(2);
  });

  it("throwing validator only for the backup: primary stays ready with backup-unverifiable obstacle", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir), {
      validators: v1ValidatorThrowingForRevision(1),
    });
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.configuration.revision).toBe(2);
      expect(result.warnings).toContainEqual({
        code: "backup-unverifiable",
        role: "backup",
        stage: "validate",
      });
      expect(result.writeObstacles).toContainEqual({
        code: "backup-unverifiable",
        role: "backup",
        stage: "validate",
      });
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
  });

  it("throwing validator for the only usable copy: recovery, nothing archived or replaced", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const damaged = Buffer.from('{"damaged":true', "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
    const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));
    const listingBefore = await entries(dir);

    const result = await loadConfiguration(loaderStorage(dir), {
      validators: v1ValidatorThrowingForRevision(1),
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "backup-validation-unverifiable",
      role: "backup",
      stage: "validate",
    });
    expect(JSON.stringify(result)).not.toContain("validator-secret-boom");
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
    expect(await entries(dir)).toEqual(listingBefore);
  });

  it("explicit success=false for the current schema is still damage: restore proceeds", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await bytes(join(dir, BACKUP_FILE_NAME));
    const validators: Record<number, ConfigurationSchemaValidator> = {
      2: (input: unknown) => {
        if ((input as { revision?: unknown }).revision === 2) return { success: false };
        const parsed = parseConfiguration(input);
        return parsed.success
          ? { success: true, value: parsed.value }
          : { success: false, issues: parsed.issues };
      },
    };

    const result = await loadConfiguration(loaderStorage(dir), { validators });
    expect(result).toMatchObject({ status: "ready", source: "recovery", migrated: false });
    if (result.status === "ready") expect(result.configuration.revision).toBe(1);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
    const found = await archives(dir);
    expect(found).toHaveLength(1);
    expect(await bytes(join(dir, found[0] as string))).toEqual(primaryBefore);
  });
});

function docWithOverflowScore(revision: number): Uint8Array {
  const doc = config(revision);
  const widget: WidgetInstance = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    type: "clock",
    settingsVersion: 1,
    name: "Часы",
    visible: true,
    layouts: {
      portrait: { x: 0, y: 0, width: 100, height: 50, zIndex: 0, locked: false, source: "user" },
    },
    style: {
      opacity: 1,
      backgroundColor: "transparent",
      borderRadius: 0,
      borderWidth: 0,
      borderColor: "#FFFFFF",
      padding: 0,
      rotation: 0,
    },
    settings: { score: 0 },
  };
  doc.pages[0]?.widgets.push(widget);
  const text = `${JSON.stringify(doc, null, 2)}\n`.replace('"score": 0', '"score": 1e400');
  expect(text).toContain("1e400");
  return Buffer.from(text, "utf8");
}

describe("MC-002C-R1 F2: validation sees the original values (1e400)", () => {
  it("primary with 1e400 + valid backup: restore from backup, archive keeps original bytes", async () => {
    const dir = await makeDir();
    const overflow = docWithOverflowScore(2);
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), overflow);
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
    // Sanity: the storage layer itself judges this file invalid.
    expect((await new ConfigurationStorage(dir).readPrimary()).status).toBe("invalid");

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({ status: "ready", source: "recovery", migrated: false });
    if (result.status === "ready") expect(result.configuration.revision).toBe(1);
    const found = await archives(dir);
    expect(found).toHaveLength(1);
    expect(await bytes(join(dir, found[0] as string))).toEqual(overflow);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(backupBytes);
  });

  it("primary with 1e400 and no backup: recovery without writes", async () => {
    const dir = await makeDir();
    const overflow = docWithOverflowScore(2);
    await writeFile(join(dir, PRIMARY_FILE_NAME), overflow);
    const listingBefore = await entries(dir);

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result).toMatchObject({
      status: "recovery",
      code: "primary-damaged-no-usable-backup",
      role: "primary",
      stage: "validate",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(overflow);
    expect(await entries(dir)).toEqual(listingBefore);
  });

  it("backup with 1e400 + valid primary: ready primary with backup-damaged warning, files unchanged", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const overflowBackup = docWithOverflowScore(1);
    await writeFile(join(dir, BACKUP_FILE_NAME), overflowBackup);
    const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

    const result = await loadConfiguration(loaderStorage(dir));
    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.configuration.revision).toBe(2);
      expect(result.warnings).toContainEqual({
        code: "backup-damaged",
        role: "backup",
        stage: "validate",
      });
      expect(result.writeObstacles).toEqual([]);
    }
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(overflowBackup);
  });

  it("intermediate migration validator sees Infinity (not null) and rejects before publication", async () => {
    const dir = await makeDir();
    const primaryBytes = await writeDoc(join(dir, PRIMARY_FILE_NAME), {
      schemaVersion: 10,
      revision: 7,
      label: "A",
    });
    let seenScore: unknown;
    const validators: Record<number, ConfigurationSchemaValidator> = {
      ...testValidators,
      11: (input: unknown) => {
        seenScore = (input as { score?: unknown }).score;
        if (typeof seenScore !== "number" || !Number.isFinite(seenScore)) {
          return {
            success: false,
            issues: [{ code: "invalid_value", path: "score", message: "score must be finite" }],
          };
        }
        return testValidator(11)(input);
      },
    };

    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({
        validators,
        migrations: {
          10: (doc) => ({ ...(doc as TestDocument), schemaVersion: 11, b: true, score: Infinity }),
          11: step11,
        },
      }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "migration-failed",
      reason: "validation-failed",
      role: "primary",
    });
    expect(seenScore).toBe(Infinity);
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
    expect(await entries(dir)).toEqual([PRIMARY_FILE_NAME]);
  });
});

describe("MC-002C-R1 F3: non-positive schema versions are damage, not migrations", () => {
  it.each([0, -1])(
    "primary schemaVersion %i + valid backup: archived and restored",
    async (version) => {
      const dir = await makeDir();
      const badPrimary = Buffer.from(
        JSON.stringify({ schemaVersion: version, revision: 3, label: "bad" }),
        "utf8",
      );
      const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
      await writeFile(join(dir, PRIMARY_FILE_NAME), badPrimary);
      await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
      expect((await new ConfigurationStorage(dir).readPrimary()).status).toBe("invalid");

      const result = await loadConfiguration(loaderStorage(dir));
      expect(result).toMatchObject({ status: "ready", source: "recovery", migrated: false });
      if (result.status === "ready") expect(result.configuration.revision).toBe(1);
      const found = await archives(dir);
      expect(found).toHaveLength(1);
      expect(await bytes(join(dir, found[0] as string))).toEqual(badPrimary);
      expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    },
  );

  it.each([0, -1])(
    "valid primary + backup schemaVersion %i: ready with backup-damaged, no writes",
    async (version) => {
      const dir = await makeDir();
      await seedTo(dir, 2);
      const badBackup = Buffer.from(
        JSON.stringify({ schemaVersion: version, revision: 1, label: "bad" }),
        "utf8",
      );
      await writeFile(join(dir, BACKUP_FILE_NAME), badBackup);
      const primaryBefore = await bytes(join(dir, PRIMARY_FILE_NAME));

      const result = await loadConfiguration(loaderStorage(dir));
      expect(result.status).toBe("ready");
      if (result.status === "ready") {
        expect(result.configuration.revision).toBe(2);
        expect(result.warnings).toContainEqual({
          code: "backup-damaged",
          role: "backup",
          stage: "validate",
        });
        expect(result.writeObstacles).toEqual([]);
      }
      expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
      expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(badBackup);
    },
  );
});

describe("MC-002C-R1 F4: first launch reconciles both inspections", () => {
  it("one-shot readdir EIO on an empty directory: unconfirmed, factory not called; retry initializes", async () => {
    const dir = await makeDir();
    const flags: FaultFlags = { failReaddirOnce: true };
    const { fileSystem } = faultFileSystem(flags);
    const storage = loaderStorage(dir, fileSystem);
    let calls = 0;
    const factory = (): MiroliConfiguration => {
      calls += 1;
      return createDefaultConfiguration({
        timeZone: "Europe/Moscow",
        uuid: () => "11111111-1111-4111-8111-000000000001",
      });
    };

    const first = await loadConfiguration(storage, {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(first).toMatchObject({
      status: "recovery",
      code: "initialization-unconfirmed",
      role: "primary",
    });
    expect(JSON.stringify(first)).not.toContain("injected-secret-boom");
    expect(calls).toBe(0);
    expect(await entries(dir)).toEqual([]);

    const retry = await loadConfiguration(storage, {
      allowInitialization: true,
      createDefaultConfiguration: factory,
    });
    expect(retry).toMatchObject({ status: "ready", source: "initialization" });
    expect(calls).toBe(1);
    expect(await entries(dir)).toEqual([PRIMARY_FILE_NAME]);
  });

  it("first listing non-empty, second empty: contradictory observations refuse initialization", async () => {
    const dir = await makeDir();
    const flags: FaultFlags = { readdirEntriesOnce: ["stale.txt"] };
    const { fileSystem } = faultFileSystem(flags);
    let calls = 0;

    const result = await loadConfiguration(loaderStorage(dir, fileSystem), {
      allowInitialization: true,
      createDefaultConfiguration: () => {
        calls += 1;
        return config(1);
      },
    });
    expect(result).toMatchObject({
      status: "recovery",
      code: "initialization-directory-not-empty",
      role: "primary",
    });
    expect(calls).toBe(0);
    expect(await entries(dir)).toEqual([]);
  });

  it("allowInitialization with a non-v1 target and the standard factory: refused before any write", async () => {
    const dir = join(await makeDir(), "data");
    const result = await loadConfiguration(
      loaderStorage(dir),
      migrationOptions({ allowInitialization: true }),
    );
    expect(result).toMatchObject({
      status: "recovery",
      code: "initialization-failed",
      role: "primary",
    });
    expect(await pathExists(dir)).toBe(false);
  });
});

describe("MC-002C-R1 F5: bounded storage publications", () => {
  it("direct restoreFromBackup refuses a future-schema primary even with exact expected bytes", async () => {
    const dir = await makeDir();
    const future = Buffer.from(JSON.stringify({ schemaVersion: 2 }), "utf8");
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), future);
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
    const listingBefore = await entries(dir);

    const result = await loaderStorage(dir).restoreFromBackup({
      expectedPrimaryBytes: future,
      expectedBackupBytes: backupBytes,
      targetSchemaVersion: 1,
    });
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(future);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    expect(await entries(dir)).toEqual(listingBefore);
  });

  it("direct restoreFromBackup refuses a valid primary with a damaged backup", async () => {
    const dir = await makeDir();
    await seedTo(dir, 2);
    const primaryBytes = await bytes(join(dir, PRIMARY_FILE_NAME));
    const damagedBackup = Buffer.from("{", "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), damagedBackup);

    const result = await loaderStorage(dir).restoreFromBackup({
      expectedPrimaryBytes: primaryBytes,
      expectedBackupBytes: damagedBackup,
      targetSchemaVersion: 1,
    });
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBytes);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(damagedBackup);
    expect(await archives(dir)).toEqual([]);
  });

  it("direct publishMigratedPrimary refuses a future-schema primary", async () => {
    const dir = await makeDir();
    const future = Buffer.from(JSON.stringify({ schemaVersion: 2 }), "utf8");
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), future);
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
    const candidate = Buffer.from(`${JSON.stringify(config(3), null, 2)}\n`, "utf8");

    const result = await loaderStorage(dir).publishMigratedPrimary({
      candidateBytes: candidate,
      expectedPrimaryBytes: future,
      targetSchemaVersion: 1,
    });
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(future);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("direct migrated restore refuses a candidate whose revision is not backup revision + 1", async () => {
    const dir = await makeDir();
    const backupBytes = await writeDoc(join(dir, BACKUP_FILE_NAME), {
      schemaVersion: 10,
      revision: 3,
      label: "A",
    });
    const candidate = Buffer.from(
      `${JSON.stringify({ schemaVersion: 12, revision: 99, label: "A", b: true, c: true }, null, 2)}\n`,
      "utf8",
    );

    const result = await loaderStorage(dir).restoreFromBackup({
      expectedPrimaryBytes: null,
      expectedBackupBytes: backupBytes,
      targetSchemaVersion: 12,
      validators: testValidators,
      migratedCandidateBytes: candidate,
    });
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(await pathExists(join(dir, PRIMARY_FILE_NAME))).toBe(false);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
  });

  it("primary changed between loader selection and publication: configuration-changed-during-load, no archive", async () => {
    const dir = await makeDir();
    const { backupBytes } = await seedDamagedPrimary(dir);
    const replacement = Buffer.from(`${JSON.stringify(config(9), null, 2)}\n`, "utf8");
    const flags: FaultFlags = { changePrimaryAfterReadOnce: replacement };
    const { fileSystem } = faultFileSystem(flags);

    const result = await loadConfiguration(loaderStorage(dir, fileSystem));
    expect(result).toMatchObject({
      status: "recovery",
      code: "configuration-changed-during-load",
      role: "primary",
    });
    expect(await bytes(join(dir, PRIMARY_FILE_NAME))).toEqual(replacement);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);
    expect(await archives(dir)).toEqual([]);
  });

  it("backup changed between loader selection and publication: configuration-changed-during-load, primary untouched", async () => {
    const dir = await makeDir();
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
    const replacement = Buffer.from(`${JSON.stringify(config(9), null, 2)}\n`, "utf8");
    const flags: FaultFlags = { changeBackupAfterReadOnce: replacement };
    const { fileSystem } = faultFileSystem(flags);

    const result = await loadConfiguration(loaderStorage(dir, fileSystem));
    expect(result).toMatchObject({
      status: "recovery",
      code: "configuration-changed-during-load",
      role: "backup",
    });
    expect(await pathExists(join(dir, PRIMARY_FILE_NAME))).toBe(false);
    expect(await bytes(join(dir, BACKUP_FILE_NAME))).toEqual(replacement);
    expect(await archives(dir)).toEqual([]);
  });
});

describe("MC-002C-R2", () => {
  it.each(["missing", "empty"])(
    "refuses conflicting %s directory inspections and file reads",
    async (observed) => {
      const dir = await makeDir();
      const storage = loaderStorage(dir);
      if (observed === "missing") {
        storage.inspectDataDirectory = async () => ({ status: "missing" });
      } else {
        storage.readRawPrimary = async () => ({ status: "directory-missing", role: "primary" });
        storage.readRawBackup = async () => ({ status: "directory-missing", role: "backup" });
      }
      let factoryCalls = 0;
      const result = await loadConfiguration(storage, {
        allowInitialization: true,
        createDefaultConfiguration: () => {
          factoryCalls++;
          return config(1);
        },
      });
      expect(result).toMatchObject({ status: "recovery", code: "initialization-unconfirmed" });
      expect(factoryCalls).toBe(0);
      expect(await entries(dir)).toEqual([]);
    },
  );

  it("uses the v1 validator's depth bound before cloning deeply nested settings", async () => {
    const dir = await makeDir();
    const primary = join(dir, PRIMARY_FILE_NAME);
    const backup = join(dir, BACKUP_FILE_NAME);
    const corrupted = JSON.stringify(specialConfig().value).replace(
      '"SECRET-SETTING"',
      "[".repeat(5000) + "0" + "]".repeat(5000),
    );
    const valid = JSON.stringify(config(1));
    await writeFile(primary, corrupted);
    await writeFile(backup, valid);
    const storage = loaderStorage(dir);
    expect((await storage.readPrimary()).status).toBe("invalid");
    expect(await loadConfiguration(storage)).toMatchObject({ status: "ready", source: "recovery" });
    const found = await archives(dir);
    expect(found).toHaveLength(1);
    expect(await readFile(join(dir, found[0]!), "utf8")).toBe(corrupted);
    expect(await readFile(primary, "utf8")).toBe(valid);
    expect(await readFile(backup, "utf8")).toBe(valid);
  });
});
