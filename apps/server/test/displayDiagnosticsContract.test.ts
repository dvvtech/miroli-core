import {
  parseDisplayDiagnosticsChanged,
  parseDisplayDiagnosticsHeartbeat,
  parseDisplayDiagnosticsResync,
  parseDisplayDiagnosticsSnapshot,
  type DisplayWidgetDiagnostic,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";

const STREAM = "11111111-1111-4111-8111-111111111111";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const W2 = "c07ad522-7a8a-4043-829d-e40c4e6d2235";
const AT = "2026-01-15T10:00:05.000Z";
const RETRY_AT = "2026-01-15T10:00:35.000Z";

function record(overrides: Record<string, unknown> = {}): DisplayWidgetDiagnostic {
  return {
    instanceId: W1,
    type: "miroli.clock",
    state: "active",
    health: "ok",
    code: null,
    retryAttempt: null,
    retryAt: null,
    stateChangedAt: AT,
    ...overrides,
  } as DisplayWidgetDiagnostic;
}

function snapshot(overrides: Record<string, unknown> = {}): unknown {
  return {
    streamId: STREAM,
    displaySequence: 3,
    diagnosticsSequence: 1,
    widgets: [record()],
    ...overrides,
  };
}

describe("MC-003H3 diagnostics contract parsers", () => {
  it("accepts every H2 state category with its exact field combination", () => {
    const accepted: DisplayWidgetDiagnostic[] = [
      record({ state: "loading", health: null }),
      record(),
      record({ health: "warning", code: "data-stale" }),
      record({ health: "error", code: "widget-error" }),
      record({ state: "error", health: null, code: "widget-load-failed" }),
      record({
        state: "error",
        health: null,
        code: "widget-handler-failed",
        retryAttempt: 2,
        retryAt: RETRY_AT,
      }),
      record({ state: "unavailable", health: null, code: "widget-type-unavailable" }),
      record({ state: "unavailable", health: null, code: "widget-settings-invalid" }),
    ];
    for (const item of accepted) {
      const parsed = parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [item] }));
      expect(parsed.success, JSON.stringify(item)).toBe(true);
    }
    // Empty page snapshot is valid.
    expect(parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [] })).success).toBe(true);
  });

  it("rejects mixed categories, retry-pair violations and technical states", () => {
    const rejected: DisplayWidgetDiagnostic[] = [
      record({ state: "loading", health: "ok" }),
      record({ state: "loading", code: "data-stale" }),
      record({ code: "data-stale" }), // active+ok with a health code
      record({ health: "warning", code: null }),
      record({ health: "warning", code: "widget-load-failed" }), // runtime code as health
      record({ state: "error", health: null, code: "data-stale" }),
      record({ state: "error", health: null, code: "widget-destroy-failed" }), // log-only
      record({ state: "error", health: null, code: "widget-type-unavailable" }),
      record({ state: "unavailable", health: null, code: "widget-mount-failed" }),
      record({ state: "error", health: null, code: "widget-load-failed", retryAttempt: 1 }),
      record({ state: "error", health: null, code: "widget-load-failed", retryAt: RETRY_AT }),
      record({
        state: "error",
        health: null,
        code: "widget-load-failed",
        retryAttempt: 4,
        retryAt: RETRY_AT,
      }),
      record({
        state: "error",
        health: null,
        code: "widget-load-failed",
        retryAttempt: 0,
        retryAt: RETRY_AT,
      }),
      record({ state: "loading", health: null, retryAttempt: 1, retryAt: RETRY_AT }),
      record({ state: "idle", health: null }),
      record({ state: "mounting", health: null }),
      record({ state: "destroying", health: null }),
      record({ health: "fine" }),
      record({ code: "no-such-code" }),
    ];
    for (const item of rejected) {
      expect(
        parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [item] })).success,
        JSON.stringify(item),
      ).toBe(false);
    }
  });

  it("rejects extra/missing fields, non-canonical dates and bad identifiers", () => {
    expect(parseDisplayDiagnosticsSnapshot({ ...(snapshot() as object), extra: 1 }).success).toBe(
      false,
    );
    const missing = snapshot() as Record<string, unknown>;
    delete missing.widgets;
    expect(parseDisplayDiagnosticsSnapshot(missing).success).toBe(false);
    const noField = record() as unknown as Record<string, unknown>;
    delete noField.retryAt;
    expect(parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [noField] })).success).toBe(false);
    expect(
      parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [{ ...record(), extra: null }] }))
        .success,
    ).toBe(false);
    for (const badDate of [
      "2026-01-15T10:00:05Z", // missing milliseconds
      "2026-01-15 10:00:05.000Z",
      "2026-02-30T10:00:05.000Z", // impossible date normalizes away
      "2026-01-15T25:00:05.000Z",
      "not-a-date",
      "",
    ]) {
      expect(
        parseDisplayDiagnosticsSnapshot(
          snapshot({ widgets: [record({ stateChangedAt: badDate })] }),
        ).success,
        badDate,
      ).toBe(false);
    }
    for (const badId of ["", "clock", W1.toUpperCase().replace("C", "Z"), 42, null]) {
      expect(
        parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [record({ instanceId: badId })] }))
          .success,
      ).toBe(false);
      expect(parseDisplayDiagnosticsSnapshot(snapshot({ streamId: badId })).success).toBe(false);
    }
    expect(
      parseDisplayDiagnosticsSnapshot(snapshot({ widgets: [record({ type: "  " })] })).success,
    ).toBe(false);
  });

  it("rejects fractional, zero, negative and unsafe sequence numbers", () => {
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1", null]) {
      expect(
        parseDisplayDiagnosticsSnapshot(snapshot({ displaySequence: bad })).success,
        String(bad),
      ).toBe(false);
      expect(
        parseDisplayDiagnosticsSnapshot(snapshot({ diagnosticsSequence: bad })).success,
        String(bad),
      ).toBe(false);
    }
    expect(
      parseDisplayDiagnosticsSnapshot(snapshot({ diagnosticsSequence: Number.MAX_SAFE_INTEGER }))
        .success,
    ).toBe(true);
  });

  it("validates changed packages: duplicates, overlap, both-empty and bad removed ids", () => {
    const base = {
      streamId: STREAM,
      displaySequence: 3,
      diagnosticsSequence: 2,
      upserted: [record({ instanceId: W2 })],
      removed: [W1],
    };
    expect(parseDisplayDiagnosticsChanged(base).success).toBe(true);
    expect(parseDisplayDiagnosticsChanged({ ...base, upserted: [], removed: [] }).success).toBe(
      false,
    );
    expect(
      parseDisplayDiagnosticsChanged({ ...base, upserted: [record(), record()] }).success,
    ).toBe(false);
    expect(
      parseDisplayDiagnosticsChanged({ ...base, removed: [W2] }).success, // overlaps upserted
    ).toBe(false);
    expect(
      parseDisplayDiagnosticsChanged({ ...base, removed: [W1, W1.toUpperCase()] }).success,
    ).toBe(false);
    expect(parseDisplayDiagnosticsChanged({ ...base, removed: ["nope"] }).success).toBe(false);
    expect(parseDisplayDiagnosticsChanged({ ...base, removed: "x" }).success).toBe(false);
    expect(parseDisplayDiagnosticsChanged({ ...base, ack: true }).success).toBe(false);
  });

  it("validates heartbeat and resync shapes exactly", () => {
    const heartbeat = { streamId: STREAM, displaySequence: 3, diagnosticsSequence: 2 };
    expect(parseDisplayDiagnosticsHeartbeat(heartbeat).success).toBe(true);
    expect(parseDisplayDiagnosticsHeartbeat({ ...heartbeat, widgets: [] }).success).toBe(false);
    expect(parseDisplayDiagnosticsHeartbeat({ streamId: STREAM, displaySequence: 3 }).success).toBe(
      false,
    );
    const resync = { streamId: STREAM, displaySequence: 3 };
    expect(parseDisplayDiagnosticsResync(resync).success).toBe(true);
    expect(parseDisplayDiagnosticsResync({ ...resync, diagnosticsSequence: 1 }).success).toBe(
      false,
    );
    for (const garbage of [null, undefined, 42, "x", [], [heartbeat]]) {
      expect(parseDisplayDiagnosticsHeartbeat(garbage).success).toBe(false);
      expect(parseDisplayDiagnosticsResync(garbage).success).toBe(false);
      expect(parseDisplayDiagnosticsSnapshot(garbage).success).toBe(false);
      expect(parseDisplayDiagnosticsChanged(garbage).success).toBe(false);
    }
  });

  it("normalizes UUID case and returns independent copies without leaking input references", () => {
    const input = snapshot({
      widgets: [record({ instanceId: W1.toUpperCase() })],
    }) as { widgets: DisplayWidgetDiagnostic[]; streamId: string };
    const parsed = parseDisplayDiagnosticsSnapshot(input);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.value.widgets[0]?.instanceId).toBe(W1);
    parsed.value.widgets[0]!.type = "mutated";
    expect(input.widgets[0]?.type).toBe("miroli.clock");
    input.widgets[0]!.type = "later";
    expect(parsed.value.widgets[0]?.type).toBe("mutated");
    expect(Object.isFrozen(parsed.value.widgets[0])).toBe(false); // plain copy, parser never freezes caller data
  });

  it("never throws on hostile input (throwing getters, prototypes)", () => {
    const hostile = {};
    Object.defineProperty(hostile, "streamId", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(() => parseDisplayDiagnosticsSnapshot(hostile)).not.toThrow();
    expect(parseDisplayDiagnosticsSnapshot(hostile).success).toBe(false);
    const proto = JSON.parse('{"streamId":"x","__proto__":{}}') as unknown;
    expect(parseDisplayDiagnosticsSnapshot(proto).success).toBe(false);
  });
});
