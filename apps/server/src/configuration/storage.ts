import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MiroliConfiguration } from "@miroli/shared";
import type { ConfigurationValidationIssue } from "./errors.js";
import { parseConfiguration } from "./parse.js";

export const PRIMARY_FILE_NAME = "miroli.json";
export const BACKUP_FILE_NAME = "miroli.json.bak";

export type ConfigurationFileRole = "primary" | "backup";

export type ConfigurationStorageStage =
  | "stat"
  | "read"
  | "decode"
  | "parse-json"
  | "validate"
  | "create-directory"
  | "create-temp"
  | "write-temp"
  | "sync-temp"
  | "close-temp"
  | "publish-backup"
  | "publish-primary"
  | "sync-directory";

export type ConfigurationReadResult =
  | { status: "ok"; value: MiroliConfiguration }
  | { status: "missing"; role: ConfigurationFileRole }
  | { status: "directory-missing"; role: ConfigurationFileRole }
  | { status: "invalid-utf8"; role: ConfigurationFileRole }
  | { status: "invalid-json"; role: ConfigurationFileRole }
  | { status: "invalid"; role: ConfigurationFileRole; issues: ConfigurationValidationIssue[] }
  | {
      status: "unsupported-version";
      role: ConfigurationFileRole;
      issues: ConfigurationValidationIssue[];
    }
  | {
      status: "error";
      role: ConfigurationFileRole;
      stage: "stat" | "read";
      message: string;
      code?: string | undefined;
    };

export type ConfigurationWriteResult =
  | { status: "saved"; value: MiroliConfiguration }
  | { status: "busy" }
  | {
      status: "not-committed";
      stage: ConfigurationStorageStage;
      role: ConfigurationFileRole;
      message: string;
      code?: string | undefined;
      issues?: ConfigurationValidationIssue[] | undefined;
    }
  | {
      status: "commit-uncertain";
      stage: ConfigurationStorageStage;
      role: ConfigurationFileRole;
      message: string;
      code?: string | undefined;
    };

export interface StorageFileHandle {
  writeFile(data: Uint8Array): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface StorageEntryInfo {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Narrow filesystem surface used by the storage. The default implementation
 * delegates to node:fs/promises; tests wrap it to inject failures at exact
 * operations while still using the real filesystem otherwise.
 */
export interface ConfigurationFileSystem {
  mkdir(path: string): Promise<void>;
  stat(path: string): Promise<StorageEntryInfo>;
  lstat(path: string): Promise<StorageEntryInfo>;
  readFile(path: string): Promise<Uint8Array>;
  open(path: string, flags: string, mode?: number): Promise<StorageFileHandle>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

function toEntryInfo(stats: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): StorageEntryInfo {
  return {
    isFile: () => stats.isFile(),
    isDirectory: () => stats.isDirectory(),
    isSymbolicLink: () => stats.isSymbolicLink(),
  };
}

/**
 * Syncs a handle and closes it, preserving the primary error: if sync()
 * fails, close() is best-effort and the sync error wins; if sync()
 * succeeds, a close() error is reported.
 */
export async function syncAndClosePreservingError(handle: {
  sync(): Promise<void>;
  close(): Promise<void>;
}): Promise<void> {
  let syncError: unknown;
  let syncFailed = false;
  try {
    await handle.sync();
  } catch (error) {
    syncFailed = true;
    syncError = error;
  }
  try {
    await handle.close();
  } catch (closeError) {
    if (!syncFailed) throw closeError;
  }
  if (syncFailed) throw syncError;
}

export const defaultConfigurationFileSystem: ConfigurationFileSystem = {
  async mkdir(path: string): Promise<void> {
    await nodeFs.mkdir(path, { recursive: true });
  },
  async stat(path: string): Promise<StorageEntryInfo> {
    return toEntryInfo(await nodeFs.stat(path));
  },
  async lstat(path: string): Promise<StorageEntryInfo> {
    return toEntryInfo(await nodeFs.lstat(path));
  },
  async readFile(path: string): Promise<Uint8Array> {
    return nodeFs.readFile(path);
  },
  async open(path: string, flags: string, mode?: number): Promise<StorageFileHandle> {
    return nodeFs.open(path, flags, mode);
  },
  async rename(from: string, to: string): Promise<void> {
    await nodeFs.rename(from, to);
  },
  async rm(path: string): Promise<void> {
    await nodeFs.rm(path, { force: true });
  },
  async syncDirectory(path: string): Promise<void> {
    // Directory fsync is unsupported on Windows; file sync + atomic rename
    // still apply there. On POSIX, fsync the directory so rename entries
    // are durable.
    if (process.platform === "win32") return;
    const handle = await nodeFs.open(path, "r");
    await syncAndClosePreservingError(handle);
  },
};

/**
 * Resolves the data directory. `MIROLI_DATA_DIR` overrides explicitly; a
 * relative value is resolved against the monorepo root (not the process
 * cwd), so `data` means `<repo>/data` from anywhere. The default is
 * `<repo>/data`, identical from the root, the server workspace, sources
 * or built output (this file sits four levels below the root in both
 * `src/configuration/` and `dist/configuration/`).
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const anchor = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
  const raw = env.MIROLI_DATA_DIR;
  if (raw === undefined) return join(anchor, "data");
  if (raw.trim() === "") {
    throw new Error("MIROLI_DATA_DIR must not be empty");
  }
  return resolve(anchor, raw);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

class WriteFailure extends Error {
  readonly outcome: "not-committed" | "commit-uncertain";
  readonly stage: ConfigurationStorageStage;
  readonly role: ConfigurationFileRole;
  readonly code: string | undefined;
  readonly issues: ConfigurationValidationIssue[] | undefined;

  constructor(
    outcome: "not-committed" | "commit-uncertain",
    stage: ConfigurationStorageStage,
    role: ConfigurationFileRole,
    message: string,
    code?: string,
    issues?: ConfigurationValidationIssue[],
  ) {
    super(message);
    this.outcome = outcome;
    this.stage = stage;
    this.role = role;
    this.code = code;
    this.issues = issues;
  }
}

function notCommitted(
  stage: ConfigurationStorageStage,
  role: ConfigurationFileRole,
  message: string,
  code?: string,
  issues?: ConfigurationValidationIssue[],
): WriteFailure {
  return new WriteFailure("not-committed", stage, role, message, code, issues);
}

interface RawRead {
  result: ConfigurationReadResult;
  bytes?: Uint8Array;
}

/**
 * File storage for one configuration document plus its previous validated
 * copy. Single-writer: parallel write calls on one instance are rejected
 * as `busy`. The constructor and reads create nothing on disk; the data
 * directory is created by the explicit first write (`createInitial`).
 *
 * The file pair is not a single transaction: after a successful replace,
 * the backup holds the exact previous primary bytes and the primary holds
 * the new snapshot. Durability guarantees differ per platform (see
 * README); no protection against storage media failure is promised.
 */
export class ConfigurationStorage {
  readonly #directory: string;
  readonly #fs: ConfigurationFileSystem;
  #writeBusy = false;
  readonly #ownTemps = new Set<string>();

  constructor(dataDirectory: string, options: { fileSystem?: ConfigurationFileSystem } = {}) {
    if (dataDirectory.trim() === "") {
      throw new Error("data directory must not be empty");
    }
    this.#directory = resolve(dataDirectory);
    this.#fs = options.fileSystem ?? defaultConfigurationFileSystem;
  }

  get directory(): string {
    return this.#directory;
  }

  #pathFor(role: ConfigurationFileRole): string {
    return join(this.#directory, role === "primary" ? PRIMARY_FILE_NAME : BACKUP_FILE_NAME);
  }

  readPrimary(): Promise<ConfigurationReadResult> {
    return this.#read("primary").then((raw) => raw.result);
  }

  readBackup(): Promise<ConfigurationReadResult> {
    return this.#read("backup").then((raw) => raw.result);
  }

  createInitial(candidate: unknown): Promise<ConfigurationWriteResult> {
    return this.#runWrite(candidate, (snapshot) => this.#createInitial(snapshot));
  }

  replace(candidate: unknown): Promise<ConfigurationWriteResult> {
    return this.#runWrite(candidate, (snapshot) => this.#replace(snapshot));
  }

  /**
   * Single write gate for both operations: busy check first, then the lock,
   * then synchronous validation snapshot (before the first async pause, so
   * later mutation of the caller's object cannot affect written bytes) and
   * the async operation — all inside one try/finally that always releases
   * the lock. A validator that throws (e.g. a throwing getter on the input)
   * becomes a not-committed `validate` result without leaking the thrown
   * value's text.
   */
  async #runWrite(
    candidate: unknown,
    operation: (snapshot: MiroliConfiguration) => Promise<ConfigurationWriteResult>,
  ): Promise<ConfigurationWriteResult> {
    if (this.#writeBusy) return { status: "busy" };
    this.#writeBusy = true;
    try {
      let snapshot: ReturnType<typeof parseConfiguration>;
      try {
        snapshot = parseConfiguration(candidate);
      } catch {
        return {
          status: "not-committed",
          stage: "validate",
          role: "primary",
          message: "Candidate configuration could not be validated",
        };
      }
      if (!snapshot.success) {
        return {
          status: "not-committed",
          stage: "validate",
          role: "primary",
          message: "Candidate configuration is invalid",
          issues: snapshot.issues,
        };
      }
      return await operation(snapshot.value);
    } finally {
      this.#writeBusy = false;
    }
  }

  async #read(role: ConfigurationFileRole): Promise<RawRead> {
    const fs = this.#fs;
    let dirInfo: StorageEntryInfo;
    try {
      dirInfo = await fs.stat(this.#directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { result: { status: "directory-missing", role } };
      }
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          message: errorMessage(error, "Failed to inspect data directory"),
          ...(errorCode(error) ? { code: errorCode(error) } : {}),
        },
      };
    }
    if (!dirInfo.isDirectory()) {
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          code: "ENOTDIR",
          message: "Data path exists but is not a directory",
        },
      };
    }

    const path = this.#pathFor(role);
    let info: StorageEntryInfo;
    try {
      info = await fs.lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { result: { status: "missing", role } };
      }
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          message: errorMessage(error, "Failed to inspect configuration file"),
          ...(errorCode(error) ? { code: errorCode(error) } : {}),
        },
      };
    }
    if (info.isSymbolicLink()) {
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          code: "ELOOP",
          message: "Refusing to follow a symbolic link in place of the configuration file",
        },
      };
    }
    if (info.isDirectory()) {
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          code: "EISDIR",
          message: "Configuration path is a directory, not a file",
        },
      };
    }
    if (!info.isFile()) {
      return {
        result: {
          status: "error",
          role,
          stage: "stat",
          message: "Configuration path is not a regular file",
        },
      };
    }

    let bytes: Uint8Array;
    try {
      bytes = await fs.readFile(path);
    } catch (error) {
      return {
        result: {
          status: "error",
          role,
          stage: "read",
          message: errorMessage(error, "Failed to read configuration file"),
          ...(errorCode(error) ? { code: errorCode(error) } : {}),
        },
      };
    }

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { result: { status: "invalid-utf8", role }, bytes };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { result: { status: "invalid-json", role }, bytes };
    }

    const validated = parseConfiguration(parsed);
    if (!validated.success) {
      const unsupported = validated.issues.some(
        (issue) => issue.code === "unsupported_schema_version",
      );
      return {
        result: unsupported
          ? { status: "unsupported-version", role, issues: validated.issues }
          : { status: "invalid", role, issues: validated.issues },
        bytes,
      };
    }
    return { result: { status: "ok", value: validated.value }, bytes };
  }

  async #ensureDirectory(): Promise<void> {
    let info: StorageEntryInfo;
    try {
      info = await this.#fs.lstat(this.#directory);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw notCommitted(
          "stat",
          "primary",
          errorMessage(error, "Failed to inspect data directory"),
          errorCode(error),
        );
      }
      try {
        await this.#fs.mkdir(this.#directory);
      } catch (mkdirError) {
        throw notCommitted(
          "create-directory",
          "primary",
          errorMessage(mkdirError, "Failed to create data directory"),
          errorCode(mkdirError),
        );
      }
      return;
    }
    if (info.isSymbolicLink()) {
      let followed: StorageEntryInfo;
      try {
        followed = await this.#fs.stat(this.#directory);
      } catch (error) {
        throw notCommitted(
          "stat",
          "primary",
          errorMessage(error, "Failed to inspect data directory"),
          errorCode(error),
        );
      }
      if (!followed.isDirectory()) {
        throw notCommitted("stat", "primary", "Data path exists but is not a directory", "ENOTDIR");
      }
      return;
    }
    if (!info.isDirectory()) {
      throw notCommitted("stat", "primary", "Data path exists but is not a directory", "ENOTDIR");
    }
  }

  async #writeTemp(role: ConfigurationFileRole, bytes: Uint8Array): Promise<string> {
    const fileName = role === "primary" ? PRIMARY_FILE_NAME : BACKUP_FILE_NAME;
    const tempPath = join(
      this.#directory,
      `.${fileName}.tmp-${role}-${process.pid}-${randomUUID()}`,
    );
    let handle: StorageFileHandle;
    try {
      // "wx": exclusive create — a name conflict never touches a foreign file.
      // Mode 0600 applies on POSIX; Windows ignores the mode argument.
      handle = await this.#fs.open(tempPath, "wx", 0o600);
    } catch (error) {
      throw notCommitted(
        "create-temp",
        role,
        errorMessage(error, "Failed to create temporary file"),
        errorCode(error),
      );
    }
    this.#ownTemps.add(tempPath);
    try {
      await handle.writeFile(bytes);
    } catch (error) {
      await this.#closeQuietly(handle);
      throw notCommitted(
        "write-temp",
        role,
        errorMessage(error, "Failed to write temporary file"),
        errorCode(error),
      );
    }
    try {
      await handle.sync();
    } catch (error) {
      await this.#closeQuietly(handle);
      throw notCommitted(
        "sync-temp",
        role,
        errorMessage(error, "Failed to sync temporary file"),
        errorCode(error),
      );
    }
    try {
      await handle.close();
    } catch (error) {
      throw notCommitted(
        "close-temp",
        role,
        errorMessage(error, "Failed to close temporary file"),
        errorCode(error),
      );
    }
    return tempPath;
  }

  async #closeQuietly(handle: StorageFileHandle): Promise<void> {
    try {
      await handle.close();
    } catch {
      // Cleanup errors never mask the primary failure.
    }
  }

  async #cleanupTemps(): Promise<void> {
    for (const tempPath of this.#ownTemps) {
      try {
        await this.#fs.rm(tempPath);
      } catch {
        // Best effort: a cleanup failure must not hide the real outcome.
      }
    }
    this.#ownTemps.clear();
  }

  async #syncDirectoryOrFail(
    outcome: "not-committed" | "commit-uncertain",
    role: ConfigurationFileRole,
  ): Promise<void> {
    try {
      await this.#fs.syncDirectory(this.#directory);
    } catch (error) {
      throw new WriteFailure(
        outcome,
        "sync-directory",
        role,
        errorMessage(error, "Failed to sync data directory"),
        errorCode(error),
      );
    }
  }

  #toWriteResult(error: unknown): ConfigurationWriteResult {
    if (error instanceof WriteFailure) {
      if (error.outcome === "commit-uncertain") {
        return {
          status: "commit-uncertain",
          stage: error.stage,
          role: error.role,
          message: error.message,
          ...(error.code ? { code: error.code } : {}),
        };
      }
      return {
        status: "not-committed",
        stage: error.stage,
        role: error.role,
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.issues ? { issues: error.issues } : {}),
      };
    }
    return {
      status: "not-committed",
      stage: "stat",
      role: "primary",
      message: errorMessage(error, "Unexpected storage failure"),
      ...(errorCode(error) ? { code: errorCode(error) } : {}),
    };
  }

  async #createInitial(snapshot: MiroliConfiguration): Promise<ConfigurationWriteResult> {
    try {
      await this.#ensureDirectory();
      for (const role of ["primary", "backup"] as const) {
        try {
          await this.#fs.lstat(this.#pathFor(role));
          throw notCommitted(
            "stat",
            role,
            "Storage is not empty: initial creation refused",
            "EEXIST",
          );
        } catch (error) {
          if (error instanceof WriteFailure) throw error;
          if (errorCode(error) !== "ENOENT") {
            throw notCommitted(
              "stat",
              role,
              errorMessage(error, "Failed to inspect existing configuration files"),
              errorCode(error),
            );
          }
        }
      }

      const bytes = new TextEncoder().encode(`${JSON.stringify(snapshot, null, 2)}\n`);
      const tempPath = await this.#writeTemp("primary", bytes);
      try {
        await this.#fs.rename(tempPath, this.#pathFor("primary"));
      } catch (error) {
        // A rename that reports failure may still have published; the next
        // layer must re-read instead of assuming either way.
        throw new WriteFailure(
          "commit-uncertain",
          "publish-primary",
          "primary",
          errorMessage(error, "Failed to publish primary configuration"),
          errorCode(error),
        );
      }
      this.#ownTemps.delete(tempPath);
      await this.#syncDirectoryOrFail("commit-uncertain", "primary");
      return { status: "saved", value: snapshot };
    } catch (error) {
      return this.#toWriteResult(error);
    } finally {
      await this.#cleanupTemps();
    }
  }

  async #replace(snapshot: MiroliConfiguration): Promise<ConfigurationWriteResult> {
    try {
      const primary = await this.#read("primary");
      if (primary.result.status !== "ok" || !primary.bytes) {
        throw readFailure(primary.result, "primary");
      }
      const primaryBytes = primary.bytes;

      const backup = await this.#read("backup");
      if (!isReplaceableBackup(backup.result)) {
        throw readFailure(backup.result, "backup");
      }

      const bytes = new TextEncoder().encode(`${JSON.stringify(snapshot, null, 2)}\n`);
      const newTemp = await this.#writeTemp("primary", bytes);
      const backupTemp = await this.#writeTemp("backup", primaryBytes);

      try {
        await this.#fs.rename(backupTemp, this.#pathFor("backup"));
      } catch (error) {
        throw notCommitted(
          "publish-backup",
          "backup",
          errorMessage(error, "Failed to publish backup configuration"),
          errorCode(error),
        );
      }
      this.#ownTemps.delete(backupTemp);
      await this.#syncDirectoryOrFail("not-committed", "backup");

      try {
        await this.#fs.rename(newTemp, this.#pathFor("primary"));
      } catch (error) {
        throw new WriteFailure(
          "commit-uncertain",
          "publish-primary",
          "primary",
          errorMessage(error, "Failed to publish primary configuration"),
          errorCode(error),
        );
      }
      this.#ownTemps.delete(newTemp);
      await this.#syncDirectoryOrFail("commit-uncertain", "primary");
      return { status: "saved", value: snapshot };
    } catch (error) {
      return this.#toWriteResult(error);
    } finally {
      await this.#cleanupTemps();
    }
  }
}

function isReplaceableBackup(result: ConfigurationReadResult): boolean {
  // Absent or damaged backups may be replaced; a valid backup is replaced
  // by definition of the flow. Future schemas, symlinks, directories and
  // unreadable backups block the replacement.
  return (
    result.status === "ok" ||
    result.status === "missing" ||
    result.status === "invalid-utf8" ||
    result.status === "invalid-json" ||
    result.status === "invalid"
  );
}

function readFailure(result: ConfigurationReadResult, role: ConfigurationFileRole): WriteFailure {
  const stage: ConfigurationStorageStage =
    result.status === "invalid-utf8"
      ? "decode"
      : result.status === "invalid-json"
        ? "parse-json"
        : result.status === "invalid" || result.status === "unsupported-version"
          ? "validate"
          : result.status === "error"
            ? result.stage
            : "stat";
  const messages: Record<string, string> = {
    missing: "Primary configuration file is missing",
    "directory-missing": "Data directory is missing",
    "invalid-utf8": "Configuration file is not valid UTF-8",
    "invalid-json": "Configuration file is not valid JSON",
    invalid: "Configuration file does not match schema v1",
    "unsupported-version": "Configuration file uses a future schema version",
  };
  const issues =
    result.status === "invalid" || result.status === "unsupported-version"
      ? result.issues
      : undefined;
  const code = result.status === "error" ? result.code : undefined;
  const message =
    result.status === "error"
      ? result.message
      : `${messages[result.status] ?? "Configuration cannot be used for replacement"}${
          role === "backup" && result.status === "unsupported-version"
            ? "; refusing to overwrite a future backup"
            : ""
        }`;
  return notCommitted(stage, role, message, code, issues);
}
