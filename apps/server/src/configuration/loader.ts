import { CONFIGURATION_SCHEMA_VERSION, type MiroliConfiguration } from "@miroli/shared";
import { createDefaultConfiguration as createDefaultConfigurationImpl } from "./createDefault.js";
import type { ConfigurationValidationIssue } from "./errors.js";
import { migrateConfigurationV1toV2 } from "./migrate.js";
import { parseConfiguration, parseConfigurationV1 } from "./parse.js";
import type {
  ConfigurationFileRole,
  ConfigurationPublishResult,
  ConfigurationRawReadResult,
  ConfigurationStorage,
  ConfigurationStorageStage,
  ConfigurationWriteResult,
} from "./storage.js";

/**
 * Startup loader (MC-002C). Selects one verified configuration from the
 * primary/backup pair — or, on an explicitly confirmed first launch,
 * creates the initial one — restoring or migrating only through the
 * storage layer's narrow publications. Expected read/validation/write
 * failures are returned as typed `recovery` results; nothing here logs
 * document content, settings, or thrown exception text, starts timers,
 * or retries writes on its own. Retrying is an explicit new call to
 * `loadConfiguration` on the same storage instance after the cause is
 * fixed; every call re-reads the disk state from scratch.
 *
 * Production supports schema v2 and migrates v1 → v2 automatically
 * (MC-004A); other older schemas are reached solely through injected
 * validators/steps (used by tests with synthetic schemas).
 */

export type ConfigurationLoadSource = "primary" | "initialization" | "recovery";

export type ConfigurationLoadWarningCode =
  | "backup-damaged"
  | "backup-unverifiable"
  | "backup-unsupported-version"
  | "backup-symlink"
  | "backup-not-regular-file"
  | "backup-unavailable"
  | "interrupted-write-remnants";

export interface ConfigurationLoadDiagnostic {
  code: ConfigurationLoadWarningCode;
  role?: ConfigurationFileRole | undefined;
  stage?: ConfigurationStorageStage | undefined;
}

export type ConfigurationWriteObstacleCode =
  | "backup-unverifiable"
  | "backup-unsupported-version"
  | "backup-symlink"
  | "backup-not-regular-file"
  | "backup-unavailable";

export interface ConfigurationWriteObstacle {
  code: ConfigurationWriteObstacleCode;
  role: ConfigurationFileRole;
  stage?: ConfigurationStorageStage | undefined;
}

export type ConfigurationMigrationFailureReason =
  | "missing-validator"
  | "missing-step"
  | "step-threw"
  | "wrong-version"
  | "validation-failed"
  | "invalid-revision"
  | "revision-overflow"
  | "clone-failed";

export type ConfigurationLoadRecoveryCode =
  | "primary-unsupported-version"
  | "primary-validation-unverifiable"
  | "primary-symlink"
  | "primary-not-regular-file"
  | "primary-unavailable"
  | "primary-damaged-no-usable-backup"
  | "backup-validation-unverifiable"
  | "backup-unsupported-version"
  | "backup-symlink"
  | "backup-not-regular-file"
  | "backup-unavailable"
  | "backup-damaged-no-usable-backup"
  | "initialization-not-allowed"
  | "initialization-directory-not-empty"
  | "initialization-unconfirmed"
  | "initialization-failed"
  | "migration-failed"
  | "configuration-changed-during-load"
  | "write-busy"
  | "write-not-committed"
  | "write-commit-uncertain";

export interface ConfigurationLoadReady<T> {
  status: "ready";
  configuration: T;
  source: ConfigurationLoadSource;
  /** True when a schema migration chain was applied and published. */
  migrated: boolean;
  /** The schema version the returned configuration was validated against. */
  schemaVersion: number;
  warnings: ConfigurationLoadDiagnostic[];
  /** Facts that currently block a normal `replace` of the primary file. */
  writeObstacles: ConfigurationWriteObstacle[];
}

export interface ConfigurationLoadRecovery {
  status: "recovery";
  code: ConfigurationLoadRecoveryCode;
  role?: ConfigurationFileRole | undefined;
  stage?: ConfigurationStorageStage | undefined;
  /** Set only for `migration-failed`; never carries exception text. */
  reason?: ConfigurationMigrationFailureReason | undefined;
  warnings: ConfigurationLoadDiagnostic[];
}

export type ConfigurationLoadResult<T = MiroliConfiguration> =
  ConfigurationLoadReady<T> | ConfigurationLoadRecovery;

export type ConfigurationSchemaValidator = (
  input: unknown,
) =>
  { success: true; value: unknown } | { success: false; issues?: ConfigurationValidationIssue[] };

export interface LoadConfigurationOptions {
  /**
   * Explicit first-launch permission (default false). Absence of files
   * alone never proves a new device: initialization also requires a
   * confirmed missing or empty data directory. Deciding when the real
   * startup passes this is MC-002E's job.
   */
  allowInitialization?: boolean | undefined;
  /** Factory for the initial configuration; defaults to the v2 factory. */
  createDefaultConfiguration?: (() => unknown) | undefined;
  /** Target schema version; defaults to the production v2. */
  targetSchemaVersion?: number | undefined;
  /**
   * Per-version validators, used unchanged for every schema check
   * (source, intermediate and final). Defaults to the v1 and v2
   * production validators.
   */
  validators?: Readonly<Record<number, ConfigurationSchemaValidator>> | undefined;
  /** Sequential steps: step N turns a validated vN document into vN+1. */
  migrations?: Readonly<Record<number, (document: unknown) => unknown>> | undefined;
}

const TEMP_NAME_PATTERN =
  /^\.miroli\.json(?:\.bak)?\.tmp-(?:primary|backup)-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ClassifiedFile =
  | { kind: "missing" }
  | { kind: "directory-missing" }
  | { kind: "damaged"; reason: "invalid-utf8" | "invalid-json" | "invalid"; bytes: Uint8Array }
  | { kind: "future"; version: number; bytes: Uint8Array }
  | { kind: "current"; value: unknown; bytes: Uint8Array }
  | { kind: "needs-migration"; version: number; rawValue: unknown; bytes: Uint8Array }
  | { kind: "unverifiable"; bytes: Uint8Array }
  | {
      kind: "blocked";
      reason: "symlink" | "not-regular-file" | "unavailable";
      stage: "stat" | "read";
      bytes?: undefined;
    };

interface MigrationOutcome {
  value: unknown;
  bytes: Uint8Array;
}

class MigrationFailure {
  readonly reason: ConfigurationMigrationFailureReason;
  constructor(reason: ConfigurationMigrationFailureReason) {
    this.reason = reason;
  }
}

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function schemaVersionOf(value: unknown): number | undefined {
  if (!isPlainObject(value)) return undefined;
  const version = value.schemaVersion;
  return typeof version === "number" && Number.isInteger(version) ? version : undefined;
}

function revisionOf(value: unknown): number | undefined {
  if (!isPlainObject(value)) return undefined;
  const revision = value.revision;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0
    ? revision
    : undefined;
}

class CloneFailure extends Error {}

/**
 * Lossless structural clone for validator/step isolation. Unlike a JSON
 * round-trip it preserves values exactly as parsed — in particular
 * non-finite numbers such as the `Infinity` produced by a `1e400`
 * literal stay non-finite, so validators still see (and reject) the
 * invalid value instead of a sanitized `null`. Plain objects and arrays
 * are cloned recursively (cycles are a CloneFailure); other objects are
 * passed by reference for the validator to judge (the v1 validator
 * rejects them without mutating).
 */
function deepCloneValue(value: unknown, ancestors: Set<object> = new Set()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) throw new CloneFailure("cyclic value");
  if (Array.isArray(value)) {
    ancestors.add(value);
    const out: unknown[] = new Array(value.length) as unknown[];
    for (let index = 0; index < value.length; index++) {
      if (Object.hasOwn(value, String(index))) {
        out[index] = deepCloneValue(value[index], ancestors);
      }
    }
    ancestors.delete(value);
    return out;
  }
  if (isPlainObject(value)) {
    ancestors.add(value);
    const out: { [key: string]: unknown } =
      Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        value: deepCloneValue(entry, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    ancestors.delete(value);
    return out;
  }
  return value;
}

/** Rejects values JSON serialization would silently alter (Infinity, undefined, …). */
function assertJsonSerializable(value: unknown, ancestors: Set<object> = new Set()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CloneFailure("non-finite number");
    return;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new CloneFailure("cyclic value");
    ancestors.add(value);
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, String(index))) throw new CloneFailure("sparse array");
      assertJsonSerializable(value[index], ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) throw new CloneFailure("cyclic value");
    ancestors.add(value);
    for (const entry of Object.values(value)) assertJsonSerializable(entry, ancestors);
    ancestors.delete(value);
    return;
  }
  throw new CloneFailure("not a JSON value");
}

function cloneForValidation(value: unknown): unknown {
  try {
    return deepCloneValue(value);
  } catch {
    throw new MigrationFailure("clone-failed");
  }
}

function serialize(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function damageStage(
  reason: "invalid-utf8" | "invalid-json" | "invalid",
): ConfigurationStorageStage {
  return reason === "invalid-utf8"
    ? "decode"
    : reason === "invalid-json"
      ? "parse-json"
      : "validate";
}

/**
 * Classifies one raw file for selection. A current-version document is
 * accepted only through its injected validator; older integer versions
 * are routed to the migration chain; future versions and blocked paths
 * (symlink, non-regular, unreadable) are Recovery-grade facts, never
 * silently replaced.
 */
function classify(
  raw: ConfigurationRawReadResult,
  targetSchemaVersion: number,
  validators: Readonly<Record<number, ConfigurationSchemaValidator>> | undefined,
): ClassifiedFile {
  if (raw.status === "missing") return { kind: "missing" };
  if (raw.status === "directory-missing") return { kind: "directory-missing" };
  if (raw.status === "invalid-utf8") {
    return { kind: "damaged", reason: "invalid-utf8", bytes: raw.bytes };
  }
  if (raw.status === "invalid-json") {
    return { kind: "damaged", reason: "invalid-json", bytes: raw.bytes };
  }
  if (raw.status === "error") {
    return { kind: "blocked", reason: raw.reason, stage: raw.stage };
  }
  const version = schemaVersionOf(raw.value);
  // MC-002A: a non-positive or non-integer schemaVersion is a format
  // violation (damaged), never a migration candidate. Only positive
  // integers below the target enter the migration chain.
  if (version === undefined || version <= 0) {
    return { kind: "damaged", reason: "invalid", bytes: raw.bytes };
  }
  if (version > targetSchemaVersion) {
    return { kind: "future", version, bytes: raw.bytes };
  }
  if (version < targetSchemaVersion) {
    return { kind: "needs-migration", version, rawValue: raw.value, bytes: raw.bytes };
  }
  const validator = validators?.[version];
  if (!validator) {
    // No validator for the current version: cannot trust the document,
    // and cannot prove it damaged either.
    return { kind: "unverifiable", bytes: raw.bytes };
  }
  let validated: ReturnType<ConfigurationSchemaValidator>;
  try {
    // MC-002C-R1 F1/F2: an explicit success=false is damage; an exception
    // (from the validator or the lossless clone) means the check could
    // not be completed — that is NEVER treated as damage, so a healthy
    // file is not archived and replaced because a validator failed.
    // parseConfiguration is non-mutating and bounds settings depth itself.
    // Recursing over the entire input first could exhaust the call stack.
    validated = validator(validator === parseConfiguration ? raw.value : deepCloneValue(raw.value));
  } catch {
    return { kind: "unverifiable", bytes: raw.bytes };
  }
  if (!validated.success) {
    return { kind: "damaged", reason: "invalid", bytes: raw.bytes };
  }
  return { kind: "current", value: validated.value, bytes: raw.bytes };
}

/**
 * Runs the injected sequential migration chain in memory: the source is
 * validated by its own version's validator, each step N -> N+1 receives
 * a fresh clone (inputs are never mutated), and every step's result
 * version and schema are checked before the next step. The revision is
 * increased by exactly one for the whole chain and the final document
 * is validated again; intermediate versions never reach the disk.
 */
function runMigrationChain(
  source: Extract<ClassifiedFile, { kind: "needs-migration" }>,
  sourceVersion: number,
  targetSchemaVersion: number,
  validators: Readonly<Record<number, ConfigurationSchemaValidator>> | undefined,
  steps: Readonly<Record<number, (document: unknown) => unknown>> | undefined,
): MigrationOutcome {
  const sourceValidator = validators?.[sourceVersion];
  if (!sourceValidator) throw new MigrationFailure("missing-validator");
  let validatedSource: ReturnType<ConfigurationSchemaValidator>;
  try {
    validatedSource = sourceValidator(cloneForValidation(source.rawValue));
  } catch (error) {
    if (error instanceof MigrationFailure) throw error;
    throw new MigrationFailure("validation-failed");
  }
  if (!validatedSource.success) throw new MigrationFailure("validation-failed");

  const sourceRevision = revisionOf(validatedSource.value);
  if (sourceRevision === undefined) throw new MigrationFailure("invalid-revision");
  if (sourceRevision >= Number.MAX_SAFE_INTEGER) {
    throw new MigrationFailure("revision-overflow");
  }

  let current: unknown = cloneForValidation(validatedSource.value);
  let version = sourceVersion;
  while (version < targetSchemaVersion) {
    const step = steps?.[version];
    if (!step) throw new MigrationFailure("missing-step");
    const nextValidator = validators?.[version + 1];
    if (!nextValidator) throw new MigrationFailure("missing-validator");
    const stepInput = cloneForValidation(current);
    let produced: unknown;
    try {
      produced = step(stepInput);
    } catch {
      throw new MigrationFailure("step-threw");
    }
    const producedClone = cloneForValidation(produced);
    if (schemaVersionOf(producedClone) !== version + 1) {
      throw new MigrationFailure("wrong-version");
    }
    let validated: ReturnType<ConfigurationSchemaValidator>;
    try {
      validated = nextValidator(cloneForValidation(producedClone));
    } catch (error) {
      if (error instanceof MigrationFailure) throw error;
      throw new MigrationFailure("validation-failed");
    }
    if (!validated.success) throw new MigrationFailure("validation-failed");
    current = cloneForValidation(validated.value);
    version += 1;
  }

  if (!isPlainObject(current)) throw new MigrationFailure("validation-failed");
  const finalDocument: { [key: string]: unknown } = {
    ...(current as { [key: string]: unknown }),
    revision: sourceRevision + 1,
  };
  const finalValidator = validators?.[targetSchemaVersion];
  if (!finalValidator) throw new MigrationFailure("missing-validator");
  let finalValidated: ReturnType<ConfigurationSchemaValidator>;
  try {
    finalValidated = finalValidator(cloneForValidation(finalDocument));
  } catch (error) {
    if (error instanceof MigrationFailure) throw error;
    throw new MigrationFailure("validation-failed");
  }
  if (!finalValidated.success) throw new MigrationFailure("validation-failed");
  if (revisionOf(finalValidated.value) !== sourceRevision + 1) {
    throw new MigrationFailure("validation-failed");
  }
  try {
    // Serialization must not silently alter the validated value
    // (e.g. Infinity -> null); a non-JSON final document is a failure.
    assertJsonSerializable(finalValidated.value);
  } catch {
    throw new MigrationFailure("validation-failed");
  }
  return { value: finalValidated.value, bytes: serialize(finalValidated.value) };
}

export async function loadConfiguration<T = MiroliConfiguration>(
  storage: ConfigurationStorage,
  options: LoadConfigurationOptions = {},
): Promise<ConfigurationLoadResult<T>> {
  const targetSchemaVersion = options.targetSchemaVersion ?? CONFIGURATION_SCHEMA_VERSION;
  const validators: Readonly<Record<number, ConfigurationSchemaValidator>> = options.validators ?? {
    1: parseConfigurationV1,
    [CONFIGURATION_SCHEMA_VERSION]: parseConfiguration,
  };
  const steps = options.migrations ?? { 1: migrateConfigurationV1toV2 };

  const inspection = await storage.inspectDataDirectory();
  const entries = inspection.status === "ok" ? inspection.entries : [];
  const remnantWarnings: ConfigurationLoadDiagnostic[] = entries.some((name) =>
    TEMP_NAME_PATTERN.test(name),
  )
    ? [{ code: "interrupted-write-remnants" }]
    : [];

  const recovery = (
    code: ConfigurationLoadRecoveryCode,
    extra: Partial<ConfigurationLoadRecovery> = {},
  ): ConfigurationLoadRecovery => ({
    status: "recovery",
    code,
    warnings: remnantWarnings,
    ...extra,
  });

  const mapPublishFailure = (
    result: ConfigurationPublishResult,
  ): ConfigurationLoadRecovery | undefined => {
    if (result.status === "saved") return undefined;
    if (result.status === "busy") return recovery("write-busy", { role: "primary" });
    if (result.status === "commit-uncertain") {
      return recovery("write-commit-uncertain", { role: result.role, stage: result.stage });
    }
    if (result.code === "ESTALE") {
      return recovery("configuration-changed-during-load", {
        role: result.role,
        stage: result.stage,
      });
    }
    return recovery("write-not-committed", { role: result.role, stage: result.stage });
  };

  const rawPrimary = await storage.readRawPrimary();
  const primary = classify(rawPrimary, targetSchemaVersion, validators);

  // Blocked or future primary: Recovery Mode, whatever the backup holds.
  if (primary.kind === "blocked") {
    const code =
      primary.reason === "symlink"
        ? "primary-symlink"
        : primary.reason === "not-regular-file"
          ? "primary-not-regular-file"
          : "primary-unavailable";
    return recovery(code, { role: "primary", stage: primary.stage });
  }
  if (primary.kind === "future") {
    return recovery("primary-unsupported-version", { role: "primary", stage: "validate" });
  }
  // MC-002C-R1 F1: a validator that cannot complete its check must never
  // be mistaken for damage — no archive, no replacement, no writes.
  if (primary.kind === "unverifiable") {
    return recovery("primary-validation-unverifiable", { role: "primary", stage: "validate" });
  }

  // Primary needs migration: never fall back to the backup around a
  // migration failure — that would silently resurrect older data.
  if (primary.kind === "needs-migration") {
    let outcome: MigrationOutcome;
    try {
      outcome = runMigrationChain(primary, primary.version, targetSchemaVersion, validators, steps);
    } catch (error) {
      if (error instanceof MigrationFailure) {
        return recovery("migration-failed", {
          role: "primary",
          reason: error.reason,
          stage: "validate",
        });
      }
      throw error;
    }
    const published = await storage.publishMigratedPrimary({
      candidateBytes: outcome.bytes,
      expectedPrimaryBytes: primary.bytes,
      targetSchemaVersion,
      validators,
    });
    const failure = mapPublishFailure(published);
    if (failure) return failure;
    return {
      status: "ready",
      configuration: outcome.value as T,
      source: "primary",
      migrated: true,
      schemaVersion: targetSchemaVersion,
      warnings: remnantWarnings,
      writeObstacles: [],
    };
  }

  if (primary.kind === "current") {
    const rawBackup = await storage.readRawBackup();
    const backup = classify(rawBackup, targetSchemaVersion, validators);
    const warnings: ConfigurationLoadDiagnostic[] = [...remnantWarnings];
    const writeObstacles: ConfigurationWriteObstacle[] = [];
    if (backup.kind === "damaged") {
      warnings.push({ code: "backup-damaged", role: "backup", stage: damageStage(backup.reason) });
    } else if (backup.kind === "unverifiable") {
      // Primary is verified and stays usable; the copy simply could not
      // be checked, which also blocks a normal replacement.
      warnings.push({ code: "backup-unverifiable", role: "backup", stage: "validate" });
      writeObstacles.push({ code: "backup-unverifiable", role: "backup", stage: "validate" });
    } else if (backup.kind === "future") {
      warnings.push({ code: "backup-unsupported-version", role: "backup", stage: "validate" });
      writeObstacles.push({
        code: "backup-unsupported-version",
        role: "backup",
        stage: "validate",
      });
    } else if (backup.kind === "blocked") {
      const code =
        backup.reason === "symlink"
          ? "backup-symlink"
          : backup.reason === "not-regular-file"
            ? "backup-not-regular-file"
            : "backup-unavailable";
      warnings.push({ code, role: "backup", stage: backup.stage });
      writeObstacles.push({ code, role: "backup", stage: backup.stage });
    }
    return {
      status: "ready",
      configuration: primary.value as T,
      source: "primary",
      migrated: false,
      schemaVersion: targetSchemaVersion,
      warnings,
      writeObstacles,
    };
  }

  // Primary is missing or damaged: the backup is the only way back.
  const rawBackup = await storage.readRawBackup();
  const backup = classify(rawBackup, targetSchemaVersion, validators);

  if (backup.kind === "future") {
    return recovery("backup-unsupported-version", { role: "backup", stage: "validate" });
  }
  if (backup.kind === "blocked") {
    const code =
      backup.reason === "symlink"
        ? "backup-symlink"
        : backup.reason === "not-regular-file"
          ? "backup-not-regular-file"
          : "backup-unavailable";
    return recovery(code, { role: "backup", stage: backup.stage });
  }
  // MC-002C-R1 F1: the only possible copy could not be verified — never
  // restore from it and never archive/replace anything based on it.
  if (backup.kind === "unverifiable") {
    return recovery("backup-validation-unverifiable", { role: "backup", stage: "validate" });
  }

  const primaryBytes: Uint8Array | null = primary.kind === "damaged" ? primary.bytes : null;

  const restore = async (
    migratedCandidateBytes: Uint8Array | undefined,
    configuration: unknown,
    migrated: boolean,
  ): Promise<ConfigurationLoadResult<T>> => {
    if (rawBackup.status !== "ok") {
      // Unreachable: `backup` current/needs-migration implies a parsed file.
      return recovery("backup-damaged-no-usable-backup", { role: "backup" });
    }
    const published = await storage.restoreFromBackup({
      expectedPrimaryBytes: primaryBytes,
      expectedBackupBytes: rawBackup.bytes,
      targetSchemaVersion,
      validators,
      ...(migratedCandidateBytes ? { migratedCandidateBytes } : {}),
    });
    const failure = mapPublishFailure(published);
    if (failure) return failure;
    return {
      status: "ready",
      configuration: configuration as T,
      source: "recovery",
      migrated,
      schemaVersion: targetSchemaVersion,
      warnings: remnantWarnings,
      writeObstacles: [],
    };
  };

  if (backup.kind === "current") {
    return restore(undefined, backup.value, false);
  }
  if (backup.kind === "needs-migration") {
    let outcome: MigrationOutcome;
    try {
      outcome = runMigrationChain(backup, backup.version, targetSchemaVersion, validators, steps);
    } catch (error) {
      if (error instanceof MigrationFailure) {
        return recovery("migration-failed", {
          role: "backup",
          reason: error.reason,
          stage: "validate",
        });
      }
      throw error;
    }
    return restore(outcome.bytes, outcome.value, true);
  }

  // No usable copy. First launch is the only remaining branch, and only
  // when both files (and the directory, if present) are cleanly absent.
  const bothAbsent =
    (primary.kind === "missing" || primary.kind === "directory-missing") &&
    (backup.kind === "missing" || backup.kind === "directory-missing");
  if (!bothAbsent) {
    if (primary.kind === "damaged") {
      return recovery("primary-damaged-no-usable-backup", {
        role: "primary",
        stage: damageStage(primary.reason),
      });
    }
    // Primary absent, backup damaged.
    const backupReason = backup.kind === "damaged" ? backup.reason : "invalid";
    return recovery("backup-damaged-no-usable-backup", {
      role: "backup",
      stage: damageStage(backupReason),
    });
  }

  if (!options.allowInitialization) {
    return recovery("initialization-not-allowed", { role: "primary", stage: "stat" });
  }
  // MC-002C-R1 F4 (auxiliary): the production factory creates schema v1;
  // initialization against any other target is unsupported and refused
  // before the factory is called or anything is written.
  if (targetSchemaVersion !== CONFIGURATION_SCHEMA_VERSION) {
    return recovery("initialization-failed", { role: "primary", stage: "validate" });
  }
  // Re-inspect at the decision point and reconcile BOTH inspections plus
  // the file reads of this attempt: initialization requires a confirmed
  // missing or empty directory. Any inspection error, any observed entry
  // (a trace of past writes or foreign data), or contradictory
  // observations refuse initialization without a write or factory call.
  // (A directory-listing error alone never blocks loading an already
  // verified primary — this strictness applies only to initialization.)
  const freshInspection = await storage.inspectDataDirectory();
  const inspectionError =
    inspection.status === "error"
      ? inspection
      : freshInspection.status === "error"
        ? freshInspection
        : undefined;
  if (inspectionError) {
    return recovery("initialization-unconfirmed", {
      role: "primary",
      stage: inspectionError.stage,
    });
  }
  const sawEntries =
    (inspection.status === "ok" && inspection.entries.length > 0) ||
    (freshInspection.status === "ok" && freshInspection.entries.length > 0);
  if (sawEntries) {
    return recovery("initialization-directory-not-empty", { role: "primary", stage: "stat" });
  }
  const confirmedMissing =
    inspection.status === "missing" &&
    freshInspection.status === "missing" &&
    primary.kind === "directory-missing" &&
    backup.kind === "directory-missing";
  const confirmedEmpty =
    inspection.status === "ok" &&
    freshInspection.status === "ok" &&
    primary.kind === "missing" &&
    backup.kind === "missing";
  if (!confirmedMissing && !confirmedEmpty) {
    return recovery("initialization-unconfirmed", { role: "primary", stage: "stat" });
  }

  const factory = options.createDefaultConfiguration ?? createDefaultConfigurationImpl;
  let initial: unknown;
  try {
    initial = factory();
  } catch {
    return recovery("initialization-failed", { role: "primary", stage: "validate" });
  }
  const created: ConfigurationWriteResult = await storage.createInitial(initial);
  if (created.status === "busy") return recovery("write-busy", { role: "primary" });
  if (created.status === "commit-uncertain") {
    return recovery("write-commit-uncertain", { role: created.role, stage: created.stage });
  }
  if (created.status === "not-committed") {
    return recovery("initialization-failed", { role: created.role, stage: created.stage });
  }
  return {
    status: "ready",
    configuration: created.value as unknown as T,
    source: "initialization",
    migrated: false,
    schemaVersion: targetSchemaVersion,
    warnings: remnantWarnings,
    writeObstacles: [],
  };
}
