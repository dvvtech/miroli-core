import { link } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  defaultConfigurationFileSystem,
  syncAndClosePreservingError,
  type ConfigurationFileSystem,
} from "../configuration/storage.js";

/**
 * Versioned on-disk access store (MC-003I1). It is deliberately separate
 * from the mirror configuration document: restoring pages never restores
 * access rights, and preparing/opening this store never looks at the
 * configuration directory.
 *
 * Guarantees (single backend, one process): mutations are serialized by
 * the service, written to an exclusive temp file (mode 0600 on POSIX),
 * synced, then renamed over the target and the directory is synced
 * (directory sync is a no-op on Windows, where file sync + rename still
 * apply). A rename that reports failure may still have published, so it
 * is reported as commit-uncertain and the service blocks. There is no
 * protection against an attacker who can rewrite the whole disk.
 */

export const ACCESS_STORAGE_SCHEMA_VERSION = 1;

/** Suggested file name when the caller builds the explicit path (I2). */
export const ACCESS_FILE_NAME = "access.json";

/** Hard bound on stored devices, sized for the target hardware (Pi 3). */
export const MAX_ACCESS_DEVICES = 32;

export const ACCESS_DEVICE_NAME_MAX_LENGTH = 64;

export type AccessDeviceRole = "owner" | "panel" | "display";

export interface StoredAccessDevice {
  id: string;
  name: string;
  role: AccessDeviceRole;
  /** Base64url SHA-256 verifier of the opaque session secret (never the secret itself). */
  sessionVerifier: string;
  createdAt: string;
  lastActivityAt: string;
}

export type AccessDocumentState = "new" | "active";

export interface AccessDocument {
  schemaVersion: typeof ACCESS_STORAGE_SCHEMA_VERSION;
  state: AccessDocumentState;
  protectionEnabled: boolean;
  devices: StoredAccessDevice[];
}

export const newAccessDocument = (): AccessDocument => ({
  schemaVersion: ACCESS_STORAGE_SCHEMA_VERSION,
  state: "new",
  protectionEnabled: true,
  devices: [],
});

export type AccessStorageStage =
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
  | "publish"
  | "sync-directory";

export type AccessReadResult =
  | { status: "ok"; value: AccessDocument }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "unsupported-version" }
  | { status: "error"; stage: "stat" | "read"; code?: string | undefined };

export type AccessWriteResult =
  | { status: "saved"; value: AccessDocument }
  | { status: "already-exists" }
  | {
      status: "not-committed";
      stage: AccessStorageStage;
      code?: string | undefined;
    }
  | {
      status: "commit-uncertain";
      stage: AccessStorageStage;
      code?: string | undefined;
    };

export type AccessParseResult =
  | { success: true; value: AccessDocument }
  | { success: false; reason: "invalid" | "unsupported-version" };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * A device name is display data only: trimmed, 1..64 characters, no
 * control characters. It is never used as identity.
 */
export function sanitizeAccessDeviceName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if ([...trimmed].length > ACCESS_DEVICE_NAME_MAX_LENGTH) return undefined;
  // C0 controls, DEL and C1 controls are not displayable names.
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return undefined;
  }
  return trimmed;
}

function canonicalTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  return new Date(time).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const invalid = (): AccessParseResult => ({ success: false, reason: "invalid" });

/**
 * Strict shape/invariant validation of a stored document. Unknown core
 * fields are rejected, a future schema version is never downgraded, and
 * `active` must hold exactly one owner with unique ids and verifiers.
 */
export function parseAccessDocument(input: unknown): AccessParseResult {
  if (
    !isRecord(input) ||
    !hasExactKeys(input, ["schemaVersion", "state", "protectionEnabled", "devices"])
  ) {
    return invalid();
  }
  const version = input.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) return invalid();
  if (version > ACCESS_STORAGE_SCHEMA_VERSION) {
    return { success: false, reason: "unsupported-version" };
  }
  if (version !== ACCESS_STORAGE_SCHEMA_VERSION) return invalid();
  if (input.state !== "new" && input.state !== "active") return invalid();
  if (typeof input.protectionEnabled !== "boolean") return invalid();
  if (!Array.isArray(input.devices) || input.devices.length > MAX_ACCESS_DEVICES) return invalid();
  // A prepared-but-unassigned mirror must not start in open mode.
  if (input.state === "new" && input.protectionEnabled !== true) return invalid();

  const ids = new Set<string>();
  const verifiers = new Set<string>();
  const devices: StoredAccessDevice[] = [];
  let owners = 0;
  for (const raw of input.devices) {
    if (
      !isRecord(raw) ||
      !hasExactKeys(raw, ["id", "name", "role", "sessionVerifier", "createdAt", "lastActivityAt"])
    ) {
      return invalid();
    }
    if (typeof raw.id !== "string" || !UUID_PATTERN.test(raw.id)) return invalid();
    const id = raw.id.toLowerCase();
    if (ids.has(id)) return invalid();
    ids.add(id);
    const name = sanitizeAccessDeviceName(raw.name);
    if (name === undefined) return invalid();
    if (raw.role !== "owner" && raw.role !== "panel" && raw.role !== "display") return invalid();
    if (raw.role === "owner") owners += 1;
    if (typeof raw.sessionVerifier !== "string" || !VERIFIER_PATTERN.test(raw.sessionVerifier)) {
      return invalid();
    }
    if (verifiers.has(raw.sessionVerifier)) return invalid();
    verifiers.add(raw.sessionVerifier);
    const createdAt = canonicalTimestamp(raw.createdAt);
    const lastActivityAt = canonicalTimestamp(raw.lastActivityAt);
    if (createdAt === undefined || lastActivityAt === undefined) return invalid();
    if (Date.parse(lastActivityAt) < Date.parse(createdAt)) return invalid();
    devices.push({
      id,
      name,
      role: raw.role,
      sessionVerifier: raw.sessionVerifier,
      createdAt,
      lastActivityAt,
    });
  }
  if (input.state === "new" && devices.length !== 0) return invalid();
  if (input.state === "active" && owners !== 1) return invalid();
  return {
    success: true,
    value: {
      schemaVersion: ACCESS_STORAGE_SCHEMA_VERSION,
      state: input.state,
      protectionEnabled: input.protectionEnabled,
      devices,
    },
  };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

class AccessWriteFailure extends Error {
  readonly outcome: "not-committed" | "commit-uncertain" | "already-exists";
  readonly stage: AccessStorageStage;
  readonly code: string | undefined;

  constructor(
    outcome: "not-committed" | "commit-uncertain" | "already-exists",
    stage: AccessStorageStage,
    code?: string,
  ) {
    super(outcome);
    this.outcome = outcome;
    this.stage = stage;
    this.code = code;
  }
}

const notCommitted = (stage: AccessStorageStage, code?: string): AccessWriteFailure =>
  new AccessWriteFailure("not-committed", stage, code);

/**
 * File-backed access store at one explicit path. `prepareNew()` is the
 * trusted one-time, no-overwrite preparation of a clean store; `read()`
 * is ordinary opening and a missing file there never appoints anyone.
 */
export class AccessStorage {
  readonly #filePath: string;
  readonly #fs: ConfigurationFileSystem;
  readonly #ownTemps = new Set<string>();

  constructor(filePath: string, options: { fileSystem?: ConfigurationFileSystem } = {}) {
    if (filePath.trim() === "") throw new Error("access storage path must not be empty");
    this.#filePath = resolve(filePath);
    this.#fs = options.fileSystem ?? defaultConfigurationFileSystem;
  }

  get filePath(): string {
    return this.#filePath;
  }

  /** Creates the prepared `new` document iff the target file is absent. */
  prepareNew(): Promise<AccessWriteResult> {
    return this.#runExclusive(async () => {
      await this.#ensureDirectory();
      if (await this.#targetExists()) {
        return { status: "already-exists" } as const;
      }
      return this.#publish(newAccessDocument(), true);
    });
  }

  /** Replaces the stored document with a validated candidate. */
  write(candidate: AccessDocument): Promise<AccessWriteResult> {
    const parsed = parseAccessDocument(candidate);
    if (!parsed.success) {
      return Promise.resolve({ status: "not-committed", stage: "validate" } as const);
    }
    const snapshot = parsed.value;
    return this.#runExclusive(async () => {
      await this.#ensureDirectory();
      return this.#publish(snapshot, false);
    });
  }

  async read(): Promise<AccessReadResult> {
    const fs = this.#fs;
    const directory = join(this.#filePath, "..");
    let dirInfo;
    try {
      dirInfo = await fs.stat(directory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { status: "missing" };
      const code = errorCode(error);
      return { status: "error", stage: "stat", ...(code ? { code } : {}) };
    }
    if (!dirInfo.isDirectory()) return { status: "error", stage: "stat", code: "ENOTDIR" };

    let info;
    try {
      info = await fs.lstat(this.#filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { status: "missing" };
      const code = errorCode(error);
      return { status: "error", stage: "stat", ...(code ? { code } : {}) };
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      return { status: "invalid" };
    }
    let bytes: Uint8Array;
    try {
      bytes = await fs.readFile(this.#filePath);
    } catch (error) {
      const code = errorCode(error);
      return { status: "error", stage: "read", ...(code ? { code } : {}) };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { status: "invalid" };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text) as unknown;
    } catch {
      return { status: "invalid" };
    }
    const parsed = parseAccessDocument(parsedJson);
    if (!parsed.success) {
      return parsed.reason === "unsupported-version"
        ? { status: "unsupported-version" }
        : { status: "invalid" };
    }
    return { status: "ok", value: parsed.value };
  }

  #tail: Promise<unknown> = Promise.resolve();

  #runExclusive(operation: () => Promise<AccessWriteResult>): Promise<AccessWriteResult> {
    const run = this.#tail.then(() => this.#runWrite(operation));
    this.#tail = run.catch(() => undefined);
    return run;
  }

  async #runWrite(operation: () => Promise<AccessWriteResult>): Promise<AccessWriteResult> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AccessWriteFailure) {
        if (error.outcome === "already-exists") return { status: "already-exists" };
        return error.outcome === "commit-uncertain"
          ? {
              status: "commit-uncertain",
              stage: error.stage,
              ...(error.code ? { code: error.code } : {}),
            }
          : {
              status: "not-committed",
              stage: error.stage,
              ...(error.code ? { code: error.code } : {}),
            };
      }
      return {
        status: "not-committed",
        stage: "stat",
        ...(errorCode(error) ? { code: errorCode(error) } : {}),
      };
    } finally {
      await this.#cleanupTemps();
    }
  }

  async #targetExists(): Promise<boolean> {
    try {
      await this.#fs.lstat(this.#filePath);
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw notCommitted("stat", errorCode(error));
    }
  }

  async #ensureDirectory(): Promise<void> {
    const directory = join(this.#filePath, "..");
    let info;
    try {
      info = await this.#fs.lstat(directory);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw notCommitted("stat", errorCode(error));
      try {
        await this.#fs.mkdir(directory);
      } catch (mkdirError) {
        throw notCommitted("create-directory", errorCode(mkdirError));
      }
      return;
    }
    if (info.isSymbolicLink()) {
      let followed;
      try {
        followed = await this.#fs.stat(directory);
      } catch (error) {
        throw notCommitted("stat", errorCode(error));
      }
      if (!followed.isDirectory()) throw notCommitted("stat", "ENOTDIR");
      return;
    }
    if (!info.isDirectory()) throw notCommitted("stat", "ENOTDIR");
  }

  async #writeTemp(bytes: Uint8Array): Promise<string> {
    const directory = join(this.#filePath, "..");
    const tempPath = join(directory, `.access.tmp-${process.pid}-${randomUUID()}`);
    let handle;
    try {
      // "wx": exclusive create; mode 0600 on POSIX (ignored on Windows).
      handle = await this.#fs.open(tempPath, "wx", 0o600);
    } catch (error) {
      throw notCommitted("create-temp", errorCode(error));
    }
    this.#ownTemps.add(tempPath);
    try {
      await handle.writeFile(bytes);
      await syncAndClosePreservingError(handle);
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // Cleanup must not mask the primary failure.
      }
      // Stage distinction between write/sync/close is not load-bearing for
      // callers beyond the outcome; keep it simple and deterministic.
      throw notCommitted("write-temp", errorCode(error));
    }
    return tempPath;
  }

  async #cleanupTemps(): Promise<void> {
    for (const tempPath of this.#ownTemps) {
      try {
        await this.#fs.rm(tempPath);
      } catch {
        // Best effort: cleanup never masks the real outcome.
      }
    }
    this.#ownTemps.clear();
  }

  async #publish(document: AccessDocument, exclusive: boolean): Promise<AccessWriteResult> {
    const bytes = new TextEncoder().encode(`${JSON.stringify(document, null, 2)}\n`);
    const tempPath = await this.#writeTemp(bytes);
    if (exclusive && (await this.#targetExists())) {
      throw new AccessWriteFailure("already-exists", "stat", "EEXIST");
    }
    try {
      // Atomic create-only publication even if another preparer wins after lstat.
      if (exclusive) await link(tempPath, this.#filePath);
      else await this.#fs.rename(tempPath, this.#filePath);
    } catch (error) {
      if (exclusive && errorCode(error) === "EEXIST") return { status: "already-exists" };
      // A failed rename may still have published (see storage.ts): the
      // caller must treat the outcome as uncertain, never as success.
      throw new AccessWriteFailure("commit-uncertain", "publish", errorCode(error));
    }
    if (!exclusive) this.#ownTemps.delete(tempPath);
    try {
      await this.#fs.syncDirectory(join(this.#filePath, ".."));
    } catch (error) {
      throw new AccessWriteFailure("commit-uncertain", "sync-directory", errorCode(error));
    }
    return { status: "saved", value: document };
  }
}
