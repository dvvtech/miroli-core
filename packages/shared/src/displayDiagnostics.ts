/**
 * Display widget diagnostics transport contract (MC-003H3, H-D7/D10).
 *
 * Pure, browser-safe types and parsers for the four Socket.IO messages
 * that carry the local H2 diagnostics records from a Display to the
 * Backend (`snapshot`/`changed`/`heartbeat`, Display -> Backend) and the
 * Backend's targeted `resync` request (Backend -> one Display). Every
 * message is exactly one plain object with an exhaustive field set; the
 * parsers validate `unknown` input, never throw, never mutate the input
 * and return independent copies. Pair checks against the page actually
 * sent to a concrete socket are the Backend's job, not the parser's.
 */

import {
  isWidgetHealthDiagnosticCode,
  isWidgetRuntimeDiagnosticCode,
  type WidgetHealthDiagnosticCode,
  type WidgetRuntimeDiagnosticCode,
} from "./widgets/diagnostics.js";

export type DisplayWidgetDiagnosticState = "loading" | "active" | "error" | "unavailable";
export type DisplayWidgetDiagnosticHealth = "ok" | "warning" | "error";

/** One H2 diagnostic record: exactly eight fields, absent values `null`. */
export interface DisplayWidgetDiagnostic {
  instanceId: string;
  type: string;
  state: DisplayWidgetDiagnosticState;
  health: DisplayWidgetDiagnosticHealth | null;
  code: WidgetRuntimeDiagnosticCode | WidgetHealthDiagnosticCode | null;
  retryAttempt: number | null;
  retryAt: string | null;
  stateChangedAt: string;
}

export interface DisplayDiagnosticsSnapshotMessage {
  streamId: string;
  displaySequence: number;
  diagnosticsSequence: number;
  widgets: DisplayWidgetDiagnostic[];
}

export interface DisplayDiagnosticsChangedMessage {
  streamId: string;
  displaySequence: number;
  diagnosticsSequence: number;
  upserted: DisplayWidgetDiagnostic[];
  removed: string[];
}

export interface DisplayDiagnosticsHeartbeatMessage {
  streamId: string;
  displaySequence: number;
  diagnosticsSequence: number;
}

export interface DisplayDiagnosticsResyncMessage {
  streamId: string;
  displaySequence: number;
}

export type DisplayDiagnosticsIssueCode =
  "missing_field" | "unknown_field" | "invalid_type" | "invalid_value" | "duplicate_id";

export interface DisplayDiagnosticsIssue {
  code: DisplayDiagnosticsIssueCode;
  path: string;
}

export type ParseDisplayDiagnosticsSnapshotResult =
  | { success: true; value: DisplayDiagnosticsSnapshotMessage }
  | { success: false; issues: DisplayDiagnosticsIssue[] };

export type ParseDisplayDiagnosticsChangedResult =
  | { success: true; value: DisplayDiagnosticsChangedMessage }
  | { success: false; issues: DisplayDiagnosticsIssue[] };

export type ParseDisplayDiagnosticsHeartbeatResult =
  | { success: true; value: DisplayDiagnosticsHeartbeatMessage }
  | { success: false; issues: DisplayDiagnosticsIssue[] };

export type ParseDisplayDiagnosticsResyncResult =
  | { success: true; value: DisplayDiagnosticsResyncMessage }
  | { success: false; issues: DisplayDiagnosticsIssue[] };

type RecordValue = { [key: string]: unknown };
type Issues = DisplayDiagnosticsIssue[];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECORD_FIELDS = [
  "instanceId",
  "type",
  "state",
  "health",
  "code",
  "retryAttempt",
  "retryAt",
  "stateChangedAt",
] as const;
const SNAPSHOT_FIELDS = ["streamId", "displaySequence", "diagnosticsSequence", "widgets"] as const;
const CHANGED_FIELDS = [
  "streamId",
  "displaySequence",
  "diagnosticsSequence",
  "upserted",
  "removed",
] as const;
const HEARTBEAT_FIELDS = ["streamId", "displaySequence", "diagnosticsSequence"] as const;
const RESYNC_FIELDS = ["streamId", "displaySequence"] as const;

const ERROR_CODES: ReadonlySet<string> = new Set([
  "widget-load-failed",
  "widget-mount-failed",
  "widget-update-failed",
  "widget-resize-failed",
  "widget-handler-failed",
]);
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "widget-type-unavailable",
  "widget-loader-unavailable",
  "widget-settings-version-mismatch",
  "widget-settings-invalid",
]);
const DIAGNOSTIC_STATES: ReadonlySet<string> = new Set([
  "loading",
  "active",
  "error",
  "unavailable",
]);

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

function issue(issues: Issues, code: DisplayDiagnosticsIssueCode, path: string): void {
  issues.push({ code, path });
}

function childPath(base: string, key: string): string {
  return base === "$" ? key : `${base}.${key}`;
}

function checkKeys(
  obj: RecordValue,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      issue(issues, "unknown_field", path);
    }
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) issue(issues, "missing_field", childPath(path, key));
  }
}

function asRecord(value: unknown, path: string, issues: Issues): RecordValue | undefined {
  if (!isPlainObject(value)) {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  return value;
}

function asString(value: unknown, path: string, issues: Issues): string | undefined {
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  return value;
}

function asUuid(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  if (!UUID_PATTERN.test(str)) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return str.toLowerCase();
}

function asPositiveSafeInt(value: unknown, path: string, issues: Issues): number | undefined {
  if (typeof value !== "number") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return value;
}

/** Canonical UTC ISO 8601 exactly as `Date.toISOString()` renders it. */
function asCanonicalUtc(value: unknown, path: string, issues: Issues): string | undefined {
  const str = asString(value, path, issues);
  if (str === undefined) return undefined;
  const time = Date.parse(str);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== str) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return str;
}

function parseRecord(
  value: unknown,
  path: string,
  issues: Issues,
  seen: Set<string>,
): DisplayWidgetDiagnostic | undefined {
  const obj = asRecord(value, path, issues);
  if (obj === undefined) return undefined;
  const before = issues.length;
  checkKeys(obj, RECORD_FIELDS, RECORD_FIELDS, path, issues);
  const field = (key: string): unknown => obj[key];

  let instanceId: string | undefined;
  if (hasOwn(obj, "instanceId")) {
    const parsed = asUuid(field("instanceId"), childPath(path, "instanceId"), issues);
    if (parsed !== undefined) {
      if (seen.has(parsed)) issue(issues, "duplicate_id", childPath(path, "instanceId"));
      else {
        seen.add(parsed);
        instanceId = parsed;
      }
    }
  }

  let type: string | undefined;
  if (hasOwn(obj, "type")) {
    const str = asString(field("type"), childPath(path, "type"), issues);
    if (str !== undefined) {
      if (str.trim() === "") issue(issues, "invalid_value", childPath(path, "type"));
      else type = str;
    }
  }

  let state: DisplayWidgetDiagnosticState | undefined;
  if (hasOwn(obj, "state")) {
    const str = asString(field("state"), childPath(path, "state"), issues);
    if (str !== undefined) {
      if (DIAGNOSTIC_STATES.has(str)) state = str as DisplayWidgetDiagnosticState;
      else issue(issues, "invalid_value", childPath(path, "state"));
    }
  }

  // Retry pair: both null, or attempt 1-3 together with a canonical time.
  let retryAttempt: number | null | undefined;
  let retryAt: string | null | undefined;
  if (hasOwn(obj, "retryAttempt")) {
    const raw = field("retryAttempt");
    if (raw === null) retryAttempt = null;
    else if (typeof raw !== "number")
      issue(issues, "invalid_type", childPath(path, "retryAttempt"));
    else if (!Number.isSafeInteger(raw) || raw < 1 || raw > 3)
      issue(issues, "invalid_value", childPath(path, "retryAttempt"));
    else retryAttempt = raw;
  }
  if (hasOwn(obj, "retryAt")) {
    const raw = field("retryAt");
    if (raw === null) retryAt = null;
    else retryAt = asCanonicalUtc(raw, childPath(path, "retryAt"), issues);
  }
  const retryPath = childPath(path, "retryAttempt");
  if (retryAttempt !== undefined && retryAt !== undefined) {
    if ((retryAttempt === null) !== (retryAt === null)) {
      issue(issues, "invalid_value", retryPath);
    }
  }

  let health: DisplayWidgetDiagnosticHealth | null | undefined;
  let code: DisplayWidgetDiagnostic["code"] | undefined;
  if (hasOwn(obj, "health")) {
    const raw = field("health");
    if (raw === null) health = null;
    else if (raw === "ok" || raw === "warning" || raw === "error") health = raw;
    else if (typeof raw !== "string") issue(issues, "invalid_type", childPath(path, "health"));
    else issue(issues, "invalid_value", childPath(path, "health"));
  }
  if (hasOwn(obj, "code")) {
    const raw = field("code");
    if (raw === null) code = null;
    else if (typeof raw !== "string") issue(issues, "invalid_type", childPath(path, "code"));
    else if (isWidgetRuntimeDiagnosticCode(raw) || isWidgetHealthDiagnosticCode(raw)) code = raw;
    else issue(issues, "invalid_value", childPath(path, "code"));
  }

  // State/health/code/retry category matrix (H-D10). Technical lifecycle
  // states never reach the parser because `state` above already rejects
  // them; `widget-destroy-failed` is log-only and belongs to no category.
  if (state !== undefined && health !== undefined && code !== undefined) {
    const noRetry = retryAttempt === null && retryAt === null;
    let ok = true;
    if (state === "loading") {
      ok = health === null && code === null && noRetry;
    } else if (state === "active") {
      ok =
        noRetry &&
        ((health === "ok" && code === null) ||
          ((health === "warning" || health === "error") &&
            code !== null &&
            isWidgetHealthDiagnosticCode(code)));
    } else if (state === "error") {
      ok = health === null && code !== null && ERROR_CODES.has(code);
    } else {
      ok = health === null && code !== null && UNAVAILABLE_CODES.has(code) && noRetry;
    }
    if (!ok) issue(issues, "invalid_value", path);
  }

  const stateChangedAt = hasOwn(obj, "stateChangedAt")
    ? asCanonicalUtc(field("stateChangedAt"), childPath(path, "stateChangedAt"), issues)
    : undefined;

  if (
    issues.length !== before ||
    instanceId === undefined ||
    type === undefined ||
    state === undefined ||
    health === undefined ||
    code === undefined ||
    retryAttempt === undefined ||
    retryAt === undefined ||
    stateChangedAt === undefined
  ) {
    return undefined;
  }
  return {
    instanceId,
    type,
    state,
    health,
    code,
    retryAttempt,
    retryAt,
    stateChangedAt,
  };
}

function parseRecords(
  value: unknown,
  path: string,
  issues: Issues,
): DisplayWidgetDiagnostic[] | undefined {
  if (!Array.isArray(value)) {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  const seen = new Set<string>();
  const out: DisplayWidgetDiagnostic[] = [];
  let ok = true;
  const length = value.length;
  for (let i = 0; i < length; i++) {
    const itemPath = `${path}[${i}]`;
    if (!hasOwn(value, String(i))) {
      issue(issues, "invalid_value", itemPath);
      ok = false;
      break;
    }
    const record = parseRecord(value[i], itemPath, issues, seen);
    if (record === undefined) ok = false;
    else out.push(record);
  }
  return ok ? out : undefined;
}

function parseUuidList(value: unknown, path: string, issues: Issues): string[] | undefined {
  if (!Array.isArray(value)) {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  let ok = true;
  const length = value.length;
  for (let i = 0; i < length; i++) {
    const itemPath = `${path}[${i}]`;
    if (!hasOwn(value, String(i))) {
      issue(issues, "invalid_value", itemPath);
      ok = false;
      break;
    }
    const parsed = asUuid(value[i], itemPath, issues);
    if (parsed === undefined) ok = false;
    else if (seen.has(parsed)) {
      issue(issues, "duplicate_id", itemPath);
      ok = false;
    } else {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return ok ? out : undefined;
}

interface PairFields {
  streamId: string;
  displaySequence: number;
  diagnosticsSequence?: number;
}

function parsePair(
  obj: RecordValue,
  fields: readonly string[],
  withDiagnostics: boolean,
  issues: Issues,
): PairFields | undefined {
  checkKeys(obj, fields, fields, "$", issues);
  const streamId = hasOwn(obj, "streamId") ? asUuid(obj.streamId, "streamId", issues) : undefined;
  const displaySequence = hasOwn(obj, "displaySequence")
    ? asPositiveSafeInt(obj.displaySequence, "displaySequence", issues)
    : undefined;
  const diagnosticsSequence = withDiagnostics
    ? hasOwn(obj, "diagnosticsSequence")
      ? asPositiveSafeInt(obj.diagnosticsSequence, "diagnosticsSequence", issues)
      : undefined
    : undefined;
  if (streamId === undefined || displaySequence === undefined || issues.length > 0) {
    return undefined;
  }
  if (!withDiagnostics) return { streamId, displaySequence };
  if (diagnosticsSequence === undefined) return undefined;
  return { streamId, displaySequence, diagnosticsSequence };
}

function fail(issues: Issues): { success: false; issues: DisplayDiagnosticsIssue[] } {
  return {
    success: false,
    issues: issues.length > 0 ? issues : [{ code: "invalid_value", path: "$" }],
  };
}

function parseSnapshot(input: unknown): ParseDisplayDiagnosticsSnapshotResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  const pair = parsePair(input, SNAPSHOT_FIELDS, true, issues);
  let widgets: DisplayWidgetDiagnostic[] | undefined;
  if (hasOwn(input, "widgets")) widgets = parseRecords(input.widgets, "widgets", issues);
  if (pair === undefined || widgets === undefined || issues.length > 0) return fail(issues);
  return {
    success: true,
    value: {
      streamId: pair.streamId,
      displaySequence: pair.displaySequence,
      diagnosticsSequence: pair.diagnosticsSequence as number,
      widgets,
    },
  };
}

function parseChanged(input: unknown): ParseDisplayDiagnosticsChangedResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  const pair = parsePair(input, CHANGED_FIELDS, true, issues);
  const upserted = hasOwn(input, "upserted")
    ? parseRecords(input.upserted, "upserted", issues)
    : undefined;
  const removed = hasOwn(input, "removed")
    ? parseUuidList(input.removed, "removed", issues)
    : undefined;
  if (upserted !== undefined && removed !== undefined) {
    if (upserted.length === 0 && removed.length === 0) {
      issue(issues, "invalid_value", "$");
    } else {
      const upsertedIds = new Set(upserted.map((record) => record.instanceId));
      if (removed.some((id) => upsertedIds.has(id))) issue(issues, "invalid_value", "removed");
    }
  }
  if (pair === undefined || upserted === undefined || removed === undefined || issues.length > 0) {
    return fail(issues);
  }
  return {
    success: true,
    value: {
      streamId: pair.streamId,
      displaySequence: pair.displaySequence,
      diagnosticsSequence: pair.diagnosticsSequence as number,
      upserted,
      removed,
    },
  };
}

function parseHeartbeat(input: unknown): ParseDisplayDiagnosticsHeartbeatResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  const pair = parsePair(input, HEARTBEAT_FIELDS, true, issues);
  if (pair === undefined || issues.length > 0) return fail(issues);
  return {
    success: true,
    value: {
      streamId: pair.streamId,
      displaySequence: pair.displaySequence,
      diagnosticsSequence: pair.diagnosticsSequence as number,
    },
  };
}

function parseResync(input: unknown): ParseDisplayDiagnosticsResyncResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  const pair = parsePair(input, RESYNC_FIELDS, false, issues);
  if (pair === undefined || issues.length > 0) return fail(issues);
  return {
    success: true,
    value: { streamId: pair.streamId, displaySequence: pair.displaySequence },
  };
}

/** Parses a `display:diagnostics:snapshot` payload; never throws. */
export function parseDisplayDiagnosticsSnapshot(
  input: unknown,
): ParseDisplayDiagnosticsSnapshotResult {
  try {
    return parseSnapshot(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:diagnostics:changed` payload; never throws. */
export function parseDisplayDiagnosticsChanged(
  input: unknown,
): ParseDisplayDiagnosticsChangedResult {
  try {
    return parseChanged(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:diagnostics:heartbeat` payload; never throws. */
export function parseDisplayDiagnosticsHeartbeat(
  input: unknown,
): ParseDisplayDiagnosticsHeartbeatResult {
  try {
    return parseHeartbeat(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:diagnostics:resync` payload; never throws. */
export function parseDisplayDiagnosticsResync(input: unknown): ParseDisplayDiagnosticsResyncResult {
  try {
    return parseResync(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Independent plain copy of one diagnostic record (all fields are scalars). */
export function cloneDisplayWidgetDiagnostic(
  record: DisplayWidgetDiagnostic,
): DisplayWidgetDiagnostic {
  return {
    instanceId: record.instanceId,
    type: record.type,
    state: record.state,
    health: record.health,
    code: record.code,
    retryAttempt: record.retryAttempt,
    retryAt: record.retryAt,
    stateChangedAt: record.stateChangedAt,
  };
}
