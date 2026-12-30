import {
  parseDisplayRestartConfirm,
  parseDisplayRestartDecision,
  parseDisplayRestartOffer,
  parseDisplayRestartResult,
} from "@miroli/shared";
import { describe, expect, it } from "vitest";

const STREAM = "11111111-1111-4111-8111-111111111111";
const INSTANCE = "c07ad522-7a8a-4043-829d-e40c4e6d2234";

function correlation(overrides: Record<string, unknown> = {}) {
  return {
    commandSequence: 3,
    streamId: STREAM,
    displaySequence: 15,
    instanceId: INSTANCE,
    ...overrides,
  };
}

describe("MC-003H4 restart contract parsers", () => {
  it("accepts exact offer/confirm shapes and lowercases UUIDs", () => {
    const offer = parseDisplayRestartOffer(
      correlation({ streamId: STREAM.toUpperCase(), instanceId: INSTANCE.toUpperCase() }),
    );
    expect(offer).toEqual({
      success: true,
      value: { commandSequence: 3, streamId: STREAM, displaySequence: 15, instanceId: INSTANCE },
    });
    expect(parseDisplayRestartConfirm(correlation())).toMatchObject({ success: true });
  });

  it("rejects extra/missing fields, bad UUIDs and non-positive or unsafe numbers", () => {
    const cases: unknown[] = [
      { ...correlation(), extra: 1 },
      correlation({ instanceId: "not-a-uuid" }),
      correlation({ streamId: "11111111-1111-4111-8111" }),
      correlation({ commandSequence: 0 }),
      correlation({ commandSequence: -1 }),
      correlation({ commandSequence: 1.5 }),
      correlation({ commandSequence: Number.MAX_SAFE_INTEGER + 1 }),
      correlation({ displaySequence: "15" }),
      correlation({ commandSequence: undefined }),
      null,
      [],
      "offer",
      42,
    ];
    for (const input of cases) {
      expect(parseDisplayRestartOffer(input).success, JSON.stringify(input)).toBe(false);
      expect(parseDisplayRestartConfirm(input).success, JSON.stringify(input)).toBe(false);
    }
    const missing = correlation();
    delete (missing as Record<string, unknown>).instanceId;
    expect(parseDisplayRestartOffer(missing).success).toBe(false);
  });

  it("enforces decision/outcome and reason combinations exactly", () => {
    expect(
      parseDisplayRestartDecision({ ...correlation(), decision: "allowed", reason: null }),
    ).toMatchObject({ success: true });
    expect(
      parseDisplayRestartDecision({
        ...correlation(),
        decision: "rejected",
        reason: "stale-state",
      }),
    ).toMatchObject({ success: true });
    for (const input of [
      { ...correlation(), decision: "allowed", reason: "expired" },
      { ...correlation(), decision: "rejected", reason: null },
      { ...correlation(), decision: "maybe", reason: null },
      { ...correlation(), decision: "rejected", reason: "widget-load-failed" },
      { ...correlation(), decision: "rejected", reason: "sequence-exhausted" },
      { ...correlation(), decision: "rejected" },
      { ...correlation(), decision: "allowed", reason: null, settings: {} },
    ]) {
      expect(parseDisplayRestartDecision(input).success, JSON.stringify(input)).toBe(false);
    }
    expect(
      parseDisplayRestartResult({ ...correlation(), outcome: "started", reason: null }),
    ).toMatchObject({ success: true });
    expect(
      parseDisplayRestartResult({
        ...correlation(),
        outcome: "rejected",
        reason: "unsupported-state",
      }),
    ).toMatchObject({ success: true });
    for (const input of [
      { ...correlation(), outcome: "started", reason: "expired" },
      { ...correlation(), outcome: "rejected", reason: null },
      { ...correlation(), outcome: "done", reason: null },
      { ...correlation(), outcome: "rejected", reason: "because-boom" },
    ]) {
      expect(parseDisplayRestartResult(input).success, JSON.stringify(input)).toBe(false);
    }
  });

  it("returns independent copies and never throws on hostile input", () => {
    const input = correlation();
    const parsed = parseDisplayRestartOffer(input);
    if (!parsed.success) throw new Error("expected success");
    parsed.value.commandSequence = 99;
    expect(input.commandSequence).toBe(3);

    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("boom");
        },
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    expect(() => parseDisplayRestartOffer(hostile)).not.toThrow();
    expect(parseDisplayRestartOffer(hostile).success).toBe(false);
    expect(parseDisplayRestartDecision(hostile).success).toBe(false);
    expect(parseDisplayRestartResult(hostile).success).toBe(false);
  });
});
