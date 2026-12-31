import { request as httpRequest } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { io as clientIo, type Socket } from "socket.io-client";
import { SOCKET_EVENTS, type AccessSetupPayload } from "@miroli/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { ACCESS_FILE_NAME, AccessStorage } from "../src/access/index.js";
import { runAccessInit } from "../src/accessInit.js";
import { PRIMARY_FILE_NAME } from "../src/configuration/index.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";

let built: BuiltApp | undefined;
const clients: Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  if (built) {
    await built.close();
    built = undefined;
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-i2-"));
  dirs.push(dir);
  return dir;
}

async function start(dir: string): Promise<{ address: string; port: number }> {
  built = await buildApp({ logger: false, dataDir: dir });
  const address = await built.app.listen({ host: "127.0.0.1", port: 0 });
  return { address, port: Number(new URL(address).port) };
}

interface CallResult {
  status: number;
  body: Record<string, unknown>;
  text: string;
  setCookie: string | undefined;
}

async function call(
  base: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    secret?: string;
    origin?: string | false;
    action?: string | false;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  if (method !== "GET") {
    headers["Content-Type"] = options.contentType ?? "application/json";
    if (options.action !== false) headers["X-Miroli-Action"] = options.action ?? "access";
    if (options.origin !== false) headers.Origin = options.origin ?? base;
  } else if (options.origin !== undefined && options.origin !== false) {
    headers.Origin = options.origin;
  }
  if (options.secret !== undefined) headers.Cookie = sessionCookieHeader(options.secret);
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(method !== "GET" ? { body: JSON.stringify(options.body ?? {}) } : {}),
    redirect: "manual",
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return {
    status: response.status,
    body,
    text,
    setCookie: response.headers.get("set-cookie") ?? undefined,
  };
}

function secretFromSetCookie(setCookie: string | undefined): string {
  const match = /miroli_session=([^;]+)/.exec(setCookie ?? "");
  if (!match?.[1]) throw new Error(`no session cookie in ${setCookie ?? ""}`);
  return match[1];
}

async function internalPin(): Promise<string> {
  const result = await built!.accessService.readActivePinForLocalDisplay();
  if (!result.ok || result.value === undefined) throw new Error("no internal PIN");
  return result.value.pin;
}

async function redeem(
  base: string,
  pin: string,
  name: string,
): Promise<{ secret: string; deviceId: string; role: string }> {
  const res = await call(base, "/api/v1/access/redeem", { body: { pin, name } });
  expect(res.status, res.text).toBe(200);
  const device = res.body.device as { id: string; role: string };
  return { secret: secretFromSetCookie(res.setCookie), deviceId: device.id, role: device.role };
}

async function ownerSession(dir: string): Promise<string> {
  return prepareOwnerAccess(dir);
}

function connectSocket(
  url: string,
  kind: string,
  secret?: string,
  transports: string[] = ["websocket"],
  onSocket?: (socket: Socket) => void,
): Promise<Socket> {
  const socket = clientIo(url, {
    query: { kind },
    transports,
    reconnection: false,
    autoConnect: false,
    ...(secret !== undefined ? { extraHeaders: { Cookie: sessionCookieHeader(secret) } } : {}),
  });
  clients.push(socket);
  onSocket?.(socket);
  socket.connect();
  return new Promise((resolve, reject) => {
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", reject);
    setTimeout(() => reject(new Error("socket connect timed out")), 10_000).unref?.();
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() <= deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function onceEvent<T>(socket: Socket, event: string, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting ${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function settle(ms = 250): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function lanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

describe("MC-003I2 store states", () => {
  it("missing store: session closed, management denied, local display still served", async () => {
    const dir = await tempDir();
    const { address } = await start(dir);
    const session = await call(address, "/api/v1/access/session");
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({ state: "closed", authenticated: false, device: null });
    expect(session.body.protectionEnabled).toBeNull();
    const status = await call(address, "/api/v1/configuration/status");
    expect(status.status).toBe(403);
    expect(status.body.code).toBe("forbidden");
    const retry = await call(address, "/api/v1/configuration/retry", {
      body: {},
      action: "retry",
    });
    expect(retry.status).toBe(403);
    const redeemRes = await call(address, "/api/v1/access/redeem", {
      body: { pin: "123456", name: "Гость" },
    });
    expect(redeemRes.status).toBe(503);
    expect(redeemRes.body.code).toBe("access-unavailable");
    const health = await call(address, "/api/v1/health");
    expect(health.status).toBe(200);
    // Local display keeps working against the (recovery) configuration stream.
    const states: Array<{ status: string }> = [];
    await connectSocket(address, "display", undefined, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.displayState, (p: { status: string }) => states.push(p));
    });
    await waitFor(() => states.length > 0, "recovery state");
    expect(states[0]!.status).toBe("recovery");
  });

  it("invalid store: closed without granting anything, health still ok", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "access"), { recursive: true });
    await writeFile(join(dir, "access", ACCESS_FILE_NAME), "not json", "utf8");
    const { address } = await start(dir);
    const session = await call(address, "/api/v1/access/session");
    expect(session.body).toMatchObject({ state: "closed", authenticated: false });
    expect((await call(address, "/api/v1/configuration/status")).status).toBe(403);
    expect((await call(address, "/api/v1/health")).status).toBe(200);
  });

  it("access:init prepares once, refuses a second time and prints no PIN", async () => {
    const dir = await tempDir();
    const storage = new AccessStorage(join(dir, "access", ACCESS_FILE_NAME));
    const logs: string[] = [];
    expect(await runAccessInit({ storage, log: (m) => logs.push(m), errorLog: () => {} })).toBe(0);
    expect(logs.join(" ")).not.toMatch(/\d{6}/);
    expect(await runAccessInit({ storage, log: () => {}, errorLog: () => {} })).toBe(1);
    const again = await new AccessStorage(join(dir, "access", ACCESS_FILE_NAME)).prepareNew();
    expect(again.status).toBe("already-exists");
  });
});

describe("MC-003I2 first assignment over HTTP", () => {
  it("prepared store: local display sees the PIN, browser redeems it, cookie persists restart", async () => {
    const dir = await tempDir();
    const storage = new AccessStorage(join(dir, "access", ACCESS_FILE_NAME));
    expect((await storage.prepareNew()).status).toBe("saved");
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify({ schemaVersion: 1 }), "utf8");
    const { address } = await start(dir);

    const session = await call(address, "/api/v1/access/session");
    expect(session.body).toMatchObject({ state: "setup-pending", hasOwner: false });
    expect((await call(address, "/api/v1/configuration/status")).status).toBe(403);

    // The verified local display receives the separate setup channel.
    const setupEvents: AccessSetupPayload[] = [];
    const display = await connectSocket(address, "display", undefined, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.accessSetup, (p: AccessSetupPayload) => setupEvents.push(p));
    });
    await waitFor(() => setupEvents.length > 0, "setup event");
    const setup = setupEvents[0]!;
    const pin = await internalPin();
    expect(setup.pin).toBe(pin);
    expect(setup.pin).toMatch(/^\d{6}$/);
    expect(setup.role).toBe("owner");
    if (setup.panelUrl !== null) {
      expect(setup.panelUrl).not.toContain("127.0.0.1");
      expect(setup.panelUrl).not.toContain("localhost");
    }

    // Wrong PIN counts against the budget; correct PIN wins exactly once.
    const wrong = await call(address, "/api/v1/access/redeem", {
      body: { pin: pin === "000000" ? "111111" : "000000", name: "Гость" },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ code: "invalid-pin", attemptsRemaining: 4 });
    expect(wrong.setCookie).toBeUndefined();

    const [a, b] = await Promise.all([
      call(address, "/api/v1/access/redeem", { body: { pin, name: "Телефон А" } }),
      call(address, "/api/v1/access/redeem", { body: { pin, name: "Телефон Б" } }),
    ]);
    const winners = [a, b].filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    const win = winners[0]!;
    expect(win.setCookie).toContain("HttpOnly");
    expect(win.setCookie).toContain("SameSite=Strict");
    expect(win.setCookie).toContain("Path=/");
    expect(win.setCookie).toContain("Max-Age=");
    expect(win.text).not.toContain(pin);
    const secret = secretFromSetCookie(win.setCookie);
    expect(win.text).not.toContain(secret);

    // The setup code disappears from the local screen after redemption.
    await waitFor(() => setupEvents.some((p) => p.pin === null), "setup cleared");
    expect(setupEvents[setupEvents.length - 1]!.generation).toBeGreaterThan(setup.generation);

    // Re-redeeming from the already-authenticated profile changes nothing.
    const again = await call(address, "/api/v1/access/redeem", {
      body: { pin: "999999", name: "Ещё раз" },
      secret,
    });
    expect(again.status).toBe(200);
    expect(again.setCookie).toBeUndefined();

    const devices = await call(address, "/api/v1/access/devices", { secret });
    expect(devices.status).toBe(200);
    const list = devices.body.devices as Array<{ role: string; name: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ role: "owner" });
    expect(devices.text).not.toContain(secret);

    const status = await call(address, "/api/v1/configuration/status", { secret });
    expect(status.status).toBe(200);

    // Restart: the same cookie keeps working on the same store.
    await built!.close();
    built = undefined;
    const restarted = await start(dir);
    const session2 = await call(restarted.address, "/api/v1/access/session", { secret });
    expect(session2.body).toMatchObject({ authenticated: true, state: "ready" });
    expect((await call(restarted.address, "/api/v1/configuration/status", { secret })).status).toBe(
      200,
    );
    display.disconnect();
  });

  it("exhausting PIN attempts locks out even the correct code", async () => {
    const dir = await tempDir();
    await new AccessStorage(join(dir, "access", ACCESS_FILE_NAME)).prepareNew();
    const { address } = await start(dir);
    const pin = await internalPin();
    const setup: AccessSetupPayload[] = [];
    await connectSocket(address, "display", undefined, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.accessSetup, (p: AccessSetupPayload) => setup.push(p));
    });
    await waitFor(() => setup.some((p) => p.pin === pin), "active setup");
    const wrongPin = pin === "000000" ? "111111" : "000000";
    let last = await call(address, "/api/v1/access/redeem", { body: { pin: wrongPin, name: "Г" } });
    for (let i = 0; i < 4; i++) {
      last = await call(address, "/api/v1/access/redeem", { body: { pin: wrongPin, name: "Г" } });
    }
    expect(last.body).toMatchObject({ code: "invalid-pin", attemptsRemaining: 0 });
    expect(typeof last.body.lockoutUntil).toBe("string");
    const locked = await call(address, "/api/v1/access/redeem", { body: { pin, name: "Г" } });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe("pin-rate-limited");
    await waitFor(() => setup.at(-1)?.pin === null, "lockout clears setup");
  });
});

describe("MC-003I2 transport and CSRF gates", () => {
  it("rejects missing Origin/action, wrong media type, query and extra fields without side effects", async () => {
    const dir = await tempDir();
    const secret = await ownerSession(dir);
    const { address } = await start(dir);
    const pin = "123456";

    expect(
      (await call(address, "/api/v1/access/redeem", { body: { pin, name: "X" }, origin: false }))
        .status,
    ).toBe(403);
    expect(
      (await call(address, "/api/v1/access/redeem", { body: { pin, name: "X" }, action: false }))
        .status,
    ).toBe(403);
    expect(
      (
        await call(address, "/api/v1/access/redeem", {
          body: { pin, name: "X" },
          contentType: "text/plain",
        })
      ).status,
    ).toBe(415);
    expect(
      (await call(address, "/api/v1/access/redeem?admin=1", { body: { pin, name: "X" } })).status,
    ).toBe(400);
    const extra = await call(address, "/api/v1/access/redeem", {
      body: { pin, name: "X", role: "owner" },
    });
    expect(extra.status).toBe(400);
    // None of the rejected attempts consumed the PIN budget via a session:
    // the owner session is untouched and no new device appeared.
    const devices = await call(address, "/api/v1/access/devices", { secret });
    expect((devices.body.devices as unknown[]).length).toBe(1);
    // Mismatched Origin on a read is refused too.
    expect(
      (await call(address, "/api/v1/access/devices", { secret, origin: "http://evil.example" }))
        .status,
    ).toBe(403);
  });

  it("duplicate session cookies are hard-refused, never guest-degraded, and do not consume the PIN", async () => {
    const dir = await tempDir();
    const secret = await ownerSession(dir);
    const { address } = await start(dir);
    const dup = `miroli_session=${secret}; miroli_session=${secret}`;
    const res = await call(address, "/api/v1/access/session", { headers: { Cookie: dup } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("forbidden");

    // Even in open mode an ambiguous cookie grants no guest rights.
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: false },
      secret,
    });
    const status = await call(address, "/api/v1/configuration/status", {
      headers: { Cookie: dup },
    });
    expect(status.status).toBe(403);
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: true },
      secret,
    });

    // A duplicated-cookie redeem attempt is refused before the PIN is touched.
    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret });
    const pin = await internalPin();
    const badRedeem = await call(address, "/api/v1/access/redeem", {
      body: { pin, name: "Гость" },
      headers: { Cookie: dup },
    });
    expect(badRedeem.status).toBe(403);
    expect(badRedeem.setCookie).toBeUndefined();
    const good = await redeem(address, pin, "Панель");
    expect(good.role).toBe("panel");
  });
});

describe("MC-003I2 device management matrix", () => {
  it("owner/panel/guest/display rights, invites, revocation, logout, protection, transfer", async () => {
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address } = await start(dir);

    // Guest (protection on): nothing but own session state.
    expect((await call(address, "/api/v1/access/devices")).status).toBe(403);
    expect((await call(address, "/api/v1/configuration/status")).status).toBe(403);
    const guestSession = await call(address, "/api/v1/access/session");
    expect(guestSession.body).toMatchObject({ authenticated: false, inviteAvailable: false });
    expect(guestSession.text).not.toContain("proposalId");

    // Owner invites a panel; the PIN never travels back over HTTP.
    const invite = await call(address, "/api/v1/access/invites", {
      body: { role: "panel" },
      secret: ownerSecret,
    });
    expect(invite.status).toBe(200);
    expect(invite.text).not.toMatch(/"pin"/);
    const panelPin = await internalPin();
    const secondInvite = await call(address, "/api/v1/access/invites", {
      body: { role: "panel" },
      secret: ownerSecret,
    });
    expect(secondInvite.body.code).toBe("invite-already-active");

    const panel = await redeem(address, panelPin, "Панель");
    expect(panel.role).toBe("panel");

    // Panel rights: list + self rename + config; no admin.
    expect((await call(address, "/api/v1/access/devices", { secret: panel.secret })).status).toBe(
      200,
    );
    expect(
      (await call(address, "/api/v1/configuration/status", { secret: panel.secret })).status,
    ).toBe(200);
    expect(
      (
        await call(address, `/api/v1/access/devices/${panel.deviceId}/rename`, {
          body: { name: "Панель новая" },
          secret: panel.secret,
        })
      ).status,
    ).toBe(200);
    const ownerId = (await call(address, "/api/v1/access/session", { secret: ownerSecret })).body
      .device as { id: string };
    expect(
      (
        await call(address, `/api/v1/access/devices/${ownerId.id}/rename`, {
          body: { name: "Взлом" },
          secret: panel.secret,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(address, "/api/v1/access/invites", {
          body: { role: "panel" },
          secret: panel.secret,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(address, "/api/v1/access/protection", {
          body: { protectionEnabled: false },
          secret: panel.secret,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(address, `/api/v1/access/devices/${ownerId.id}/revoke`, {
          body: {},
          secret: ownerSecret,
        })
      ).body.code,
    ).toBe("sole-owner");
    expect(
      (await call(address, "/api/v1/access/logout", { body: {}, secret: ownerSecret })).body.code,
    ).toBe("sole-owner");

    // Cancelled invite cannot be redeemed (fresh invite for the display).
    const inv2 = await call(address, "/api/v1/access/invites", {
      body: { role: "display" },
      secret: ownerSecret,
    });
    expect(inv2.status).toBe(200);
    const displayPin = await internalPin();
    expect(
      (await call(address, "/api/v1/access/invites/cancel", { body: {}, secret: ownerSecret }))
        .status,
    ).toBe(200);
    const cancelledRedeem = await call(address, "/api/v1/access/redeem", {
      body: { pin: displayPin, name: "Экран" },
    });
    expect(cancelledRedeem.status).toBe(409);

    // Protection off: guests get ordinary manage only.
    expect(
      (
        await call(address, "/api/v1/access/protection", {
          body: { protectionEnabled: false },
          secret: ownerSecret,
        })
      ).status,
    ).toBe(200);
    expect((await call(address, "/api/v1/configuration/status")).status).toBe(200);
    expect((await call(address, "/api/v1/access/devices")).status).toBe(403);
    expect(
      (
        await call(address, "/api/v1/access/protection", {
          body: { protectionEnabled: true },
          secret: ownerSecret,
        })
      ).status,
    ).toBe(200);
    expect((await call(address, "/api/v1/configuration/status")).status).toBe(403);

    // Panel logout clears its cookie and removes the device.
    const logout = await call(address, "/api/v1/access/logout", { body: {}, secret: panel.secret });
    expect(logout.status).toBe(200);
    expect(logout.setCookie).toContain("Max-Age=0");
    expect(
      (await call(address, "/api/v1/access/session", { secret: panel.secret })).body.authenticated,
    ).toBe(false);
  });

  it("ownership transfer needs the chosen panel; roles swap atomically", async () => {
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address } = await start(dir);

    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret: ownerSecret });
    const panelA = await redeem(address, await internalPin(), "Панель А");
    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret: ownerSecret });
    const panelB = await redeem(address, await internalPin(), "Панель Б");

    const aChanges: Array<{ reason: string }> = [];
    await connectSocket(address, "control-panel", panelA.secret, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.accessChanged, (p: { reason: string }) => aChanges.push(p));
    });

    const proposed = await call(address, "/api/v1/access/ownership/propose", {
      body: { targetDeviceId: panelA.deviceId },
      secret: ownerSecret,
    });
    expect(proposed.status).toBe(200);
    await waitFor(
      () => aChanges.some((c) => c.reason === "transfer-changed"),
      "transfer-changed notify",
    );
    expect(JSON.stringify(aChanges)).not.toContain("proposalId");
    const proposalId = (proposed.body.ownershipTransfer as { proposalId: string }).proposalId;

    // The other panel sees no proposal and cannot accept it.
    const bSession = await call(address, "/api/v1/access/session", { secret: panelB.secret });
    expect(bSession.body.ownershipTransfer).toBeNull();
    expect(
      (
        await call(address, "/api/v1/access/ownership/accept", {
          body: { proposalId },
          secret: panelB.secret,
        })
      ).status,
    ).toBe(403);
    // A forged proposal id is unavailable.
    expect(
      (
        await call(address, "/api/v1/access/ownership/accept", {
          body: { proposalId: "00000000-0000-0000-0000-000000000000" },
          secret: panelA.secret,
        })
      ).body.code,
    ).toBe("transfer-unavailable");

    expect(
      (
        await call(address, "/api/v1/access/ownership/accept", {
          body: { proposalId },
          secret: panelA.secret,
        })
      ).status,
    ).toBe(200);
    const aNow = (await call(address, "/api/v1/access/session", { secret: panelA.secret })).body
      .device as {
      role: string;
    };
    const ownerNow = (await call(address, "/api/v1/access/session", { secret: ownerSecret })).body
      .device as {
      role: string;
    };
    expect(aNow.role).toBe("owner");
    expect(ownerNow.role).toBe("panel");
    await waitFor(
      () => aChanges.some((c) => c.reason === "ownership-transferred"),
      "ownership-transferred notify",
    );
    // The old owner lost admin rights without reconnecting.
    expect(
      (
        await call(address, "/api/v1/access/invites", {
          body: { role: "panel" },
          secret: ownerSecret,
        })
      ).status,
    ).toBe(403);
  });

  it("revoke-others ends every non-owner session in one operation", async () => {
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address } = await start(dir);
    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret: ownerSecret });
    const panel = await redeem(address, await internalPin(), "Панель");
    const res = await call(address, "/api/v1/access/revoke-others", {
      body: {},
      secret: ownerSecret,
    });
    expect(res.status).toBe(200);
    expect(res.body.revokedDeviceIds).toEqual([panel.deviceId]);
    expect(
      (await call(address, "/api/v1/access/session", { secret: panel.secret })).body.authenticated,
    ).toBe(false);
    expect(
      (await call(address, "/api/v1/access/session", { secret: ownerSecret })).body.authenticated,
    ).toBe(true);
  });
});

describe("MC-003I2 Socket.IO session binding", () => {
  it("revocation disconnects live panel sockets; multiple tabs share one device presence", async () => {
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address } = await start(dir);
    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret: ownerSecret });
    const panel = await redeem(address, await internalPin(), "Панель");

    const tab1 = await connectSocket(address, "control-panel", panel.secret, [
      "polling",
      "websocket",
    ]);
    const tab2 = await connectSocket(address, "control-panel", panel.secret, [
      "polling",
      "websocket",
    ]);
    await settle(150);
    let devices = await call(address, "/api/v1/access/devices", { secret: ownerSecret });
    const mine = (devices.body.devices as Array<{ id: string; connected: boolean }>).find(
      (d) => d.id === panel.deviceId,
    );
    expect(mine?.connected).toBe(true);

    const revokedPromise = onceEvent<{ reason: string }>(tab1, SOCKET_EVENTS.accessRevoked);
    const disconnectedPromise = onceEvent(tab2, "disconnect");
    expect(
      (
        await call(address, `/api/v1/access/devices/${panel.deviceId}/revoke`, {
          body: {},
          secret: ownerSecret,
        })
      ).status,
    ).toBe(200);
    expect((await revokedPromise).reason).toBe("revoked");
    await disconnectedPromise;
    await settle(150);
    devices = await call(address, "/api/v1/access/devices", { secret: ownerSecret });
    expect(
      (devices.body.devices as Array<{ id: string }>).some((d) => d.id === panel.deviceId),
    ).toBe(false);
  });

  it("screen test requires a managing panel and a currently deliverable display", async () => {
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address } = await start(dir);
    let stateCount = 0;
    const display = await connectSocket(address, "display", undefined, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.displayState, () => {
        stateCount += 1;
      });
    });
    await waitFor(() => stateCount > 0, "display state");

    const guest = await connectSocket(address, "control-panel");
    guest.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 1 });
    await settle(250);
    let received = 0;
    display.on(SOCKET_EVENTS.screenTest, () => {
      received += 1;
    });
    const ownerPanel = await connectSocket(address, "control-panel", ownerSecret);
    ownerPanel.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 2 });
    await settle(250);
    expect(received).toBe(1);
  });

  it("LAN: network display gets page but no setup event while invite active; guest panel only in open mode", async (ctx) => {
    const lan = lanAddress();
    if (lan === undefined) return ctx.skip();
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address, port } = await start(dir);
    // Rebind on all interfaces for a genuinely non-loopback peer socket.
    await built!.close();
    built = await buildApp({ logger: false, dataDir: dir });
    await built.app.listen({ host: "0.0.0.0", port });
    const lanBase = `http://${lan}:${port}`;

    await call(address, "/api/v1/access/invites", {
      body: { role: "display" },
      secret: ownerSecret,
    });
    const displayDevice = await redeem(address, await internalPin(), "Второй экран");

    // A NEW invite becomes active; the local screen provably receives its PIN…
    await call(address, "/api/v1/access/invites", { body: { role: "panel" }, secret: ownerSecret });
    const activePin = await internalPin();
    const localSetup: AccessSetupPayload[] = [];
    await connectSocket(address, "display", undefined, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.accessSetup, (p: AccessSetupPayload) => localSetup.push(p));
    });
    await waitFor(() => localSetup.some((p) => p.pin === activePin), "local setup pin");

    // …while the network display socket receives NO setup event at all,
    // and no management change notifications either.
    const netStates: Array<{ status: string }> = [];
    const netSetup: AccessSetupPayload[] = [];
    const netChanged: unknown[] = [];
    const netDisplay = await connectSocket(
      lanBase,
      "display",
      displayDevice.secret,
      ["websocket"],
      (socket) => {
        socket.on(SOCKET_EVENTS.accessSetup, (p: AccessSetupPayload) => netSetup.push(p));
        socket.on(SOCKET_EVENTS.accessChanged, (p: unknown) => netChanged.push(p));
        socket.on(SOCKET_EVENTS.displayState, (p: { status: string }) => netStates.push(p));
      },
    );
    await waitFor(() => netStates.length > 0, "network display state");
    expect(netStates[0]!.status).toBe("recovery");
    await settle(300);
    expect(netSetup).toEqual([]);

    // Cancelling the invite notifies panels, clears the local code, and
    // still never reaches the network display.
    const ownerChanges: Array<{ reason: string }> = [];
    await connectSocket(address, "control-panel", ownerSecret, ["websocket"], (socket) => {
      socket.on(SOCKET_EVENTS.accessChanged, (p: { reason: string }) => ownerChanges.push(p));
    });
    await call(address, "/api/v1/access/invites/cancel", { body: {}, secret: ownerSecret });
    await waitFor(
      () => ownerChanges.some((c) => c.reason === "invite-changed"),
      "invite-changed notify",
    );
    await waitFor(() => localSetup.at(-1)?.pin === null, "local setup cleared on cancel");
    await settle(200);
    expect(netSetup).toEqual([]);
    expect(netChanged).toEqual([]);
    netDisplay.disconnect();

    // Revoked while away: the same cookie is refused at the transport on
    // reconnect (the client clears its page on this confirmed refusal —
    // covered by displaySyncClient admission tests).
    await call(address, `/api/v1/access/devices/${displayDevice.deviceId}/revoke`, {
      body: {},
      secret: ownerSecret,
    });
    await expect(connectSocket(lanBase, "display", displayDevice.secret)).rejects.toThrow();

    // Guest panel from LAN: refused while protection is on…
    await expect(connectSocket(lanBase, "control-panel")).rejects.toThrow();
    // …admitted with ordinary rights only while protection is off…
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: false },
      secret: ownerSecret,
    });
    const guestStates: unknown[] = [];
    const guest = await connectSocket(
      lanBase,
      "control-panel",
      undefined,
      ["websocket"],
      (socket) => {
        socket.on(SOCKET_EVENTS.displayState, (p: unknown) => guestStates.push(p));
      },
    );
    const guestPolling = await connectSocket(lanBase, "control-panel", undefined, ["polling"]);
    guestPolling.disconnect();
    // …including screenTest, but never display:state…
    const localDisplay = await connectSocket(address, "display");
    const testSeen = onceEvent<{ requestedAt: number }>(localDisplay, SOCKET_EVENTS.screenTest);
    guest.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 42 });
    await expect(testSeen).resolves.toEqual({ requestedAt: 42 });
    await settle(200);
    expect(guestStates).toEqual([]);
    // …and enabling protection drops the open guest panel socket.
    const guestGone = onceEvent(guest, "disconnect");
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: true },
      secret: ownerSecret,
    });
    await guestGone;

    // HTTP over LAN works with the matching Host; a spoofed Host is refused.
    const session = await call(lanBase, "/api/v1/access/session", { secret: ownerSecret });
    expect(session.body.authenticated).toBe(true);
    const spoofed = await rawGet(port, "/api/v1/access/session", {
      Host: "evil.example",
      Cookie: sessionCookieHeader(ownerSecret),
    });
    expect(spoofed).toBe(403);
  });

  it("LAN R1: a revoked panel secret degrades to an open-mode guest on HTTP and Socket.IO alike", async (ctx) => {
    const lan = lanAddress();
    if (lan === undefined) return ctx.skip();
    const dir = await tempDir();
    const ownerSecret = await ownerSession(dir);
    const { address, port } = await start(dir);
    await built!.close();
    built = await buildApp({ logger: false, dataDir: dir });
    await built.app.listen({ host: "0.0.0.0", port });
    const lanBase = `http://${lan}:${port}`;

    await call(address, "/api/v1/access/invites", {
      body: { role: "panel" },
      secret: ownerSecret,
    });
    const panel = await redeem(address, await internalPin(), "Панель R1");
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: false },
      secret: ownerSecret,
    });
    await call(address, `/api/v1/access/devices/${panel.deviceId}/revoke`, {
      body: {},
      secret: ownerSecret,
    });

    // HTTP: the stale cookie is an unknown principal — guest rights only.
    const session = await call(lanBase, "/api/v1/access/session", { secret: panel.secret });
    expect(session.body).toMatchObject({
      authenticated: false,
      protectionEnabled: false,
      device: null,
    });
    expect(
      (await call(lanBase, "/api/v1/configuration/status", { secret: panel.secret })).status,
    ).toBe(200);
    expect((await call(lanBase, "/api/v1/access/devices", { secret: panel.secret })).status).toBe(
      403,
    );

    // Socket.IO: the same stale secret is admitted as an open-mode guest
    // panel on websocket and polling, with screenTest but no display:state.
    const guestStates: unknown[] = [];
    const guest = await connectSocket(
      lanBase,
      "control-panel",
      panel.secret,
      ["websocket"],
      (socket) => {
        socket.on(SOCKET_EVENTS.displayState, (p: unknown) => guestStates.push(p));
      },
    );
    const guestPolling = await connectSocket(lanBase, "control-panel", panel.secret, ["polling"]);
    guestPolling.disconnect();
    const localDisplay = await connectSocket(address, "display");
    const testSeen = onceEvent<{ requestedAt: number }>(localDisplay, SOCKET_EVENTS.screenTest);
    guest.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 43 });
    await expect(testSeen).resolves.toEqual({ requestedAt: 43 });
    await settle(200);
    expect(guestStates).toEqual([]);

    // Re-enabling protection drops the stale-secret guest socket at once,
    // and the same secret is then refused on reconnect.
    const guestGone = onceEvent(guest, "disconnect");
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: true },
      secret: ownerSecret,
    });
    await guestGone;
    await expect(connectSocket(lanBase, "control-panel", panel.secret)).rejects.toThrow();

    // In open mode the stale secret still buys no display stream.
    await call(address, "/api/v1/access/protection", {
      body: { protectionEnabled: false },
      secret: ownerSecret,
    });
    await expect(connectSocket(lanBase, "display", panel.secret)).rejects.toThrow();
  });
});

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

it("access:init refuses a previously prepared directory after store loss", async () => {
  const dir = await tempDir();
  const storage = new AccessStorage(join(dir, "access", ACCESS_FILE_NAME));
  const options = { storage, log: () => {}, errorLog: () => {} };
  expect(await runAccessInit(options)).toBe(0);
  await rm(storage.filePath);
  expect(await runAccessInit(options)).toBe(1);
  expect(await storage.read()).toEqual({ status: "missing" });
});

it("never delivers panel management events to a display profile", async () => {
  const dir = await tempDir();
  const secret = await ownerSession(dir);
  const { address } = await start(dir);
  const invite = () =>
    call(address, "/api/v1/access/invites", { secret, body: { role: "display" } });
  await invite();
  const screen = await redeem(address, await internalPin(), "Screen");
  const events: unknown[] = [];
  await connectSocket(address, "control-panel", screen.secret, ["websocket"], (socket) => {
    socket.on(SOCKET_EVENTS.accessChanged, (data) => events.push(data));
  });
  expect((await invite()).status).toBe(200);
  expect(
    (
      await call(address, "/api/v1/access/protection", {
        secret,
        body: { protectionEnabled: false },
      })
    ).status,
  ).toBe(200);
  await settle();
  expect(events).toEqual([]);
});
