import {
  WIDGET_HEALTH_DIAGNOSTIC_CODES,
  WIDGET_RUNTIME_DIAGNOSTIC_CODES,
  isWidgetHealthDiagnosticCode,
  isWidgetRuntimeDiagnosticCode,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";

const RUNTIME_CODES = [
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
] as const;

const HEALTH_CODES = [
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
] as const;

describe("widget diagnostic code dictionary (MC-003H2, D3)", () => {
  it("exports exactly the runtime and health code groups as frozen lists", () => {
    expect(WIDGET_RUNTIME_DIAGNOSTIC_CODES).toEqual(RUNTIME_CODES);
    expect(WIDGET_HEALTH_DIAGNOSTIC_CODES).toEqual(HEALTH_CODES);
    expect(Object.isFrozen(WIDGET_RUNTIME_DIAGNOSTIC_CODES)).toBe(true);
    expect(Object.isFrozen(WIDGET_HEALTH_DIAGNOSTIC_CODES)).toBe(true);
    // The groups are disjoint: a runtime code is never a health code.
    for (const code of RUNTIME_CODES) {
      expect(HEALTH_CODES).not.toContain(code);
      expect(isWidgetHealthDiagnosticCode(code)).toBe(false);
    }
    for (const code of HEALTH_CODES) {
      expect(RUNTIME_CODES).not.toContain(code);
      expect(isWidgetRuntimeDiagnosticCode(code)).toBe(false);
    }
  });

  it("accepts every listed code through its group guard", () => {
    for (const code of RUNTIME_CODES) expect(isWidgetRuntimeDiagnosticCode(code)).toBe(true);
    for (const code of HEALTH_CODES) expect(isWidgetHealthDiagnosticCode(code)).toBe(true);
  });

  it("rejects empty, prototype-like, unknown and non-string values", () => {
    const rejected: unknown[] = [
      "",
      "__proto__",
      "constructor",
      "toString",
      "widget-warning ",
      "WIDGET-WARNING",
      "data-stale\n",
      "secret-token-value",
      undefined,
      null,
      0,
      42,
      true,
      {},
      [],
      ["data-stale"],
      Symbol("data-stale"),
    ];
    for (const value of rejected) {
      expect(isWidgetRuntimeDiagnosticCode(value)).toBe(false);
      expect(isWidgetHealthDiagnosticCode(value)).toBe(false);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("exposes no mutable set that could widen the dictionary", () => {
    expect(() => {
      (WIDGET_HEALTH_DIAGNOSTIC_CODES as unknown as string[]).push("data-stale");
    }).toThrow(TypeError);
    expect(WIDGET_HEALTH_DIAGNOSTIC_CODES).toEqual(HEALTH_CODES);
  });
});
