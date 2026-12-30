/**
 * Manual widget-restart transport contract (MC-003H4, H-D15–D18).
 *
 * Pure, browser-safe types and parsers for the four Socket.IO messages of
 * one targeted restart over the existing Display socket: `offer`
 * (Backend -> Display, no Runtime side effects), `confirm` (Display ->
 * Backend, asking for permission after local checks), `decision`
 * (Backend -> the one Display, allow once or refuse with a safe reason)
 * and `result` (Display -> Backend, `started` only after an allowed
 * decision actually began a new generation, or `rejected` with a safe
 * reason). Every message is exactly one plain object carrying the same
 * correlation (`commandSequence`, `streamId`, `displaySequence`,
 * `instanceId`); the parsers validate `unknown` input, never throw,
 * never mutate the input and return independent copies. Pair/target
 * checks against a concrete socket are the endpoints' jobs, not the
 * parser's. Settings, DOM, user data and exception text never appear.
 */

export type DisplayRestartRejectReason =
  | "stale-state"
  | "diagnostics-not-ready"
  | "instance-not-visible"
  | "instance-not-found"
  | "unsupported-state"
  | "expired"
  | "command-conflict"
  | "restart-unavailable"
  | "restart-failed";

export interface DisplayRestartCorrelation {
  commandSequence: number;
  streamId: string;
  displaySequence: number;
  instanceId: string;
}

export type DisplayRestartOfferMessage = DisplayRestartCorrelation;

export type DisplayRestartConfirmMessage = DisplayRestartCorrelation;

export interface DisplayRestartDecisionMessage extends DisplayRestartCorrelation {
  decision: "allowed" | "rejected";
  reason: DisplayRestartRejectReason | null;
}

export interface DisplayRestartResultMessage extends DisplayRestartCorrelation {
  outcome: "started" | "rejected";
  reason: DisplayRestartRejectReason | null;
}

export type DisplayRestartIssueCode =
  "missing_field" | "unknown_field" | "invalid_type" | "invalid_value";

export interface DisplayRestartIssue {
  code: DisplayRestartIssueCode;
  path: string;
}

export type ParseDisplayRestartOfferResult =
  | { success: true; value: DisplayRestartOfferMessage }
  | { success: false; issues: DisplayRestartIssue[] };

export type ParseDisplayRestartConfirmResult =
  | { success: true; value: DisplayRestartConfirmMessage }
  | { success: false; issues: DisplayRestartIssue[] };

export type ParseDisplayRestartDecisionResult =
  | { success: true; value: DisplayRestartDecisionMessage }
  | { success: false; issues: DisplayRestartIssue[] };

export type ParseDisplayRestartResultResult =
  | { success: true; value: DisplayRestartResultMessage }
  | { success: false; issues: DisplayRestartIssue[] };

type RecordValue = { [key: string]: unknown };
type Issues = DisplayRestartIssue[];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORRELATION_FIELDS = [
  "commandSequence",
  "streamId",
  "displaySequence",
  "instanceId",
] as const;
const DECISION_FIELDS = [...CORRELATION_FIELDS, "decision", "reason"] as const;
const RESULT_FIELDS = [...CORRELATION_FIELDS, "outcome", "reason"] as const;

const REJECT_REASONS: ReadonlySet<string> = new Set<DisplayRestartRejectReason>([
  "stale-state",
  "diagnostics-not-ready",
  "instance-not-visible",
  "instance-not-found",
  "unsupported-state",
  "expired",
  "command-conflict",
  "restart-unavailable",
  "restart-failed",
]);

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

function issue(issues: Issues, code: DisplayRestartIssueCode, path: string): void {
  issues.push({ code, path });
}

function childPath(base: string, key: string): string {
  return base === "$" ? key : `${base}.${key}`;
}

function checkKeys(
  obj: RecordValue,
  allowed: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      issue(issues, "unknown_field", path);
    }
  }
  for (const key of allowed) {
    if (!hasOwn(obj, key)) issue(issues, "missing_field", childPath(path, key));
  }
}

function asUuid(value: unknown, path: string, issues: Issues): string | undefined {
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!UUID_PATTERN.test(value)) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return value.toLowerCase();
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

function asReason(
  value: unknown,
  path: string,
  issues: Issues,
): DisplayRestartRejectReason | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") {
    issue(issues, "invalid_type", path);
    return undefined;
  }
  if (!REJECT_REASONS.has(value)) {
    issue(issues, "invalid_value", path);
    return undefined;
  }
  return value as DisplayRestartRejectReason;
}

/** Correlation fields shared by all four messages; undefined on any issue. */
function parseCorrelation(obj: RecordValue, issues: Issues): DisplayRestartCorrelation | undefined {
  const commandSequence = hasOwn(obj, "commandSequence")
    ? asPositiveSafeInt(obj.commandSequence, "commandSequence", issues)
    : undefined;
  const streamId = hasOwn(obj, "streamId") ? asUuid(obj.streamId, "streamId", issues) : undefined;
  const displaySequence = hasOwn(obj, "displaySequence")
    ? asPositiveSafeInt(obj.displaySequence, "displaySequence", issues)
    : undefined;
  const instanceId = hasOwn(obj, "instanceId")
    ? asUuid(obj.instanceId, "instanceId", issues)
    : undefined;
  if (
    commandSequence === undefined ||
    streamId === undefined ||
    displaySequence === undefined ||
    instanceId === undefined
  ) {
    return undefined;
  }
  return { commandSequence, streamId, displaySequence, instanceId };
}

function fail(issues: Issues): { success: false; issues: DisplayRestartIssue[] } {
  return {
    success: false,
    issues: issues.length > 0 ? issues : [{ code: "invalid_value", path: "$" }],
  };
}

function parseOffer(input: unknown): ParseDisplayRestartOfferResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  checkKeys(input, CORRELATION_FIELDS, "$", issues);
  const correlation = parseCorrelation(input, issues);
  if (correlation === undefined || issues.length > 0) return fail(issues);
  return { success: true, value: { ...correlation } };
}

function parseDecision(input: unknown): ParseDisplayRestartDecisionResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  checkKeys(input, DECISION_FIELDS, "$", issues);
  const correlation = parseCorrelation(input, issues);
  let decision: "allowed" | "rejected" | undefined;
  if (hasOwn(input, "decision")) {
    const raw = input.decision;
    if (raw === "allowed" || raw === "rejected") decision = raw;
    else if (typeof raw !== "string") issue(issues, "invalid_type", "decision");
    else issue(issues, "invalid_value", "decision");
  }
  const reason = hasOwn(input, "reason") ? asReason(input.reason, "reason", issues) : undefined;
  // Exact combination: allowed carries no reason, rejected must name one.
  if (decision !== undefined && reason !== undefined) {
    if ((decision === "allowed") !== (reason === null)) issue(issues, "invalid_value", "reason");
  }
  if (
    correlation === undefined ||
    decision === undefined ||
    reason === undefined ||
    issues.length > 0
  ) {
    return fail(issues);
  }
  return { success: true, value: { ...correlation, decision, reason } };
}

function parseResult(input: unknown): ParseDisplayRestartResultResult {
  const issues: Issues = [];
  if (!isPlainObject(input)) {
    issue(issues, "invalid_type", "$");
    return fail(issues);
  }
  checkKeys(input, RESULT_FIELDS, "$", issues);
  const correlation = parseCorrelation(input, issues);
  let outcome: "started" | "rejected" | undefined;
  if (hasOwn(input, "outcome")) {
    const raw = input.outcome;
    if (raw === "started" || raw === "rejected") outcome = raw;
    else if (typeof raw !== "string") issue(issues, "invalid_type", "outcome");
    else issue(issues, "invalid_value", "outcome");
  }
  const reason = hasOwn(input, "reason") ? asReason(input.reason, "reason", issues) : undefined;
  // Exact combination: started carries no reason, rejected must name one.
  if (outcome !== undefined && reason !== undefined) {
    if ((outcome === "started") !== (reason === null)) issue(issues, "invalid_value", "reason");
  }
  if (
    correlation === undefined ||
    outcome === undefined ||
    reason === undefined ||
    issues.length > 0
  ) {
    return fail(issues);
  }
  return { success: true, value: { ...correlation, outcome, reason } };
}

/** Parses a `display:restart:offer` payload; never throws. */
export function parseDisplayRestartOffer(input: unknown): ParseDisplayRestartOfferResult {
  try {
    return parseOffer(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:restart:confirm` payload; never throws. */
export function parseDisplayRestartConfirm(input: unknown): ParseDisplayRestartConfirmResult {
  try {
    return parseOffer(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:restart:decision` payload; never throws. */
export function parseDisplayRestartDecision(input: unknown): ParseDisplayRestartDecisionResult {
  try {
    return parseDecision(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** Parses a `display:restart:result` payload; never throws. */
export function parseDisplayRestartResult(input: unknown): ParseDisplayRestartResultResult {
  try {
    return parseResult(input);
  } catch {
    return fail([{ code: "invalid_value", path: "$" }]);
  }
}

/** True when one value is a safe restart reject reason. */
export function isDisplayRestartRejectReason(value: unknown): value is DisplayRestartRejectReason {
  return typeof value === "string" && REJECT_REASONS.has(value);
}
