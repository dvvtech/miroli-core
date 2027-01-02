import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIGURATION_SCHEMA_VERSION, type MiroliConfiguration } from "@miroli/shared";
import type { ConfigurationValidationIssue } from "./errors.js";
import { parseConfiguration, parseConfigurationV1 } from "./parse.js";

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
  | "sync-directory"
  | "create-archive"
  | "write-archive"
  | "sync-archive"
  | "close-archive";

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

/**
 * Raw (unvalidated) classification of one stored file, used by the loader
 * (MC-002C) to run schema-version migrations before anything is published.
 * No v1 validation is applied here; `value` is the parsed JSON document.
 */
export type ConfigurationRawReadResult =
  | { status: "ok"; role: ConfigurationFileRole; bytes: Uint8Array; value: unknown }
  | { status: "missing"; role: ConfigurationFileRole }
  | { status: "directory-missing"; role: ConfigurationFileRole }
  | { status: "invalid-utf8"; role: ConfigurationFileRole; bytes: Uint8Array }
  | { status: "invalid-json"; role: ConfigurationFileRole; bytes: Uint8Array }
  | {
      status: "error";
      role: ConfigurationFileRole;
      stage: "stat" | "read";
      reason: "symlink" | "not-regular-file" | "unavailable";
      code?: string | undefined;
    };

export type ConfigurationDirectoryInspection =
  | { status: "missing" }
  | { status: "ok"; entries: string[] }
  | { status: "error"; stage: "stat" | "read"; code?: string | undefined };

/** Validates a parsed candidate snapshot; defaults to the v1 validator. */
export type ConfigurationCandidateValidationResult =
  | { success: true; value: unknown }
  | { success: false; issues?: ConfigurationValidationIssue[] | undefined };

export type ConfigurationCandidateValidator = (
  input: unknown,
) => ConfigurationCandidateValidationResult;

/** Outcome of the narrow recovery/migration publications (MC-002C). */
export type ConfigurationPublishResult =
  | { status: "saved"; value: unknown }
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
  readdir(path: string): Promise<string[]>;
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
  async readdir(path: string): Promise<string[]> {
    return nodeFs.readdir(path);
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

type FileBytesOutcome =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "missing" }
  | { kind: "directory-missing" }
  | {
      kind: "error";
      reason: "symlink" | "not-regular-file" | "unavailable";
      stage: "stat" | "read";
      code: string | undefined;
      result: ConfigurationReadResult;
    };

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

  /** Raw unvalidated read for the loader's migration decisions (MC-002C). */
  readRawPrimary(): Promise<ConfigurationRawReadResult> {
    return this.#readRaw("primary");
  }

  readRawBackup(): Promise<ConfigurationRawReadResult> {
    return this.#readRaw("backup");
  }

  /**
   * Lists the data directory without creating anything. Used by the loader
   * to confirm the empty-directory precondition for first initialization
   * and to report remnants of interrupted writes.
   */
  async inspectDataDirectory(): Promise<ConfigurationDirectoryInspection> {
    let info: StorageEntryInfo;
    try {
      info = await this.#fs.stat(this.#directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { status: "missing" };
      const code = errorCode(error);
      return { status: "error", stage: "stat", ...(code ? { code } : {}) };
    }
    if (!info.isDirectory()) {
      return { status: "error", stage: "stat", code: "ENOTDIR" };
    }
    try {
      // The separate access store (MC-003I2) lives in the `access/`
      // subdirectory and is invisible to configuration emptiness checks.
      const entries = (await this.#fs.readdir(this.#directory)).filter(
        (entry) => entry !== "access",
      );
      return { status: "ok", entries };
    } catch (error) {
      const code = errorCode(error);
      return { status: "error", stage: "read", ...(code ? { code } : {}) };
    }
  }

  /**
   * Restores the primary file from the backup (MC-002C section 4), bounded
   * so it cannot be used to bypass the loader's selection (MC-002C-R1 F5):
   * under the shared write lock it re-reads both files, requires them to
   * be byte-identical to the caller's selection, AND re-derives that the
   * on-disk states are eligible — the primary missing or confirmed
   * damaged (never a valid current, migratable, future, blocked or
   * unverifiable document) and the backup a verified document. Without
   * `migratedCandidateBytes` the published bytes are exactly the backup
   * bytes; with them, the backup must be a verified older schema and the
   * candidate a verified target-schema result at backup revision + 1.
   * A damaged primary is archived byte-exactly first; the backup file
   * itself is never touched. `createInitial`/`replace` keep their rules.
   */
  restoreFromBackup(input: {
    expectedPrimaryBytes: Uint8Array | null;
    expectedBackupBytes: Uint8Array;
    targetSchemaVersion: number;
    validators?: Readonly<Record<number, ConfigurationCandidateValidator>> | undefined;
    migratedCandidateBytes?: Uint8Array | undefined;
  }): Promise<ConfigurationPublishResult> {
    const expectedPrimaryBytes =
      input.expectedPrimaryBytes === null ? null : Uint8Array.from(input.expectedPrimaryBytes);
    const expectedBackupBytes = Uint8Array.from(input.expectedBackupBytes);
    const migratedCandidateBytes =
      input.migratedCandidateBytes === undefined
        ? undefined
        : Uint8Array.from(input.migratedCandidateBytes);
    const validators = input.validators ?? defaultValidatorSet;
    const targetSchemaVersion = input.targetSchemaVersion;
    return this.#runPublish(() =>
      this.#restoreFromBackup(
        expectedPrimaryBytes,
        expectedBackupBytes,
        targetSchemaVersion,
        validators,
        migratedCandidateBytes,
      ),
    );
  }

  /**
   * Publishes a migrated primary snapshot exactly once (MC-002C section
   * 5), likewise bounded (MC-002C-R1 F5): under the write lock the
   * primary must still be byte-identical to the selection and must be a
   * verified positive older schema (never current, future, damaged or
   * unverifiable), and the candidate must validate at the target schema
   * with revision = source revision + 1. The exact previous primary
   * bytes then become the backup, per the MC-002B rules (a future-schema
   * or otherwise blocked backup refuses the publication).
   */
  publishMigratedPrimary(input: {
    candidateBytes: Uint8Array;
    expectedPrimaryBytes: Uint8Array;
    targetSchemaVersion: number;
    validators?: Readonly<Record<number, ConfigurationCandidateValidator>> | undefined;
  }): Promise<ConfigurationPublishResult> {
    const candidateBytes = Uint8Array.from(input.candidateBytes);
    const expectedPrimaryBytes = Uint8Array.from(input.expectedPrimaryBytes);
    const validators = input.validators ?? defaultValidatorSet;
    const targetSchemaVersion = input.targetSchemaVersion;
    return this.#runPublish(() =>
      this.#publishMigratedPrimary(
        candidateBytes,
        expectedPrimaryBytes,
        targetSchemaVersion,
        validators,
      ),
    );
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

  /**
   * Reads the exact bytes of one stored file, or classifies why they are
   * unavailable. Shared by the v1 reads and the raw (unvalidated) reads;
   * the public error results must stay identical to MC-002B.
   */
  /** Shared write gate for the MC-002C narrow publications. */
  async #runPublish(
    operation: () => Promise<ConfigurationPublishResult>,
  ): Promise<ConfigurationPublishResult> {
    if (this.#writeBusy) return { status: "busy" };
    this.#writeBusy = true;
    try {
      return await operation();
    } finally {
      this.#writeBusy = false;
    }
  }

  async #readFileBytes(role: ConfigurationFileRole): Promise<FileBytesOutcome> {
    const fs = this.#fs;
    let dirInfo: StorageEntryInfo;
    try {
      dirInfo = await fs.stat(this.#directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { kind: "directory-missing" };
      }
      return {
        kind: "error",
        reason: "unavailable",
        stage: "stat",
        code: errorCode(error),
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
        kind: "error",
        reason: "not-regular-file",
        stage: "stat",
        code: "ENOTDIR",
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
        return { kind: "missing" };
      }
      return {
        kind: "error",
        reason: "unavailable",
        stage: "stat",
        code: errorCode(error),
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
        kind: "error",
        reason: "symlink",
        stage: "stat",
        code: "ELOOP",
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
        kind: "error",
        reason: "not-regular-file",
        stage: "stat",
        code: "EISDIR",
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
        kind: "error",
        reason: "not-regular-file",
        stage: "stat",
        code: undefined,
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
        kind: "error",
        reason: "unavailable",
        stage: "read",
        code: errorCode(error),
        result: {
          status: "error",
          role,
          stage: "read",
          message: errorMessage(error, "Failed to read configuration file"),
          ...(errorCode(error) ? { code: errorCode(error) } : {}),
        },
      };
    }
    return { kind: "bytes", bytes };
  }

  async #readRaw(role: ConfigurationFileRole): Promise<ConfigurationRawReadResult> {
    const outcome = await this.#readFileBytes(role);
    if (outcome.kind === "missing") return { status: "missing", role };
    if (outcome.kind === "directory-missing") return { status: "directory-missing", role };
    if (outcome.kind === "error") {
      return {
        status: "error",
        role,
        stage: outcome.stage,
        reason: outcome.reason,
        ...(outcome.code ? { code: outcome.code } : {}),
      };
    }
    const bytes = outcome.bytes;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { status: "invalid-utf8", role, bytes };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { status: "invalid-json", role, bytes };
    }
    return { status: "ok", role, bytes, value: parsed };
  }

  async #read(role: ConfigurationFileRole): Promise<RawRead> {
    const outcome = await this.#readFileBytes(role);
    if (outcome.kind === "missing") return { result: { status: "missing", role } };
    if (outcome.kind === "directory-missing") {
      return { result: { status: "directory-missing", role } };
    }
    if (outcome.kind === "error") return { result: outcome.result };
    const bytes = outcome.bytes;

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

  #toPublishResult(error: unknown): ConfigurationPublishResult {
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

  /**
   * Re-parses and re-validates candidate bytes under the write lock. A
   * validator that throws becomes a generic `validate` failure; the thrown
   * text is never propagated.
   */
  #validateCandidateBytes(
    bytes: Uint8Array,
    validator: ConfigurationCandidateValidator | undefined,
  ): unknown {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw notCommitted("decode", "primary", "Candidate configuration is not valid UTF-8");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw notCommitted("parse-json", "primary", "Candidate configuration is not valid JSON");
    }
    const validate = validator ?? defaultCandidateValidator;
    let result: ConfigurationCandidateValidationResult;
    try {
      result = validate(parsed);
    } catch {
      throw notCommitted("validate", "primary", "Candidate configuration could not be validated");
    }
    if (!result.success) {
      throw notCommitted(
        "validate",
        "primary",
        "Candidate configuration is invalid",
        undefined,
        result.issues,
      );
    }
    return result.value;
  }

  /**
   * Archives the exact damaged primary bytes under a fresh exclusive name
   * (`miroli.corrupted.<timestamp>.<uuid>.json`, mode 0600 on POSIX, file
   * synced and directory synced). A name conflict or any failure aborts
   * the restore before the primary is touched.
   */
  async #archiveCorruptedPrimary(bytes: Uint8Array): Promise<void> {
    return this.#archiveBytes(bytes, "miroli.corrupted");
  }

  /**
   * Durably archives exact bytes under a fresh exclusive name before a
   * publication that would otherwise destroy the only copy (MC-004A:
   * the pre-migration v1 document, kept for a release rollback long
   * after `.bak` has been overwritten by later saves).
   */
  async #archiveBytes(bytes: Uint8Array, prefix: string): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archivePath = join(this.#directory, `${prefix}.${stamp}.${randomUUID()}.json`);
    let handle: StorageFileHandle;
    try {
      handle = await this.#fs.open(archivePath, "wx", 0o600);
    } catch (error) {
      throw notCommitted(
        "create-archive",
        "primary",
        errorMessage(error, "Failed to create corrupted-configuration archive"),
        errorCode(error),
      );
    }
    const discardArchive = async (): Promise<void> => {
      try {
        await this.#fs.rm(archivePath);
      } catch {
        // Best effort: never mask the primary archive failure.
      }
    };
    try {
      await handle.writeFile(bytes);
    } catch (error) {
      await this.#closeQuietly(handle);
      await discardArchive();
      throw notCommitted(
        "write-archive",
        "primary",
        errorMessage(error, "Failed to write corrupted-configuration archive"),
        errorCode(error),
      );
    }
    try {
      await handle.sync();
    } catch (error) {
      await this.#closeQuietly(handle);
      await discardArchive();
      throw notCommitted(
        "sync-archive",
        "primary",
        errorMessage(error, "Failed to sync corrupted-configuration archive"),
        errorCode(error),
      );
    }
    try {
      await handle.close();
    } catch (error) {
      await discardArchive();
      throw notCommitted(
        "close-archive",
        "primary",
        errorMessage(error, "Failed to close corrupted-configuration archive"),
        errorCode(error),
      );
    }
    await this.#syncDirectoryOrFail("not-committed", "primary");
  }

  async #restoreFromBackup(
    expectedPrimaryBytes: Uint8Array | null,
    expectedBackupBytes: Uint8Array,
    targetSchemaVersion: number,
    validators: Readonly<Record<number, ConfigurationCandidateValidator>>,
    migratedCandidateBytes: Uint8Array | undefined,
  ): Promise<ConfigurationPublishResult> {
    try {
      const primary = await this.#readRaw("primary");
      if (!matchesExpectedState(primary, expectedPrimaryBytes)) {
        throw notCommitted(
          "stat",
          "primary",
          "Primary configuration changed since it was selected",
          "ESTALE",
        );
      }
      const backup = await this.#readRaw("backup");
      const backupBytes = rawBytesOf(backup);
      if (!backupBytes || !bytesEqual(backupBytes, expectedBackupBytes)) {
        throw notCommitted(
          "stat",
          "backup",
          "Backup configuration changed since it was selected",
          "ESTALE",
        );
      }
      // Eligibility is re-derived from the on-disk states under the lock
      // (MC-002C-R1 F5): byte equality alone proves nothing about whether
      // overwriting the primary is legitimate.
      const primaryState = classifyForPublish(primary, targetSchemaVersion, validators);
      if (primaryState.kind !== "missing" && primaryState.kind !== "damaged") {
        throw ineligible("primary", "Primary state does not allow restoration");
      }
      const backupState = classifyForPublish(backup, targetSchemaVersion, validators);
      let candidateBytes: Uint8Array;
      let value: unknown;
      if (migratedCandidateBytes === undefined) {
        if (backupState.kind !== "current") {
          throw ineligible("backup", "Backup is not a verified current-schema configuration");
        }
        candidateBytes = backupBytes;
        value = backupState.value;
      } else {
        if (backupState.kind !== "older") {
          throw ineligible("backup", "Backup is not a verified older-schema configuration");
        }
        candidateBytes = migratedCandidateBytes;
        value = this.#validateMigratedCandidate(
          candidateBytes,
          backupState,
          targetSchemaVersion,
          validators,
        );
      }
      if (
        migratedCandidateBytes !== undefined &&
        backupState.kind === "older" &&
        backupState.version === 1 &&
        targetSchemaVersion === 2
      ) {
        await this.#archiveBytes(backupBytes, "miroli.pre-v2-migration");
      }
      if (expectedPrimaryBytes !== null) {
        await this.#archiveCorruptedPrimary(expectedPrimaryBytes);
      }
      const tempPath = await this.#writeTemp("primary", candidateBytes);
      try {
        await this.#fs.rename(tempPath, this.#pathFor("primary"));
      } catch (error) {
        // As in #replace/#createInitial: a failed rename may still have
        // published; the caller must re-read instead of assuming.
        throw new WriteFailure(
          "commit-uncertain",
          "publish-primary",
          "primary",
          errorMessage(error, "Failed to publish restored configuration"),
          errorCode(error),
        );
      }
      this.#ownTemps.delete(tempPath);
      await this.#syncDirectoryOrFail("commit-uncertain", "primary");
      return { status: "saved", value };
    } catch (error) {
      return this.#toPublishResult(error);
    } finally {
      await this.#cleanupTemps();
    }
  }

  /** Validates a migrated candidate against its verified older source. */
  #validateMigratedCandidate(
    candidateBytes: Uint8Array,
    sourceState: Extract<PublishFileState, { kind: "older" }>,
    targetSchemaVersion: number,
    validators: Readonly<Record<number, ConfigurationCandidateValidator>>,
  ): unknown {
    const targetValidator = validators[targetSchemaVersion];
    if (!targetValidator) {
      throw ineligible("primary", "No validator for the target schema version");
    }
    const value = this.#validateCandidateBytes(candidateBytes, targetValidator);
    if (schemaVersionOf(value) !== targetSchemaVersion) {
      throw ineligible("primary", "Migrated candidate is not at the target schema version");
    }
    const sourceRevision = revisionOf(sourceState.value);
    if (
      sourceRevision === undefined ||
      sourceRevision >= Number.MAX_SAFE_INTEGER ||
      revisionOf(value) !== sourceRevision + 1
    ) {
      throw ineligible("primary", "Migrated candidate revision is not source revision + 1");
    }
    return value;
  }

  async #publishMigratedPrimary(
    candidateBytes: Uint8Array,
    expectedPrimaryBytes: Uint8Array,
    targetSchemaVersion: number,
    validators: Readonly<Record<number, ConfigurationCandidateValidator>>,
  ): Promise<ConfigurationPublishResult> {
    try {
      const primary = await this.#readRaw("primary");
      const primaryBytes = rawBytesOf(primary);
      if (!primaryBytes || !bytesEqual(primaryBytes, expectedPrimaryBytes)) {
        throw notCommitted(
          "stat",
          "primary",
          "Primary configuration changed since it was selected",
          "ESTALE",
        );
      }
      // MC-002C-R1 F5: only a verified positive older schema may be
      // migrated-published; current/damaged/future/blocked/unverifiable
      // primaries are refused before anything is written.
      const primaryState = classifyForPublish(primary, targetSchemaVersion, validators);
      if (primaryState.kind !== "older") {
        throw ineligible("primary", "Primary is not a verified older-schema configuration");
      }
      const value = this.#validateMigratedCandidate(
        candidateBytes,
        primaryState,
        targetSchemaVersion,
        validators,
      );
      const backup = await this.#readRaw("backup");
      const blocked = blockedBackupFailure(backup, targetSchemaVersion);
      if (blocked) throw blocked;

      // MC-004A release-rollback safety: before the first v1 → v2
      // publication, durably archive the exact v1 bytes under a name
      // later saves never overwrite. A failure here aborts the
      // migration before anything else is touched.
      if (primaryState.version === 1 && targetSchemaVersion === 2) {
        await this.#archiveBytes(expectedPrimaryBytes, "miroli.pre-v2-migration");
      }

      const newTemp = await this.#writeTemp("primary", candidateBytes);
      const backupTemp = await this.#writeTemp("backup", expectedPrimaryBytes);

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
          errorMessage(error, "Failed to publish migrated configuration"),
          errorCode(error),
        );
      }
      this.#ownTemps.delete(newTemp);
      await this.#syncDirectoryOrFail("commit-uncertain", "primary");
      return { status: "saved", value };
    } catch (error) {
      return this.#toPublishResult(error);
    } finally {
      await this.#cleanupTemps();
    }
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

const defaultCandidateValidator: ConfigurationCandidateValidator = (input) => {
  const result = parseConfiguration(input);
  return result.success
    ? { success: true, value: result.value }
    : { success: false, issues: result.issues };
};

const defaultCandidateValidatorV1: ConfigurationCandidateValidator = (input) => {
  const result = parseConfigurationV1(input);
  return result.success
    ? { success: true, value: result.value }
    : { success: false, issues: result.issues };
};

const defaultValidatorSet: Readonly<Record<number, ConfigurationCandidateValidator>> = {
  1: defaultCandidateValidatorV1,
  [CONFIGURATION_SCHEMA_VERSION]: defaultCandidateValidator,
};

function ineligible(role: ConfigurationFileRole, message: string): WriteFailure {
  return notCommitted("validate", role, message, "EINVAL");
}

function revisionOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const revision = (value as { revision?: unknown }).revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0
    ? revision
    : undefined;
}

/**
 * On-disk state classification for the bounded MC-002C publications,
 * mirroring the loader's selection rules (MC-002A: non-positive schema
 * versions are damage; only positive older versions migrate; a throwing
 * validator is unverifiable, never damage). Used under the write lock so
 * the narrow operations cannot be driven into states the loader would
 * never select.
 */
type PublishFileState =
  | { kind: "missing" }
  | { kind: "damaged" }
  | { kind: "current"; value: unknown }
  | { kind: "older"; value: unknown; version: number }
  | { kind: "older-invalid" }
  | { kind: "future" }
  | { kind: "blocked" }
  | { kind: "unverifiable" };

function classifyForPublish(
  raw: ConfigurationRawReadResult,
  targetSchemaVersion: number,
  validators: Readonly<Record<number, ConfigurationCandidateValidator>>,
): PublishFileState {
  if (raw.status === "missing" || raw.status === "directory-missing") return { kind: "missing" };
  if (raw.status === "invalid-utf8" || raw.status === "invalid-json") return { kind: "damaged" };
  if (raw.status === "error") return { kind: "blocked" };
  const version = schemaVersionOf(raw.value);
  if (version === undefined || version <= 0) return { kind: "damaged" };
  if (version > targetSchemaVersion) return { kind: "future" };
  const validator = validators[version];
  if (!validator) return { kind: "unverifiable" };
  let validated: ConfigurationCandidateValidationResult;
  try {
    validated = validator(raw.value);
  } catch {
    return { kind: "unverifiable" };
  }
  if (version === targetSchemaVersion) {
    return validated.success ? { kind: "current", value: validated.value } : { kind: "damaged" };
  }
  return validated.success
    ? { kind: "older", value: validated.value, version }
    : { kind: "older-invalid" };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function rawBytesOf(result: ConfigurationRawReadResult): Uint8Array | undefined {
  return result.status === "ok" ||
    result.status === "invalid-utf8" ||
    result.status === "invalid-json"
    ? result.bytes
    : undefined;
}

function matchesExpectedState(
  result: ConfigurationRawReadResult,
  expectedPrimaryBytes: Uint8Array | null,
): boolean {
  if (expectedPrimaryBytes === null) {
    return result.status === "missing" || result.status === "directory-missing";
  }
  const bytes = rawBytesOf(result);
  return bytes !== undefined && bytesEqual(bytes, expectedPrimaryBytes);
}

function schemaVersionOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const version = (value as { schemaVersion?: unknown }).schemaVersion;
  return typeof version === "number" && Number.isInteger(version) ? version : undefined;
}

/**
 * Mirrors `isReplaceableBackup` for raw reads: missing or damaged backups
 * (including older schemas) may be replaced; future schemas, symlinks,
 * non-regular files and unreadable backups block the publication.
 */
function blockedBackupFailure(
  backup: ConfigurationRawReadResult,
  targetSchemaVersion: number,
): WriteFailure | undefined {
  if (backup.status === "error") {
    return notCommitted(
      backup.stage,
      "backup",
      backup.reason === "symlink"
        ? "Refusing to follow a symbolic link in place of the backup file"
        : backup.reason === "not-regular-file"
          ? "Backup path is not a regular file"
          : "Backup configuration cannot be verified",
      backup.code,
    );
  }
  if (backup.status === "ok") {
    const version = schemaVersionOf(backup.value);
    if (version !== undefined && version > targetSchemaVersion) {
      return notCommitted("validate", "backup", "Refusing to overwrite a future-schema backup");
    }
  }
  return undefined;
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
