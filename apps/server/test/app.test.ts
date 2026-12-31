import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { io as clientIo, type Socket } from "socket.io-client";
import { SOCKET_EVENTS } from "@miroli/shared";
import packageJson from "../package.json" with { type: "json" };
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";

let built: BuiltApp | undefined;
let ownerSecret: string | undefined;
let lastDataDir: string | undefined;
const clients: Socket[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  if (built) {
    await built.close();
    built = undefined;
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function testApp(extra: Parameters<typeof buildApp>[0] = {}): Promise<BuiltApp> {
  const dir = extra.dataDir ?? mkdtempSync(join(tmpdir(), "miroli-app-data-"));
  if (extra.dataDir === undefined) tempDirs.push(dir);
  ownerSecret = await prepareOwnerAccess(dir);
  lastDataDir = dir;
  return buildApp({ logger: false, dataDir: dir, ...extra });
}

async function listen(builtApp: BuiltApp): Promise<string> {
  const address = await builtApp.app.listen({ host: "127.0.0.1", port: 0 });
  return address;
}

function connectClient(origin: string, kind?: string): Promise<Socket> {
  const socket = clientIo(origin, {
    query: kind ? { kind } : {},
    transports: ["websocket"],
    reconnection: false,
    ...(kind === "control-panel" && ownerSecret !== undefined
      ? { extraHeaders: { Cookie: sessionCookieHeader(ownerSecret) } }
      : {}),
  });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", reject);
  });
}

function waitForEvent<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve) => {
    socket.once(event, (payload: T) => resolve(payload));
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

function connectReconnectingClient(origin: string, kind: string): Promise<Socket> {
  const socket = clientIo(origin, {
    query: { kind },
    transports: ["websocket"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 100,
    reconnectionDelayMax: 500,
    ...(kind === "control-panel" && ownerSecret !== undefined
      ? { extraHeaders: { Cookie: sessionCookieHeader(ownerSecret) } }
      : {}),
  });
  clients.push(socket);
  return withTimeout(
    new Promise<Socket>((resolve, reject) => {
      socket.on("connect", () => resolve(socket));
      socket.on("connect_error", reject);
    }),
    10_000,
    `${kind} initial connect`,
  );
}

function waitForNextConnect(socket: Socket): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve) => socket.once("connect", () => resolve())),
    10_000,
    "automatic reconnect",
  );
}

describe("health endpoint", () => {
  it("returns status and version from package metadata", async () => {
    built = await testApp();
    const response = await built.app.inject({ method: "GET", url: "/api/v1/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", version: packageJson.version });
  });
});

describe("backend lifecycle", () => {
  it("starts on a dynamic port, serves health, and stops cleanly", async () => {
    built = await testApp();
    const address = await listen(built);
    const response = await fetch(`${address}/api/v1/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok", version: packageJson.version });
    await built.close();
    built = undefined;
    await expect(fetch(`${address}/api/v1/health`)).rejects.toThrow();
  });
});

describe("socket.io screen test relay", () => {
  it("forwards control-panel requests only to display clients", async () => {
    built = await testApp();
    const address = await listen(built);

    const display = await connectClient(address, "display");
    const control = await connectClient(address, "control-panel");
    const other = await connectClient(address, "tv");
    const anonymous = await connectClient(address);

    const requestedAt = 1234567890;
    const displayPromise = waitForEvent<{ requestedAt: number }>(display, SOCKET_EVENTS.screenTest);
    let otherReceived = false;
    let anonymousReceived = false;
    other.on(SOCKET_EVENTS.screenTest, () => {
      otherReceived = true;
    });
    anonymous.on(SOCKET_EVENTS.screenTest, () => {
      anonymousReceived = true;
    });

    control.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt });
    await expect(displayPromise).resolves.toEqual({ requestedAt });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(otherReceived).toBe(false);
    expect(anonymousReceived).toBe(false);
  });

  it("ignores screen test requests not sent by a control-panel client", async () => {
    built = await testApp();
    const address = await listen(built);

    const display = await connectClient(address, "display");
    let received = false;
    display.on(SOCKET_EVENTS.screenTest, () => {
      received = true;
    });
    display.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(received).toBe(false);
  });
});

describe("reconnection after backend shutdown", () => {
  it("clients automatically reconnect to a new backend on the same port (regression: no io server disconnect)", async () => {
    built = await testApp();
    const address = await listen(built);
    const port = Number(new URL(address).port);

    const display = await connectReconnectingClient(address, "display");
    const control = await connectReconnectingClient(address, "control-panel");

    const firstExpected = waitForEvent<{ requestedAt: number }>(display, SOCKET_EVENTS.screenTest);
    control.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 111 });
    await expect(withTimeout(firstExpected, 10_000, "first screen:test delivery")).resolves.toEqual(
      { requestedAt: 111 },
    );

    // Register reconnect listeners before shutdown; no manual connect().
    const displayReconnect = waitForNextConnect(display);
    const controlReconnect = waitForNextConnect(control);

    await withTimeout(built.close(), 5_000, "first backend close");
    await withTimeout(built.close(), 5_000, "repeated backend close (idempotent)");
    built = undefined;

    // Same data directory (and thus the same owner session) across the
    // simulated restart, like a real backend restart on one mirror.
    const restart = await testApp({ dataDir: lastDataDir as string });
    built = restart;
    const restartedAddress = await restart.app.listen({ host: "127.0.0.1", port });
    expect(restartedAddress).toBe(`http://127.0.0.1:${port}`);

    await Promise.all([displayReconnect, controlReconnect]);
    expect(display.active).toBe(true);
    expect(control.active).toBe(true);

    const secondExpected = waitForEvent<{ requestedAt: number }>(display, SOCKET_EVENTS.screenTest);
    control.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 222 });
    await expect(
      withTimeout(secondExpected, 10_000, "screen:test delivery after reconnect"),
    ).resolves.toEqual({ requestedAt: 222 });
  });
});

describe("static files", () => {
  it("serves control-panel at / and display at /display/ without swallowing the API", async () => {
    const root = mkdtempSync(join(tmpdir(), "miroli-static-"));
    tempDirs.push(root);
    const controlDir = join(root, "control");
    const displayDir = join(root, "display");
    mkdirSync(join(displayDir, "assets"), { recursive: true });
    mkdirSync(controlDir, { recursive: true });
    writeFileSync(join(controlDir, "index.html"), "control-index", "utf8");
    writeFileSync(join(displayDir, "index.html"), "display-index", "utf8");
    writeFileSync(join(displayDir, "assets", "app.js"), "display-js", "utf8");

    built = await testApp({
      staticDirs: { controlPanelDir: controlDir, displayDir },
    });

    expect((await built.app.inject({ url: "/" })).body).toBe("control-index");
    expect((await built.app.inject({ url: "/display/" })).body).toBe("display-index");
    expect((await built.app.inject({ url: "/display/assets/app.js" })).body).toBe("display-js");
    const health = await built.app.inject({ url: "/api/v1/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok", version: packageJson.version });
  });

  const displayDist = join(process.cwd(), "..", "display", "dist", "index.html");
  const controlDist = join(process.cwd(), "..", "control-panel", "dist", "index.html");

  it.skipIf(!existsSync(displayDist) || !existsSync(controlDist))(
    "serves the real built frontends",
    async () => {
      built = await testApp({
        staticDirs: {
          controlPanelDir: join(process.cwd(), "..", "control-panel", "dist"),
          displayDir: join(process.cwd(), "..", "display", "dist"),
        },
      });
      const control = await built.app.inject({ url: "/" });
      const display = await built.app.inject({ url: "/display/" });
      expect(control.statusCode).toBe(200);
      expect(control.body).toContain("<html");
      expect(display.statusCode).toBe(200);
      expect(display.body).toContain("<html");
    },
  );
});
