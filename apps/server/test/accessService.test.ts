import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccessService,
  PIN_LOCKOUT_MS,
  PIN_TTL_MS,
  type AccessChangeEvent,
  type AccessDeviceView,
  type AccessResult,
} from "../src/access/index.js";
import { AccessStorage } from "../src/access/index.js";
import {
  defaultConfigurationFileSystem,
  type ConfigurationFileSystem,
} from "../src/configuration/index.js";

const tempRoots: string[] = [];
const services: AccessService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) service.destroy();
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

interface TimerRecord {
  callback: () => void;
  cleared: boolean;
  fired: boolean;
}

interface Harness {
  dir: string;
  accessPath: string;
  configPath: string;
  nowMs: () => number;
  advance: (ms: number) => void;
  timers: TimerRecord[];
  fireTimers: () => void;
  makeService: (fileSystem?: ConfigurationFileSystem) => AccessService;
  preparedService: (fileSystem?: ConfigurationFileSystem) => Promise<AccessService>;
  enrollOwner: (service: AccessService) => Promise<{ secret: string; device: AccessDeviceView }>;
  enroll: (
    service: AccessService,
    ownerSecret: string,
    role: "panel" | "display",
    name: string,
  ) => Promise<{ secret: string; device: AccessDeviceView }>;
}

async function makeHarness(
  pinSequence: string[] = [
    "042317",
    "915204",
    "700001",
    "700002",
    "700003",
    "700004",
    "700005",
    "700006",
  ],
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-access-"));
  tempRoots.push(dir);
  const accessPath = join(dir, "access.json");
  const configPath = join(dir, "miroli.json");
  await writeFile(configPath, '{"sentinel":"config"}\n', "utf8");
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  let pinIndex = 0;
  let secretCounter = 0;
  let idCounter = 0;
  const timers: TimerRecord[] = [];
  const harness: Harness = {
    dir,
    accessPath,
    configPath,
    nowMs: () => now,
    advance: (ms) => {
      now += ms;
    },
    timers,
    fireTimers: () => {
      for (const timer of timers) {
        if (!timer.cleared && !timer.fired) {
          timer.fired = true;
          timer.callback();
        }
      }
    },
    makeService: (fileSystem) => {
      const service = new AccessService({
        storage: new AccessStorage(accessPath, fileSystem ? { fileSystem } : {}),
        now: () => now,
        generatePin: () => pinSequence[Math.min(pinIndex++, pinSequence.length - 1)] ?? "123456",
        generateSessionSecret: () => `test-secret-${++secretCounter}`,
        generateId: () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, "0")}`,
        setTimer: (callback) => {
          const record: TimerRecord = { callback, cleared: false, fired: false };
          timers.push(record);
          return record;
        },
        clearTimer: (handle) => {
          (handle as TimerRecord).cleared = true;
        },
      });
      services.push(service);
      return service;
    },
    preparedService: async (fileSystem) => {
      const storage = new AccessStorage(accessPath, fileSystem ? { fileSystem } : {});
      expect((await storage.prepareNew()).status).toBe("saved");
      const service = harness.makeService(fileSystem);
      await service.open();
      return service;
    },
    enrollOwner: async (service) => {
      const issued = await service.issueSetupPinForLocalDisplay();
      expect(issued.ok).toBe(true);
      const local = await service.readActivePinForLocalDisplay();
      if (!local.ok || !local.value) throw new Error("no setup pin");
      const redeemed = await service.redeemInvite(local.value.pin, "Owner panel");
      if (!redeemed.ok) throw new Error(`owner redeem failed: ${redeemed.error.code}`);
      return { secret: redeemed.value.sessionSecret, device: redeemed.value.device };
    },
    enroll: async (service, ownerSecret, role, name) => {
      const created = await service.createInvite(ownerSecret, role);
      expect(created.ok, JSON.stringify(created)).toBe(true);
      const local = await service.readActivePinForLocalDisplay();
      if (!local.ok || !local.value) throw new Error("no invite pin");
      expect(local.value.role).toBe(role);
      const redeemed = await service.redeemInvite(local.value.pin, name);
      if (!redeemed.ok) throw new Error(`redeem failed: ${redeemed.error.code}`);
      return { secret: redeemed.value.sessionSecret, device: redeemed.value.device };
    },
  };
  return harness;
}

function expectError<T>(result: AccessResult<T>, code: string): AccessErrorShape {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.error.code).toBe(code);
  return result.error;
}

type AccessErrorShape = import("../src/access/index.js").AccessError;

describe("MC-003I1 lifecycle on a real temporary store", () => {
  it("missing store stays closed; prepared store allows primary assignment only via PIN", async () => {
    const h = await makeHarness();
    const service = h.makeService();
    const opened = await service.open();
    expect(opened.state).toBe("closed");
    expect(opened.closedReason).toBe("missing");
    expectError(await service.issueSetupPinForLocalDisplay(), "closed");
    expectError(await service.redeemInvite("042317", "Stranger"), "closed");
    expect(service.getPrincipal("anything")).toEqual({ kind: "unknown" });

    // Explicit trusted preparation, then ordinary open.
    const prepared = await h.preparedService();
    expect(prepared.getStatus().state).toBe("setup-pending");
    const issued = await prepared.issueSetupPinForLocalDisplay();
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error("issue failed");
    expect(issued.value).toMatchObject({ role: "owner", attemptsRemaining: 5 });
    expect(JSON.stringify(issued.value)).not.toContain("042317");
    expect(prepared.getStatus().invite).toMatchObject({ role: "owner", attemptsRemaining: 5 });
    expect(JSON.stringify(prepared.getStatus())).not.toContain("042317");

    const local = await prepared.readActivePinForLocalDisplay();
    expect(local.ok && local.value?.pin).toBe("042317"); // leading zero preserved
  });

  it("survives restart for trusted sessions, kills PINs, and honours revocation", async () => {
    const h = await makeHarness();
    const first = await h.preparedService();
    const owner = await h.enrollOwner(first);
    expect(first.getStatus()).toMatchObject({
      state: "ready",
      hasOwner: true,
      protectionEnabled: true,
    });
    const pinBeforeRestart = "042317";
    first.destroy();

    const second = h.makeService();
    await second.open();
    expect(second.getStatus().state).toBe("ready");
    // The in-memory PIN died with the old process.
    expectError(await second.redeemInvite(pinBeforeRestart, "Late"), "invite-unavailable");
    // The persisted session verifier still re-authorizes the device.
    expect(second.getPrincipal(owner.secret)).toMatchObject({ kind: "device", role: "owner" });

    const panel = await h.enroll(second, owner.secret, "panel", "Panel");
    expect(second.getPrincipal(panel.secret)).toMatchObject({ kind: "device", role: "panel" });
    expect((await second.revokeDevice(owner.secret, panel.device.id)).ok).toBe(true);
    expect(second.getPrincipal(panel.secret)).toEqual({ kind: "unknown" });

    // A revoked secret stays dead after another restart.
    second.destroy();
    const third = h.makeService();
    await third.open();
    expect(third.getPrincipal(panel.secret)).toEqual({ kind: "unknown" });
    expect(third.getPrincipal(owner.secret)).toMatchObject({ kind: "device", role: "owner" });
  });

  it("corrupt or future-version stores close access instead of reopening assignment", async () => {
    const h = await makeHarness();
    const first = await h.preparedService();
    const owner = await h.enrollOwner(first);
    first.destroy();
    await writeFile(h.accessPath, "{broken", "utf8");
    const corrupt = h.makeService();
    expect(await corrupt.open()).toMatchObject({ state: "closed", closedReason: "invalid" });
    expect(corrupt.getPrincipal(owner.secret)).toEqual({ kind: "unknown" });
    expectError(await corrupt.issueSetupPinForLocalDisplay(), "closed");

    await writeFile(
      h.accessPath,
      JSON.stringify({ schemaVersion: 99, state: "active", protectionEnabled: true, devices: [] }),
      "utf8",
    );
    const future = h.makeService();
    expect(await future.open()).toMatchObject({
      state: "closed",
      closedReason: "unsupported-version",
    });
  });

  it("double preparation never overwrites an assigned mirror", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await h.enrollOwner(service);
    const again = await AccessService.prepareNew(new AccessStorage(h.accessPath));
    expect(again.status).toBe("already-exists");
  });
});

describe("PIN rules", () => {
  it("two simultaneous correct redeems yield exactly one device and one secret", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    const [a, b] = await Promise.all([
      service.redeemInvite("042317", "First"),
      service.redeemInvite("042317", "Second"),
    ]);
    const successes = [a, b].filter((r) => r.ok);
    expect(successes).toHaveLength(1);
    expect(service.getStatus().deviceCount).toBe(1);
    const loser = [a, b].find((r) => !r.ok);
    expectError(loser as AccessResult<unknown>, "invite-unavailable");
  });

  it("honours the exact expiry boundary", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    h.advance(PIN_TTL_MS - 1);
    const stillValid = await service.redeemInvite("042317", "In time");
    expect(stillValid.ok).toBe(true);

    const h2 = await makeHarness();
    const s2 = await h2.preparedService();
    await s2.issueSetupPinForLocalDisplay();
    h2.advance(PIN_TTL_MS); // exactly at expiry: invalid
    expectError(await s2.redeemInvite("042317", "Too late"), "invite-expired");
    expect(s2.getStatus().invite).toBeNull();
  });

  it("counts five wrong attempts, then imposes a mirror-wide lockout", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const error = expectError(await service.redeemInvite("999999", "Attacker"), "invalid-pin");
      expect(error.attemptsRemaining).toBe(5 - attempt);
    }
    // Invalid name must not consume attempts.
    expectError(await service.redeemInvite("042317", "bad\u0001name"), "invalid-name");
    expect(service.getStatus().invite?.attemptsRemaining).toBe(1);

    const fifth = expectError(await service.redeemInvite("999999", "Attacker"), "invalid-pin");
    expect(fifth.attemptsRemaining).toBe(0);
    expect(fifth.lockoutUntil).toBeDefined();
    expect(service.getStatus().invite).toBeNull();
    // Even the correct code is refused during the pause, and a fresh
    // setup issue (a new code / a new "client") does not reset it.
    expectError(await service.redeemInvite("042317", "Owner"), "pin-rate-limited");
    expectError(await service.issueSetupPinForLocalDisplay(), "pin-rate-limited");
    h.advance(PIN_LOCKOUT_MS - 1);
    expectError(await service.redeemInvite("042317", "Owner"), "pin-rate-limited");
    h.advance(1);
    const local = await service.readActivePinForLocalDisplay();
    expect(local.ok && local.value?.pin).toBe("915204");
  });

  it("auto-renews only the setup code, via local read and via the expiry timer", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    h.advance(PIN_TTL_MS + 1);
    // A redeem attempt by an unknown client must not renew the code.
    expectError(await service.redeemInvite("042317", "Stranger"), "invite-expired");
    const renewed = await service.readActivePinForLocalDisplay();
    expect(renewed.ok && renewed.value?.pin).toBe("915204");

    // Timer path: expire the renewed code and fire timers. The queued
    // local read runs behind the timer operation and must observe the
    // timer-renewed code (with a fresh timer scheduled for it).
    const timersBefore = h.timers.length;
    h.advance(PIN_TTL_MS + 1);
    h.fireTimers();
    const afterTimer = await service.readActivePinForLocalDisplay();
    expect(afterTimer.ok && afterTimer.value?.pin).toBe("700001");
    expect(h.timers.length).toBeGreaterThan(timersBefore);
  });

  it("stale timers and cancelled invites cannot kill a newer invite", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    const stale = h.timers[h.timers.length - 1];
    if (!stale) throw new Error("expected a scheduled timer");
    expect((await service.cancelSetupInvite()).ok).toBe(true);
    await service.issueSetupPinForLocalDisplay();
    // Fire only the stale callback directly.
    stale.fired = true;
    stale.callback();
    await Promise.resolve();
    const local = await service.readActivePinForLocalDisplay();
    expect(local.ok && local.value?.pin).toBe("915204");
  });

  it("additional invites do not auto-reissue after expiry or cancellation", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    await h.enroll(service, owner.secret, "panel", "Panel");

    const created = await service.createInvite(owner.secret, "display");
    expect(created.ok).toBe(true);
    expect(JSON.stringify(created.ok ? created.value : null)).not.toContain("700002");
    expectError(await service.createInvite(owner.secret, "panel"), "invite-already-active");
    const localPin = await service.readActivePinForLocalDisplay();
    const pin = localPin.ok ? localPin.value?.pin : undefined;
    expect((await service.cancelInvite(owner.secret)).ok).toBe(true);
    expectError(await service.redeemInvite(pin, "Display"), "invite-unavailable");

    await service.createInvite(owner.secret, "display");
    h.advance(PIN_TTL_MS);
    expect(service.getStatus().invite).toBeNull();
    const after = await service.readActivePinForLocalDisplay();
    expect(after.ok && after.value).toBeUndefined();
    // Owner may explicitly open a fresh one.
    expect((await service.createInvite(owner.secret, "display")).ok).toBe(true);
  });
});

describe("permissions, device management and protection toggle", () => {
  it("enforces the role matrix for owner, panel, display and unknown clients", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const display = await h.enroll(service, owner.secret, "display", "Hall display");

    const perms = [
      "ordinary.manage",
      "devices.list",
      "devices.rename",
      "devices.revoke",
      "devices.revokeOthers",
      "device.logoutOwn",
      "access.invite",
      "access.protection",
      "ownership.transfer.propose",
      "display.view",
    ] as const;
    const matrix = (secret: string) =>
      Object.fromEntries(
        perms.map((p) => [p, service.hasPermission(service.getPrincipal(secret), p)]),
      );
    expect(matrix(owner.secret)).toMatchObject({
      "ordinary.manage": true,
      "devices.list": true,
      "devices.revoke": true,
      "access.invite": true,
      "access.protection": true,
      "display.view": false,
    });
    expect(matrix(panel.secret)).toMatchObject({
      "ordinary.manage": true,
      "devices.list": true,
      "devices.revoke": false,
      "access.invite": false,
      "access.protection": false,
      "display.view": false,
    });
    expect(matrix(display.secret)).toMatchObject({
      "ordinary.manage": false,
      "devices.list": false,
      "display.view": true,
    });
    expect(matrix("no-such-secret")).toMatchObject({
      "ordinary.manage": false,
      "devices.list": false,
      "display.view": false,
    });
    // Device id / name / kind never authenticate.
    expect(service.getPrincipal(owner.device.id)).toEqual({ kind: "unknown" });
    expect(service.getPrincipal("Owner panel")).toEqual({ kind: "unknown" });

    // Panel cannot administer; display cannot manage or invite.
    expectError(await service.createInvite(panel.secret, "panel"), "forbidden");
    expectError(await service.createInvite(display.secret, "panel"), "forbidden");
    expectError(await service.setProtectionEnabled(panel.secret, false), "forbidden");
    expect(service.listDevices(panel.secret).ok).toBe(true);
    expect(service.listDevices(display.secret).ok).toBe(false);
    expect(service.listDevices("unknown").ok).toBe(false);
  });

  it("renames with owner/panel-self rules and validates names", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const other = await h.enroll(service, owner.secret, "panel", "Other");

    expect((await service.renameDevice(panel.secret, panel.device.id, "My panel")).ok).toBe(true);
    expectError(await service.renameDevice(panel.secret, other.device.id, "Nope"), "forbidden");
    expect((await service.renameDevice(owner.secret, other.device.id, "Renamed")).ok).toBe(true);
    expectError(
      await service.renameDevice(owner.secret, other.device.id, "bad\u0002name"),
      "invalid-name",
    );
    expectError(
      await service.renameDevice(owner.secret, other.device.id, "x".repeat(65)),
      "invalid-name",
    );
    expectError(
      await service.renameDevice(owner.secret, "00000000-0000-4000-8000-999999999999", "Ghost"),
      "not-found",
    );
    const views = service.listDevices(owner.secret);
    expect(views.ok && views.value.find((d) => d.id === other.device.id)?.name).toBe("Renamed");
  });

  it("revokes singly, in bulk and via panel self-logout; the sole owner is untouchable", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const display = await h.enroll(service, owner.secret, "display", "Display");

    expectError(await service.revokeDevice(panel.secret, display.device.id), "forbidden");
    expectError(await service.revokeDevice(owner.secret, owner.device.id), "sole-owner");
    expectError(await service.logoutOwnDevice(owner.secret), "sole-owner");
    expectError(await service.logoutOwnDevice(display.secret), "forbidden");
    expectError(await service.revokeDevice(owner.secret, "missing-id"), "not-found");

    expect((await service.logoutOwnDevice(panel.secret)).ok).toBe(true);
    expect(service.getPrincipal(panel.secret)).toEqual({ kind: "unknown" });

    const panel2 = await h.enroll(service, owner.secret, "panel", "Panel2");
    const bulk = await service.revokeOtherDevices(owner.secret);
    expect(bulk.ok && bulk.value.revokedDeviceIds.sort()).toEqual(
      [display.device.id, panel2.device.id].sort(),
    );
    expect(service.getPrincipal(display.secret)).toEqual({ kind: "unknown" });
    expect(service.getPrincipal(panel2.secret)).toEqual({ kind: "unknown" });
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });
    expect(service.getStatus().deviceCount).toBe(1);
  });

  it("protection toggle keeps trusted records, cuts guests immediately, and emits events", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const display = await h.enroll(service, owner.secret, "display", "Display");
    const events: AccessChangeEvent[] = [];
    service.subscribeAccessChange((e) => events.push(e));

    expect((await service.setProtectionEnabled(owner.secret, false)).ok).toBe(true);
    expect(service.getStatus().deviceCount).toBe(3);
    const guest = service.getPrincipal(undefined);
    expect(service.hasPermission(guest, "ordinary.manage")).toBe(true);
    expect(service.hasPermission(guest, "devices.list")).toBe(false);
    expect(service.hasPermission(guest, "access.invite")).toBe(false);
    expect(service.hasPermission(guest, "display.view")).toBe(false);
    expect(service.listDevices(undefined).ok).toBe(false);
    // Display remains limited in open mode.
    expect(service.hasPermission(service.getPrincipal(display.secret), "display.view")).toBe(true);
    expect(service.hasPermission(service.getPrincipal(display.secret), "ordinary.manage")).toBe(
      false,
    );
    // Trusted records are intact.
    expect(service.getPrincipal(panel.secret)).toMatchObject({ role: "panel" });

    expect((await service.setProtectionEnabled(owner.secret, true)).ok).toBe(true);
    expect(service.hasPermission(service.getPrincipal(undefined), "ordinary.manage")).toBe(false);
    expect(events).toEqual([
      { type: "protection-changed", affectedDeviceIds: [], protectionEnabled: false },
      { type: "protection-changed", affectedDeviceIds: [], protectionEnabled: true },
    ]);
  });

  it("list views are secret-free, mark the current device, and activity does not hit disk", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const fileBefore = await readFile(h.accessPath, "utf8");
    expect(fileBefore).not.toContain(owner.secret);
    expect(fileBefore).not.toContain(panel.secret);
    expect(fileBefore).not.toContain("042317");
    expect(JSON.stringify(service.listDevices(owner.secret))).not.toContain("sessionVerifier");
    expect(JSON.stringify(service.listDevices(owner.secret))).not.toContain(owner.secret);

    expect(service.setDeviceConnected(panel.device.id, true)).toBe(true);
    expect(service.setDeviceConnected("missing", true)).toBe(false);
    h.advance(5_000);
    expect(service.recordActivity(panel.secret)).toBe(true);
    expect(service.recordActivity("bogus")).toBe(false);
    expect(await readFile(h.accessPath, "utf8")).toBe(fileBefore);
    // The mirror configuration file is never touched by access operations.
    expect(await readFile(h.configPath, "utf8")).toBe('{"sentinel":"config"}\n');

    const views = service.listDevices(panel.secret);
    expect(views.ok).toBe(true);
    if (!views.ok) throw new Error("list failed");
    const mine = views.value.find((d) => d.id === panel.device.id);
    const theirs = views.value.find((d) => d.id === owner.device.id);
    expect(mine).toMatchObject({ isCurrent: true, connected: true });
    expect(mine?.lastActivityAt).not.toBe(mine?.createdAt);
    expect(theirs).toMatchObject({ isCurrent: false });
    expect(new Date(mine?.createdAt ?? 0).toString()).not.toBe("Invalid Date");
  });

  it("refuses new enrolment at the device bound without consuming the invite", async () => {
    const h = await makeHarness();
    const directory = h.dir;
    const verifier = (seed: string) =>
      createHash("sha256").update(seed, "utf8").digest("base64url");
    const devices = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        name: "Owner",
        role: "owner",
        sessionVerifier: verifier("owner"),
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:00.000Z",
      },
      ...Array.from({ length: 31 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 2).padStart(12, "0")}`,
        name: `Panel ${i + 2}`,
        role: "panel",
        sessionVerifier: verifier(`panel-${i}`),
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:00.000Z",
      })),
    ];
    await writeFile(
      h.accessPath,
      JSON.stringify({ schemaVersion: 1, state: "active", protectionEnabled: true, devices }),
      "utf8",
    );
    void directory;
    const service = h.makeService();
    await service.open();
    expect(service.getStatus().deviceCount).toBe(32);
    expectError(await service.createInvite("owner", "panel"), "device-limit");
  });
});

describe("ownership transfer", () => {
  it("requires both confirmations, swaps atomically, and persists roles", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const display = await h.enroll(service, owner.secret, "display", "Display");

    expectError(await service.proposeOwnershipTransfer(panel.secret, panel.device.id), "forbidden");
    expectError(
      await service.proposeOwnershipTransfer(owner.secret, display.device.id),
      "invalid-target",
    );
    expectError(
      await service.proposeOwnershipTransfer(owner.secret, owner.device.id),
      "invalid-target",
    );
    expectError(await service.proposeOwnershipTransfer(owner.secret, "missing"), "not-found");

    const proposed = await service.proposeOwnershipTransfer(owner.secret, panel.device.id);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) throw new Error("propose failed");
    const again = await service.proposeOwnershipTransfer(owner.secret, panel.device.id);
    expect(again.ok && again.value.proposalId).toBe(proposed.value.proposalId);
    // Rights are unchanged until both sides confirm.
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });
    expect(service.getPrincipal(panel.secret)).toMatchObject({ role: "panel" });

    expectError(
      await service.acceptOwnershipTransfer(owner.secret, proposed.value.proposalId),
      "forbidden",
    );
    expectError(
      await service.acceptOwnershipTransfer(panel.secret, "wrong-id"),
      "transfer-unavailable",
    );

    // An open invite is cancelled by the successful transfer.
    await service.createInvite(owner.secret, "panel");
    const accepted = await service.acceptOwnershipTransfer(panel.secret, proposed.value.proposalId);
    expect(accepted.ok).toBe(true);
    expect(service.getStatus().invite).toBeNull();
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "panel" });
    expect(service.getPrincipal(panel.secret)).toMatchObject({ role: "owner" });

    service.destroy();
    const reopened = h.makeService();
    await reopened.open();
    expect(reopened.getPrincipal(owner.secret)).toMatchObject({ role: "panel" });
    expect(reopened.getPrincipal(panel.secret)).toMatchObject({ role: "owner" });
  });

  it("handles cancel, expiry, recipient revocation, restart and competing actions", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    const rival = await h.enroll(service, owner.secret, "panel", "Rival");

    const proposed = await service.proposeOwnershipTransfer(owner.secret, panel.device.id);
    if (!proposed.ok) throw new Error("propose failed");
    // Only the chosen panel may accept.
    expectError(
      await service.acceptOwnershipTransfer(rival.secret, proposed.value.proposalId),
      "forbidden",
    );
    // A competing proposal to another panel is refused while pending.
    expectError(
      await service.proposeOwnershipTransfer(owner.secret, rival.device.id),
      "transfer-already-pending",
    );
    // Target cancels.
    expect(
      (await service.cancelOwnershipTransfer(panel.secret, proposed.value.proposalId)).ok,
    ).toBe(true);
    expect(service.getStatus().ownershipTransfer).toBeNull();

    // Expiry.
    const p2 = await service.proposeOwnershipTransfer(owner.secret, panel.device.id);
    if (!p2.ok) throw new Error("propose2 failed");
    h.advance(300_000);
    expectError(
      await service.acceptOwnershipTransfer(panel.secret, p2.value.proposalId),
      "transfer-unavailable",
    );
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });

    // Revoking the recipient kills the proposal and keeps the owner.
    const p3 = await service.proposeOwnershipTransfer(owner.secret, rival.device.id);
    if (!p3.ok) throw new Error("propose3 failed");
    expect((await service.revokeDevice(owner.secret, rival.device.id)).ok).toBe(true);
    expect(service.getStatus().ownershipTransfer).toBeNull();
    expectError(
      await service.acceptOwnershipTransfer(rival.secret, p3.value.proposalId),
      "transfer-unavailable",
    );
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });

    // Restart kills the in-memory proposal.
    const p4 = await service.proposeOwnershipTransfer(owner.secret, panel.device.id);
    if (!p4.ok) throw new Error("propose4 failed");
    service.destroy();
    const reopened = h.makeService();
    await reopened.open();
    expect(reopened.getStatus().ownershipTransfer).toBeNull();
    expectError(
      await reopened.acceptOwnershipTransfer(panel.secret, p4.value.proposalId),
      "transfer-unavailable",
    );
    expect(reopened.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });
  });
});

describe("storage failures and notifications", () => {
  type FaultMode = "ok" | "fail-write" | "fail-before" | "fail-after";

  function faultFs(mode: () => FaultMode): ConfigurationFileSystem {
    const rename = defaultConfigurationFileSystem.rename.bind(defaultConfigurationFileSystem);
    const open = defaultConfigurationFileSystem.open.bind(defaultConfigurationFileSystem);
    return {
      ...defaultConfigurationFileSystem,
      open: async (path: string, flags: string, modeArg?: number) => {
        if (mode() === "fail-write" && path.includes(".access.tmp-")) {
          throw Object.assign(new Error("injected"), { code: "EIO" });
        }
        return open(path, flags, modeArg);
      },
      rename: async (from: string, to: string) => {
        const current = mode();
        if (current === "fail-before") throw Object.assign(new Error("injected"), { code: "EIO" });
        await rename(from, to);
        if (current === "fail-after") throw Object.assign(new Error("injected"), { code: "EIO" });
      },
    };
  }

  it("a failed publish before replace issues no secret and keeps the old state working", async () => {
    const h = await makeHarness();
    let mode: FaultMode = "ok";
    const service = await h.preparedService(faultFs(() => mode));
    const owner = await h.enrollOwner(service);
    await service.createInvite(owner.secret, "panel");
    const local = await service.readActivePinForLocalDisplay();
    const pin = local.ok ? local.value?.pin : undefined;
    expect(pin).toBeDefined();

    mode = "fail-write";
    const failed = await service.redeemInvite(pin, "Panel");
    expectError(failed, "storage-not-committed");
    expect(JSON.stringify(failed)).not.toContain("test-secret");
    // Old rights and the still-open invite survive a not-committed write.
    expect(service.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });
    expect(service.getStatus().deviceCount).toBe(1);
    expect(service.getStatus().invite).not.toBeNull();

    mode = "ok";
    expect((await service.redeemInvite(pin, "Panel")).ok).toBe(true);
    expect(service.getStatus().deviceCount).toBe(2);
  });

  it("an uncertain publish blocks old rights, emits storage-blocked, and reveals no secret", async () => {
    const h = await makeHarness();
    let mode: FaultMode = "ok";
    const fs = faultFs(() => mode);
    const service = await h.preparedService(fs);
    const owner = await h.enrollOwner(service);
    const events: AccessChangeEvent[] = [];
    service.subscribeAccessChange((e) => events.push(e));

    await service.createInvite(owner.secret, "panel");
    const local = await service.readActivePinForLocalDisplay();
    const pin = local.ok ? local.value?.pin : "";
    mode = "fail-after";
    const result = await service.redeemInvite(pin, "Ghost panel");
    expectError(result, "storage-blocked");
    expect(JSON.stringify(result)).not.toContain("test-secret");
    expect(service.getStatus().state).toBe("blocked");
    expect(service.getPrincipal(owner.secret)).toEqual({ kind: "unknown" });
    expect(events).toContainEqual({ type: "storage-blocked", affectedDeviceIds: [] });
    expectError(await service.createInvite(owner.secret, "panel"), "storage-blocked");
    expectError(await service.listDevices(owner.secret), "forbidden");

    // The ghost device did reach disk; a fresh service can see and revoke
    // it with the owner's (still valid on disk) session.
    mode = "ok";
    service.destroy();
    const reopened = h.makeService();
    await reopened.open();
    expect(reopened.getPrincipal(owner.secret)).toMatchObject({ role: "owner" });
    const list = reopened.listDevices(owner.secret);
    expect(list.ok).toBe(true);
    if (!list.ok) throw new Error("list failed");
    const ghost = list.value.find((d) => d.name === "Ghost panel");
    expect(ghost).toBeDefined();
    expect((await reopened.revokeDevice(owner.secret, ghost?.id ?? "")).ok).toBe(true);
  });

  it("a throwing listener never cancels a committed write; unsubscribe is idempotent", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    const owner = await h.enrollOwner(service);
    const seen: string[] = [];
    service.subscribeAccessChange(() => {
      throw new Error("listener boom");
    });
    const unsubscribe = service.subscribeAccessChange((e) => seen.push(e.type));
    const panel = await h.enroll(service, owner.secret, "panel", "Panel");
    expect(seen).toContain("device-added");

    unsubscribe();
    unsubscribe();
    expect((await service.renameDevice(owner.secret, panel.device.id, "New name")).ok).toBe(true);
    expect(seen).not.toContain("device-renamed");
  });

  it("destroy clears timers and forbids late effects", async () => {
    const h = await makeHarness();
    const service = await h.preparedService();
    await service.issueSetupPinForLocalDisplay();
    const events: AccessChangeEvent[] = [];
    service.subscribeAccessChange((e) => events.push(e));
    service.destroy();
    service.destroy();
    expect(service.getStatus().state).toBe("destroyed");
    expect(h.timers.every((t) => t.cleared || t.fired)).toBe(true);
    expectError(await service.redeemInvite("042317", "Late"), "destroyed");
    h.fireTimers();
    await Promise.resolve();
    expect(events).toEqual([]);
  });
});

describe("I1 lifecycle regressions", () => {
  it("denies an old principal after revocation", async () => {
    const h = await makeHarness();
    const s = await h.preparedService();
    const owner = await h.enrollOwner(s);
    const panel = await h.enroll(s, owner.secret, "panel", "Panel");
    const principal = s.authenticate(panel.secret);
    expect((await s.revokeDevice(owner.secret, panel.device.id)).ok).toBe(true);
    expect(s.hasPermission(principal, "devices.list")).toBe(false);
  });

  it("rejects copied roles and invalidates the former owner's permissions", async () => {
    const h = await makeHarness();
    const s = await h.preparedService();
    const owner = await h.enrollOwner(s);
    const panel = await h.enroll(s, owner.secret, "panel", "Panel");
    const old = s.authenticate(owner.secret);
    const p = await s.proposeOwnershipTransfer(owner.secret, panel.device.id);
    if (!p.ok) throw new Error("proposal failed");
    expect((await s.acceptOwnershipTransfer(panel.secret, p.value.proposalId)).ok).toBe(true);
    expect(s.hasPermission(old, "access.invite")).toBe(false);
    expect(s.hasPermission({ ...s.authenticate(panel.secret) }, "access.invite")).toBe(false);
    expect(s.hasPermission(s.authenticate(panel.secret), "access.invite")).toBe(true);
    expect(s.hasPermission(s.authenticate(panel.secret), "device.logoutOwn")).toBe(false);
  });

  it("handles non-ASCII input as a failed PIN attempt", async () => {
    const h = await makeHarness();
    const s = await h.preparedService();
    await s.issueSetupPinForLocalDisplay();
    expect(
      expectError(await s.redeemInvite("１２３４５６", "Phone"), "invalid-pin").attemptsRemaining,
    ).toBe(4);
  });

  it("tracks the last live tab independently of enrolment", async () => {
    const h = await makeHarness();
    const s = await h.preparedService();
    const owner = await h.enrollOwner(s);
    const id = owner.device.id;
    const online = () => {
      const result = s.listDevices(owner.secret);
      return result.ok && result.value[0]?.connected;
    };
    expect(online()).toBe(false);
    s.setDeviceConnected(id, true, "one");
    s.setDeviceConnected(id, true, "two");
    s.setDeviceConnected(id, false, "one");
    s.setDeviceConnected(id, false, "one");
    expect(online()).toBe(true);
    s.setDeviceConnected(id, false, "two");
    expect(online()).toBe(false);
  });

  it("a stale timer cannot detach the current timer from cleanup", async () => {
    const h = await makeHarness();
    const s = await h.preparedService();
    await s.issueSetupPinForLocalDisplay();
    await s.cancelSetupInvite();
    await s.issueSetupPinForLocalDisplay();
    h.timers[0]?.callback();
    s.destroy();
    expect(h.timers[1]?.cleared).toBe(true);
  });
});
