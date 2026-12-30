/**
 * Central dictionary of safe widget diagnostic codes (MC-003H2, D3/D5).
 *
 * Two separate groups, exported through `@miroli/shared`:
 *
 * - runtime codes, produced only by the Display Runtime itself;
 * - health codes, that a widget may pass to `health.setWarning/setError`.
 *
 * The lists are frozen tuples: the source of truth is a single set of literal
 * values, and no consumer can widen it from outside. Guards accept `unknown`
 * and match exact strings only, so prototype names (`__proto__`,
 * `constructor`), empty strings and non-strings never qualify. This module is
 * pure and browser-safe: no DOM, Node.js or Display code.
 */

/** Codes formed only by the Widget Runtime itself. */
export const WIDGET_RUNTIME_DIAGNOSTIC_CODES = Object.freeze([
  "widget-type-unavailable",
  "widget-loader-unavailable",
  "widget-settings-version-mismatch",
  "widget-settings-invalid",
  "widget-load-failed",
  "widget-mount-failed",
  "widget-update-failed",
  "widget-resize-failed",
  "widget-handler-failed",
  "widget-destroy-failed",
] as const);

export type WidgetRuntimeDiagnosticCode = (typeof WIDGET_RUNTIME_DIAGNOSTIC_CODES)[number];

/** Health codes a widget may report through `health.setWarning/setError`. */
export const WIDGET_HEALTH_DIAGNOSTIC_CODES = Object.freeze([
  "data-stale",
  "data-unavailable",
  "data-invalid",
  "service-unavailable",
  "request-timeout",
  "rate-limited",
  "authentication-required",
  "access-denied",
  "widget-warning",
  "widget-error",
] as const);

export type WidgetHealthDiagnosticCode = (typeof WIDGET_HEALTH_DIAGNOSTIC_CODES)[number];

const RUNTIME_CODE_SET: ReadonlySet<string> = new Set(WIDGET_RUNTIME_DIAGNOSTIC_CODES);
const HEALTH_CODE_SET: ReadonlySet<string> = new Set(WIDGET_HEALTH_DIAGNOSTIC_CODES);

export function isWidgetRuntimeDiagnosticCode(
  value: unknown,
): value is WidgetRuntimeDiagnosticCode {
  return typeof value === "string" && RUNTIME_CODE_SET.has(value);
}

export function isWidgetHealthDiagnosticCode(value: unknown): value is WidgetHealthDiagnosticCode {
  return typeof value === "string" && HEALTH_CODE_SET.has(value);
}
