import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MiroliConfiguration, WidgetInstance } from "@miroli/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKUP_FILE_NAME,
  ConfigurationStorage,
  createDefaultConfiguration,
  defaultConfigurationFileSystem,
  PRIMARY_FILE_NAME,
  resolveDataDir,
  syncAndClosePreservingError,
  type ConfigurationFileSystem,
  type ConfigurationReadResult,
  type ConfigurationWriteResult,
} from "../src/configuration/index.js";

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-storage-"));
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

function storageIn(dir: string, fileSystem?: ConfigurationFileSystem): ConfigurationStorage {
  return new ConfigurationStorage(dir, fileSystem ? { fileSystem } : {});
}

async function freshReads(
  dir: string,
): Promise<[ConfigurationReadResult, ConfigurationReadResult]> {
  const storage = new ConfigurationStorage(dir);
  return [await storage.readPrimary(), await storage.readBackup()];
}

async function expectPair(
  dir: string,
  primaryRevision: number | null,
  backupRevision: number | null,
): Promise<void> {
  const [primary, backup] = await freshReads(dir);
  if (primaryRevision === null) {
    expect(["missing", "directory-missing"]).toContain(primary.status);
  } else {
    expect(primary.status).toBe("ok");
    if (primary.status === "ok") expect(primary.value.revision).toBe(primaryRevision);
  }
  if (backupRevision === null) {
    expect(["missing", "directory-missing"]).toContain(backup.status);
  } else {
    expect(backup.status).toBe("ok");
    if (backup.status === "ok") expect(backup.value.revision).toBe(backupRevision);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function ioError(): Error & { code: string } {
  const error = new Error("injected fs failure") as Error & { code: string };
  error.code = "EIO";
  return error;
}

/** Wraps the real filesystem and fails the named points. Points: create/write/sync/close-{primary,backup}-temp, publish-backup, sync-dir-after-backup, rename-primary-after, sync-dir-after-primary, cleanup, temp-name-conflict, read-backup. */
function faultFileSystem(points: readonly string[]): {
  fileSystem: ConfigurationFileSystem;
  events: string[];
  conflictingTempPath: () => string | undefined;
  gate: (name: string) => Promise<void>;
  release: (name: string) => void;
  entered: (name: string) => Promise<void>;
} {
  const real = defaultConfigurationFileSystem;
  const events: string[] = [];
  let backupPublished = false;
  let primaryPublished = false;
  let conflictPath: string | undefined;
  const gates = new Map<
    string,
    {
      promise: Promise<void>;
      resolve: () => void;
      enteredPromise: Promise<void>;
      enteredResolve: () => void;
    }
  >();
  const makeGate = (name: string) => {
    let resolveFn!: () => void;
    let enteredResolve!: () => void;
    const promise = new Promise<void>((resolve) => (resolveFn = resolve));
    const enteredPromise = new Promise<void>((resolve) => (enteredResolve = resolve));
    gates.set(name, { promise, resolve: resolveFn, enteredPromise, enteredResolve });
  };
  makeGate("backup-rename");
  // One-shot faults: each named failure fires once, so a retry on the same
  // storage instance can succeed. Callers must check their path/flag
  // condition BEFORE has() so unrelated calls do not consume the fault.
  const pending = new Set(points);
  const has = (point: string): boolean => {
    if (!pending.has(point)) return false;
    pending.delete(point);
    return true;
  };

  const fileSystem: ConfigurationFileSystem = {
    ...real,
    open: async (path, flags, mode) => {
      const isPrimaryTemp = path.includes(".tmp-primary");
      const isBackupTemp = path.includes(".tmp-backup");
      if (isPrimaryTemp && has("temp-name-conflict")) {
        conflictPath = path;
        await writeFile(path, "foreign-content", "utf8");
        const error = new Error("injected name conflict") as Error & { code: string };
        error.code = "EEXIST";
        throw error;
      }
      if (isPrimaryTemp && has("create-primary-temp")) throw ioError();
      if (isBackupTemp && has("create-backup-temp")) throw ioError();
      const handle = await real.open(path, flags, mode);
      return {
        writeFile: async (data) => {
          if (isPrimaryTemp && has("write-primary-temp")) throw ioError();
          if (isBackupTemp && has("write-backup-temp")) throw ioError();
          await handle.writeFile(data);
        },
        sync: async () => {
          if (isPrimaryTemp && has("sync-primary-temp")) throw ioError();
          if (isBackupTemp && has("sync-backup-temp")) throw ioError();
          await handle.sync();
        },
        close: async () => {
          const shouldFail =
            (isPrimaryTemp && has("close-primary-temp")) ||
            (isBackupTemp && has("close-backup-temp"));
          await handle.close();
          if (shouldFail) throw ioError();
        },
      };
    },
    readFile: async (path) => {
      if (path.endsWith(BACKUP_FILE_NAME) && has("read-backup")) throw ioError();
      return real.readFile(path);
    },
    rename: async (from, to) => {
      if (from.includes(".tmp-backup") && has("publish-backup")) throw ioError();
      if (from.includes(".tmp-backup") && has("gate-backup-rename")) {
        const gate = gates.get("backup-rename");
        gate?.enteredResolve();
        await gate?.promise;
      }
      await real.rename(from, to);
      if (to.endsWith(BACKUP_FILE_NAME)) {
        backupPublished = true;
        events.push("rename-backup");
      }
      if (to.endsWith(PRIMARY_FILE_NAME)) {
        primaryPublished = true;
        events.push("rename-primary");
      }
      if (to.endsWith(PRIMARY_FILE_NAME) && has("rename-primary-after")) throw ioError();
    },
    syncDirectory: async (path) => {
      events.push("sync-directory");
      if (backupPublished && !primaryPublished && has("sync-dir-after-backup")) throw ioError();
      if (primaryPublished && has("sync-dir-after-primary")) throw ioError();
      await real.syncDirectory(path);
    },
    rm: async (path) => {
      if (path.includes(".tmp-") && has("cleanup")) throw ioError();
      await real.rm(path);
    },
  };

  return {
    fileSystem,
    events,
    conflictingTempPath: () => conflictPath,
    gate: async (name) => {
      await gates.get(name)?.promise;
    },
    release: (name) => gates.get(name)?.resolve(),
    entered: async (name) => {
      await gates.get(name)?.enteredPromise;
    },
  };
}

async function seedThroughB(dir: string): Promise<void> {
  const storage = storageIn(dir);
  expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });
  expect(await storage.replace(config(2))).toMatchObject({ status: "saved" });
}

describe("resolveDataDir", () => {
  const repoRoot = resolveTestRoot();

  function resolveTestRoot(): string {
    const testDir = dirname(fileURLToPath(import.meta.url));
    return join(testDir, "..", "..", "..");
  }

  it("defaults to <repo>/data regardless of cwd", async () => {
    const elsewhere = await makeDir();
    const originalCwd = process.cwd();
    try {
      process.chdir(elsewhere);
      expect(resolveDataDir({})).toBe(join(repoRoot, "data"));
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("rejects empty/whitespace MIROLI_DATA_DIR and resolves relative paths against the repo root", () => {
    expect(() => resolveDataDir({ MIROLI_DATA_DIR: "" })).toThrow(/MIROLI_DATA_DIR/);
    expect(() => resolveDataDir({ MIROLI_DATA_DIR: "   " })).toThrow(/MIROLI_DATA_DIR/);
    expect(resolveDataDir({ MIROLI_DATA_DIR: "custom-data" })).toBe(join(repoRoot, "custom-data"));
    const absolute = join(repoRoot, "somewhere", "else");
    expect(resolveDataDir({ MIROLI_DATA_DIR: absolute })).toBe(absolute);
  });
});

describe("reads", () => {
  it("distinguishes missing directory, missing file and creates nothing", async () => {
    const root = await makeDir();
    const missingDir = join(root, "nope");
    const storage = storageIn(missingDir);
    expect(await storage.readPrimary()).toEqual({ status: "directory-missing", role: "primary" });
    expect(await storage.readBackup()).toEqual({ status: "directory-missing", role: "backup" });
    expect(await pathExists(missingDir)).toBe(false);

    const storage2 = storageIn(root);
    expect(await storage2.readPrimary()).toEqual({ status: "missing", role: "primary" });
    expect(await readdir(root)).toEqual([]);
  });

  it("classifies invalid UTF-8, invalid JSON, invalid v1 and future schema distinctly", async () => {
    const dir = await makeDir();
    const storage = storageIn(dir);
    const primaryPath = join(dir, PRIMARY_FILE_NAME);

    await writeFile(primaryPath, Buffer.from([0xff, 0xfe, 0x41]));
    expect(await storage.readPrimary()).toEqual({ status: "invalid-utf8", role: "primary" });

    await writeFile(primaryPath, '{"device":{"name":"SECRET-TRUNCATED', "utf8");
    const invalidJson = await storage.readPrimary();
    expect(invalidJson).toEqual({ status: "invalid-json", role: "primary" });
    expect(JSON.stringify(invalidJson)).not.toContain("SECRET-TRUNCATED");

    const invalidV1 = config(1);
    invalidV1.revision = 0;
    await writeFile(primaryPath, JSON.stringify(invalidV1), "utf8");
    const invalid = await storage.readPrimary();
    expect(invalid.status).toBe("invalid");
    if (invalid.status === "invalid") expect(invalid.issues[0]?.path).toBe("revision");

    await writeFile(primaryPath, JSON.stringify({ schemaVersion: 99, any: "future" }), "utf8");
    const future = await storage.readPrimary();
    expect(future.status).toBe("unsupported-version");
    if (future.status === "unsupported-version") {
      expect(future.issues[0]?.code).toBe("unsupported_schema_version");
    }
  });

  it("reports a directory in place of the file and a file in place of the directory", async () => {
    const dir = await makeDir();
    await mkdir(join(dir, PRIMARY_FILE_NAME));
    const result = await storageIn(dir).readPrimary();
    expect(result).toMatchObject({ status: "error", role: "primary", stage: "stat" });

    const fileAsDir = join(dir, "afile");
    await writeFile(fileAsDir, "x", "utf8");
    expect(await storageIn(fileAsDir).readPrimary()).toMatchObject({
      status: "error",
      stage: "stat",
      code: "ENOTDIR",
    });
  });

  it("surfaces read access errors through the adapter without creating files", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["read-backup"]);
    const result = await storageIn(dir, fileSystem).readBackup();
    expect(result).toMatchObject({ status: "error", role: "backup", stage: "read", code: "EIO" });
  });
});

describe("createInitial", () => {
  it("writes A without a backup, then refuses to re-initialize over it", async () => {
    const dir = join(await makeDir(), "data");
    const storage = storageIn(dir);
    const a = config(1);
    expect(await storage.createInitial(a)).toMatchObject({ status: "saved" });
    await expectPair(dir, 1, null);
    expect(await pathExists(join(dir, BACKUP_FILE_NAME))).toBe(false);

    const beforePrimary = await readFile(join(dir, PRIMARY_FILE_NAME));
    expect(await storage.createInitial(config(2))).toMatchObject({
      status: "not-committed",
      stage: "stat",
    });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(beforePrimary);
    await expectPair(dir, 1, null);
  });

  it("refuses creation when only a backup exists or the primary is damaged/future", async () => {
    const dir = await makeDir();
    const backupBytes = Buffer.from(`${JSON.stringify(config(1), null, 2)}\n`, "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), backupBytes);
    expect(await storageIn(dir).createInitial(config(1))).toMatchObject({
      status: "not-committed",
    });
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(backupBytes);

    const dir2 = await makeDir();
    const damaged = Buffer.from("{oops", "utf8");
    await writeFile(join(dir2, PRIMARY_FILE_NAME), damaged);
    expect(await storageIn(dir2).createInitial(config(1))).toMatchObject({
      status: "not-committed",
    });
    expect(await readFile(join(dir2, PRIMARY_FILE_NAME))).toEqual(damaged);

    const dir3 = await makeDir();
    const future = Buffer.from(JSON.stringify({ schemaVersion: 99 }), "utf8");
    await writeFile(join(dir3, PRIMARY_FILE_NAME), future);
    expect(await storageIn(dir3).createInitial(config(1))).toMatchObject({
      status: "not-committed",
    });
    expect(await readFile(join(dir3, PRIMARY_FILE_NAME))).toEqual(future);
  });

  it("published first file has 0600 on POSIX", async () => {
    const dir = await makeDir();
    const storage = storageIn(dir);
    expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });
    if (process.platform !== "win32") {
      const info = await stat(join(dir, PRIMARY_FILE_NAME));
      expect(info.mode & 0o777).toBe(0o600);
    }
  });
});

describe("replace sequences", () => {
  it("A -> B -> C keeps exact previous primary bytes as the backup", async () => {
    const dir = await makeDir();
    const storage = storageIn(dir);
    expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });

    // Rewrite primary with custom formatting: backup must copy these bytes.
    const a = config(1, "Custom A");
    const aBytes = Buffer.from(`${JSON.stringify(a, null, 4)}\n\n`, "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), aBytes);

    expect(await storage.replace(config(2))).toMatchObject({ status: "saved" });
    await expectPair(dir, 2, 1);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(aBytes);

    const bBytes = await readFile(join(dir, PRIMARY_FILE_NAME));
    expect(await storage.replace(config(3))).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(bBytes);
  });

  it("preserves Cyrillic, __proto__ settings keys, unknown widget type and revision", async () => {
    const dir = await makeDir();
    const storage = storageIn(dir);
    expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });

    const candidate = config(7, "Зеркало");
    const widget: WidgetInstance = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      type: "future-widget",
      settingsVersion: 42,
      name: "Виджет",
      visible: false,
      layouts: {
        landscape: {
          x: 1.5,
          y: 2,
          width: 300,
          height: 100,
          zIndex: 1,
          locked: true,
          source: "user",
        },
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
        '{"__proto__":{"x":1},"текст":"значение","nested":[1,null,true]}',
      ) as WidgetInstance["settings"],
    };
    candidate.pages[0]!.widgets = [widget];

    expect(await storage.replace(candidate)).toMatchObject({ status: "saved" });
    const [primary] = await freshReads(dir);
    expect(primary.status).toBe("ok");
    if (primary.status === "ok") {
      expect(primary.value.revision).toBe(7);
      expect(primary.value.device.name).toBe("Зеркало");
      const readWidget = primary.value.pages[0]?.widgets[0];
      expect(readWidget?.type).toBe("future-widget");
      expect(readWidget?.settingsVersion).toBe(42);
      expect(Object.hasOwn(readWidget?.settings ?? {}, "__proto__")).toBe(true);
      expect(readWidget?.settings["текст"]).toBe("значение");
    }
  });

  it("invalid candidate leaves both files byte-identical", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const primaryBefore = await readFile(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await readFile(join(dir, BACKUP_FILE_NAME));
    const invalid = config(3) as unknown as Record<string, unknown>;
    invalid.revision = 0;
    const result = await storageIn(dir).replace(invalid);
    expect(result).toMatchObject({ status: "not-committed", stage: "validate" });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
  });

  it("snapshots the candidate synchronously: later mutation does not leak into storage", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const candidate = config(3, "Original");
    const call = storageIn(dir).replace(candidate);
    candidate.device.name = "MUTATED";
    candidate.revision = 99;
    expect(await call).toMatchObject({ status: "saved" });
    const [primary] = await freshReads(dir);
    expect(primary.status).toBe("ok");
    if (primary.status === "ok") {
      expect(primary.value.device.name).toBe("Original");
      expect(primary.value.revision).toBe(3);
    }
  });

  it("refuses replacement when primary is damaged or future, preserving both files", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const storage = storageIn(dir);
    const backupBefore = await readFile(join(dir, BACKUP_FILE_NAME));

    const damaged = Buffer.from('{"broken":', "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), damaged);
    expect(await storage.replace(config(3))).toMatchObject({
      status: "not-committed",
      stage: "parse-json",
      role: "primary",
    });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(damaged);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);

    const future = Buffer.from(JSON.stringify({ schemaVersion: 99 }), "utf8");
    await writeFile(join(dir, PRIMARY_FILE_NAME), future);
    const result = await storage.replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    if (result.status === "not-committed") {
      expect(result.issues?.[0]?.code).toBe("unsupported_schema_version");
    }
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(future);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);
  });

  it("refuses to overwrite a future-schema backup, allows replacing a damaged backup", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const storage = storageIn(dir);
    const primaryBefore = await readFile(join(dir, PRIMARY_FILE_NAME));

    const futureBackup = Buffer.from(JSON.stringify({ schemaVersion: 99 }), "utf8");
    await writeFile(join(dir, BACKUP_FILE_NAME), futureBackup);
    expect(await storage.replace(config(3))).toMatchObject({
      status: "not-committed",
      role: "backup",
    });
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(futureBackup);

    await writeFile(join(dir, BACKUP_FILE_NAME), Buffer.from([0xff, 0x00]));
    expect(await storage.replace(config(3))).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(primaryBefore);
  });

  it("refuses when the backup is a symlink or cannot be verified, target untouched", async (ctx) => {
    const dir = await makeDir();
    await seedThroughB(dir);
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
    const primaryBefore = await readFile(join(dir, PRIMARY_FILE_NAME));
    const result = await storageIn(dir).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", role: "backup" });
    expect(await readFile(target, "utf8")).toBe("target-bytes");
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);

    const readResult = await storageIn(dir).readBackup();
    expect(readResult).toMatchObject({ status: "error", role: "backup", stage: "stat" });
  });

  it("refuses when the backup cannot be read for verification (adapter)", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["read-backup"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", role: "backup", stage: "read" });
    await expectPair(dir, 2, 1);
  });
});

describe("replace failure injection (main=B, backup=A before each attempt)", () => {
  it.each([
    ["create-primary-temp", "create-temp"],
    ["write-primary-temp", "write-temp"],
    ["sync-primary-temp", "sync-temp"],
    ["close-primary-temp", "close-temp"],
  ])("temp primary failure %s: B/A intact, not-committed", async (point, stage) => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem([point]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", stage, role: "primary" });
    await expectPair(dir, 2, 1);
    const entries = await readdir(dir);
    expect(entries.filter((e) => e.includes(".tmp-"))).toEqual([]);
  });

  it.each([
    ["write-backup-temp", "write-temp"],
    ["sync-backup-temp", "sync-temp"],
  ])("temp backup failure %s: B/A intact, not-committed", async (point, stage) => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem([point]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", stage, role: "backup" });
    await expectPair(dir, 2, 1);
  });

  it("backup publish failure: B/A intact, not-committed", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["publish-backup"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({
      status: "not-committed",
      stage: "publish-backup",
      role: "backup",
    });
    await expectPair(dir, 2, 1);
  });

  it("failure after backup publication (dir sync): B/B, primary not replaced", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["sync-dir-after-backup"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({
      status: "not-committed",
      stage: "sync-directory",
      role: "backup",
    });
    await expectPair(dir, 2, 2);
  });

  it("lost confirmation after primary rename: C/B, commit-uncertain, no rollback", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["rename-primary-after"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "commit-uncertain", stage: "publish-primary" });
    await expectPair(dir, 3, 2);
  });

  it("directory sync failure after primary publication: C/B, commit-uncertain", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["sync-dir-after-primary"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "commit-uncertain", stage: "sync-directory" });
    await expectPair(dir, 3, 2);
  });

  it("syncs the directory after each publication, in order", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem, events } = faultFileSystem([]);
    expect(await storageIn(dir, fileSystem).replace(config(3))).toMatchObject({ status: "saved" });
    expect(events).toEqual(["rename-backup", "sync-directory", "rename-primary", "sync-directory"]);
    await expectPair(dir, 3, 2);
  });

  it("cleanup failure does not mask the primary cause", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["sync-primary-temp", "cleanup"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", stage: "sync-temp", code: "EIO" });
    await expectPair(dir, 2, 1);
    if (result.status === "not-committed") {
      expect(JSON.stringify(result)).not.toContain("Device3");
    }
  });

  it("temp name conflict: foreign file untouched, own temps cleaned", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    await writeFile(join(dir, "keep.me"), "keep", "utf8");
    const { fileSystem, conflictingTempPath } = faultFileSystem(["temp-name-conflict"]);
    const result = await storageIn(dir, fileSystem).replace(config(3));
    expect(result).toMatchObject({ status: "not-committed", stage: "create-temp", code: "EEXIST" });
    const foreign = conflictingTempPath();
    expect(foreign).toBeDefined();
    if (foreign) expect(await readFile(foreign, "utf8")).toBe("foreign-content");
    await expectPair(dir, 2, 1);
    const entries = (await readdir(dir)).sort();
    expect(entries).toEqual(
      [
        BACKUP_FILE_NAME,
        PRIMARY_FILE_NAME,
        "keep.me",
        ...(foreign ? [basename(foreign)] : []),
      ].sort(),
    );
  });

  it("a failing attempt leaves no own temp files and the lock is released for the next write", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    await writeFile(join(dir, "keep.me"), "keep", "utf8");
    const { fileSystem } = faultFileSystem(["sync-primary-temp"]);
    const storage = storageIn(dir, fileSystem);
    expect(await storage.replace(config(3))).toMatchObject({
      status: "not-committed",
    });
    const entries = await readdir(dir);
    expect(entries.filter((e) => e.includes(".tmp-"))).toEqual([]);
    expect(await readFile(join(dir, "keep.me"), "utf8")).toBe("keep");

    // Same instance: the one-shot fault is consumed, the lock was released.
    expect(await storage.replace(config(3))).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);
  });
});

describe("write lock", () => {
  it("rejects a parallel write as busy, releases after completion", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem, entered, release } = faultFileSystem(["gate-backup-rename"]);
    const storage = storageIn(dir, fileSystem);

    const first = storage.replace(config(3));
    await entered("backup-rename");
    const second: ConfigurationWriteResult = await storage.replace(config(3));
    expect(second).toEqual({ status: "busy" });
    const third: ConfigurationWriteResult = await storage.createInitial(config(3));
    expect(third).toEqual({ status: "busy" });

    release("backup-rename");
    expect(await first).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);

    // Same gated instance: lock released after the successful write.
    expect(await storage.replace(config(4))).toMatchObject({ status: "saved" });
    await expectPair(dir, 4, 3);
  });
});

// MC-002B-R1 regression tests.

function throwingCandidate(): unknown {
  const candidate: Record<string, unknown> = {
    ...(config(2) as unknown as Record<string, unknown>),
  };
  Object.defineProperty(candidate, "revision", {
    enumerable: true,
    get(): unknown {
      throw new Error("getter-secret-boom");
    },
  });
  return candidate;
}

describe("MC-002B-R1 F1: write lock released when validation throws", () => {
  it("createInitial: throwing getter -> not-committed validate, no files, lock released", async () => {
    const dir = join(await makeDir(), "data");
    const storage = storageIn(dir);
    const result: ConfigurationWriteResult = await storage.createInitial(throwingCandidate());
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(JSON.stringify(result)).not.toContain("getter-secret-boom");
    expect(await pathExists(dir)).toBe(false);

    expect(await storage.createInitial(config(1))).toMatchObject({ status: "saved" });
    await expectPair(dir, 1, null);
  });

  it("replace: throwing getter -> not-committed validate, files unchanged, lock released", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const primaryBefore = await readFile(join(dir, PRIMARY_FILE_NAME));
    const backupBefore = await readFile(join(dir, BACKUP_FILE_NAME));
    const storage = storageIn(dir);

    const result = await storage.replace(throwingCandidate());
    expect(result).toMatchObject({ status: "not-committed", stage: "validate", role: "primary" });
    expect(JSON.stringify(result)).not.toContain("getter-secret-boom");
    expect(await readFile(join(dir, PRIMARY_FILE_NAME))).toEqual(primaryBefore);
    expect(await readFile(join(dir, BACKUP_FILE_NAME))).toEqual(backupBefore);

    expect(await storage.replace(config(3))).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);
  });

  it("ordinary validation failure also releases the lock on the same instance", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const storage = storageIn(dir);
    const invalid = config(3) as unknown as Record<string, unknown>;
    invalid.revision = 0;
    expect(await storage.replace(invalid)).toMatchObject({
      status: "not-committed",
      stage: "validate",
    });
    await expectPair(dir, 2, 1);
    expect(await storage.replace(config(3))).toMatchObject({ status: "saved" });
    await expectPair(dir, 3, 2);
  });

  it("commit-uncertain releases the lock after re-reading the actual on-disk state", async () => {
    const dir = await makeDir();
    await seedThroughB(dir);
    const { fileSystem } = faultFileSystem(["sync-dir-after-primary"]);
    const storage = storageIn(dir, fileSystem);

    expect(await storage.replace(config(3))).toMatchObject({ status: "commit-uncertain" });
    // Reconciliation before any further write: primary really is C, backup B.
    await expectPair(dir, 3, 2);

    // Same instance, one-shot fault consumed.
    expect(await storage.replace(config(4))).toMatchObject({ status: "saved" });
    await expectPair(dir, 4, 3);
  });
});

describe("MC-002B-R1 F2: syncAndClosePreservingError", () => {
  function codedError(code: string): Error & { code: string } {
    const error = new Error(code) as Error & { code: string };
    error.code = code;
    return error;
  }

  it("sync EIO + close EBADF keeps the primary EIO and still closes", async () => {
    let closed = false;
    await expect(
      syncAndClosePreservingError({
        sync: async () => {
          throw codedError("EIO");
        },
        close: async () => {
          closed = true;
          throw codedError("EBADF");
        },
      }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(closed).toBe(true);
  });

  it("sync ok + close EBADF reports EBADF", async () => {
    await expect(
      syncAndClosePreservingError({
        sync: async () => {},
        close: async () => {
          throw codedError("EBADF");
        },
      }),
    ).rejects.toMatchObject({ code: "EBADF" });
  });

  it("sync ok + close ok resolves and calls both", async () => {
    const calls: string[] = [];
    await syncAndClosePreservingError({
      sync: async () => {
        calls.push("sync");
      },
      close: async () => {
        calls.push("close");
      },
    });
    expect(calls).toEqual(["sync", "close"]);
  });
});
