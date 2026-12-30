import { describe, expect, it } from "vitest";
import {
  resolveServiceLayerState,
  SERVICE_PREPAGE_CONNECTING_MS,
  SERVICE_PREPAGE_WAITING_MS,
  SERVICE_SYNC_LOST_INDICATOR_MS,
} from "../src/service/serviceLayer";
import type { DisplaySyncSnapshot } from "../src/sync/displaySyncClient";

function snapshot(overrides: Partial<DisplaySyncSnapshot> = {}): DisplaySyncSnapshot {
  return {
    status: "connecting",
    running: true,
    connected: false,
    hasShownPage: false,
    lastAcceptedState: undefined,
    lastShownReadyState: undefined,
    confirmedStatus: undefined,
    lastConfirmedRevision: undefined,
    startedAt: 5000,
    lastSynchronizedAt: undefined,
    syncLostAt: undefined,
    lastShownAt: undefined,
    ...overrides,
  };
}

describe("resolveServiceLayerState — before the first page", () => {
  it("uses startedAt with a non-zero mark at 9 999 / 10 000 / 29 999 / 30 000 ms", () => {
    const base = snapshot();
    expect(resolveServiceLayerState(base, 5000).kind).toBe("pre-page-logo");
    expect(resolveServiceLayerState(base, 5000 + 9_999)).toMatchObject({
      kind: "pre-page-logo",
      nextBoundaryAt: 5000 + SERVICE_PREPAGE_CONNECTING_MS,
    });
    expect(resolveServiceLayerState(base, 5000 + 10_000)).toMatchObject({
      kind: "pre-page-connecting",
      nextBoundaryAt: 5000 + SERVICE_PREPAGE_WAITING_MS,
    });
    expect(resolveServiceLayerState(base, 5000 + 29_999).kind).toBe("pre-page-connecting");
    expect(resolveServiceLayerState(base, 5000 + 30_000)).toMatchObject({
      kind: "pre-page-waiting",
      nextBoundaryAt: undefined,
    });
    // Zero mark behaves the same.
    expect(
      resolveServiceLayerState(snapshot({ startedAt: 0 }), SERVICE_PREPAGE_CONNECTING_MS).kind,
    ).toBe("pre-page-connecting");
  });

  it("confirmed recovery wins immediately at any elapsed time and survives disconnect", () => {
    const recovery = snapshot({ status: "recovery", confirmedStatus: "recovery" });
    expect(resolveServiceLayerState(recovery, 5001).kind).toBe("pre-page-recovery");
    expect(
      resolveServiceLayerState(
        snapshot({ status: "disconnected", confirmedStatus: "recovery", syncLostAt: 6000 }),
        999_000,
      ).kind,
    ).toBe("pre-page-recovery");
  });

  it("confirmed ready awaiting its frame (hidden tab) stays a neutral logo", () => {
    const pending = snapshot({
      status: "synchronizing",
      confirmedStatus: "ready",
      connected: true,
    });
    expect(resolveServiceLayerState(pending, 5000 + 120_000)).toMatchObject({
      kind: "pre-page-logo",
      nextBoundaryAt: undefined,
    });
  });

  it("undefined snapshot is the neutral logo before start", () => {
    expect(resolveServiceLayerState(undefined, 0)).toMatchObject({
      kind: "pre-page-logo",
      showPrePage: true,
    });
  });
});

describe("resolveServiceLayerState — after the first page", () => {
  const shown = snapshot({
    status: "ready",
    hasShownPage: true,
    confirmedStatus: "ready",
    lastSynchronizedAt: 6000,
  });

  it("is hidden in normal operation, including an empty shown page", () => {
    expect(resolveServiceLayerState(shown, 6000)).toMatchObject({
      kind: "hidden",
      indicator: "none",
      showPrePage: false,
    });
  });

  it("shows the grey disconnect icon exactly at 30 000 ms without sync", () => {
    const lost = snapshot({
      ...shown,
      status: "disconnected",
      syncLostAt: 100_000,
    });
    expect(resolveServiceLayerState(lost, 100_000 + 29_999)).toMatchObject({
      kind: "hidden",
      nextBoundaryAt: 100_000 + SERVICE_SYNC_LOST_INDICATOR_MS,
    });
    expect(resolveServiceLayerState(lost, 100_000 + 30_000)).toMatchObject({
      kind: "disconnected",
      indicator: "disconnected",
      showPrePage: false,
    });
  });

  it("recovery warning has priority over the disconnect icon, however long the loss", () => {
    const recovery = snapshot({
      ...shown,
      status: "disconnected",
      confirmedStatus: "recovery",
      syncLostAt: 100_000,
    });
    expect(resolveServiceLayerState(recovery, 100_000 + 3_600_000)).toMatchObject({
      kind: "recovery-warning",
      indicator: "recovery-warning",
    });
  });

  it("a valid ready confirmation clears warning and icon before the frame", () => {
    const recovering = snapshot({
      ...shown,
      status: "synchronizing",
      confirmedStatus: "ready",
      syncLostAt: undefined,
    });
    expect(resolveServiceLayerState(recovering, 200_000).kind).toBe("hidden");
  });
});
