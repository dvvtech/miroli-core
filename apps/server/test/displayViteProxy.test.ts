import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SOCKET_EVENTS, type DisplayState, type ScreenTestPayload } from "@miroli/shared";
import { io as clientIo, type Socket } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";
import { createDefaultConfiguration, PRIMARY_FILE_NAME } from "../src/configuration/index.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const DISPLAY_VITE_PORT = 5174;
const PANEL_VITE_PORT = 5173;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let built: BuiltApp | undefined;
let ownerSecret: string | undefined;
const clients: Socket[] = [];
let viteChildren: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  for (const child of viteChildren.splice(0)) {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve(undefined);
      else {
        child.once("exit", resolve);
        setTimeout(resolve, 3000).unref?.();
      }
    });
  }
  if (built) {
    await built.close();
    built = undefined;
  }
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function startBackend(): Promise<{ address: string; port: number }> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-vite-proxy-"));
  tempDirs.push(dir);
  const config = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: () => PAGE_A });
  config.revision = 8;
  config.activePageId = PAGE_A;
  config.pages = [
    {
      id: PAGE_A,
      name: "A",
      background: { color: "#000000" },
      autoRotation: { enabled: true, intervalSeconds: null },
      widgets: [],
    },
    {
      id: PAGE_B,
      name: "B",
      background: { color: "#111111" },
      autoRotation: { enabled: true, intervalSeconds: null },
      widgets: [],
    },
  ];
  await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(config));
  ownerSecret = await prepareOwnerAccess(dir);
  built = await buildApp({ logger: false, dataDir: dir, devDisplayIps: [] });
  const address = await built.app.listen({ host: "127.0.0.1", port: 0 });
  return { address, port: Number(new URL(address).port) };
}

async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: "/", method: "GET" },
      (response) => {
        response.resume();
        resolve(false);
      },
    );
    request.on("error", () => resolve(true));
    request.end();
    setTimeout(() => resolve(true), 3000).unref?.();
  });
}

interface ViteHandle {
  child: ChildProcess;
  origin: string;
}

async function startVite(
  appName: string,
  port: number,
  backendAddress: string,
  pagePath: string,
): Promise<ViteHandle | undefined> {
  if (!(await portIsFree(port))) return undefined;
  const viteBin = join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  const child = spawn(process.execPath, [viteBin, "--port", String(port), "--strictPort"], {
    cwd: join(repoRoot, "apps", appName),
    env: { ...process.env, MIROLI_BACKEND_ORIGIN: backendAddress },
    stdio: ["ignore", "pipe", "pipe"],
  });
  viteChildren.push(child);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      if (output.includes("already in use")) return undefined;
      throw new Error(`vite ${appName} exited early:\n${output}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}${pagePath}`);
      if (response.status < 500) return { child, origin: `http://127.0.0.1:${port}` };
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`vite ${appName} did not start:\n${output}`);
}

async function stopVite(handle: ViteHandle): Promise<void> {
  viteChildren = viteChildren.filter((child) => child !== handle.child);
  handle.child.kill();
  await new Promise((resolve) => {
    if (handle.child.exitCode !== null) resolve(undefined);
    else {
      handle.child.once("exit", resolve);
      setTimeout(resolve, 3000).unref?.();
    }
  });
}

function trackSocket(socket: Socket): {
  states: DisplayState[];
  testEvents: ScreenTestPayload[];
  errors: string[];
} {
  const tracked = {
    states: [] as DisplayState[],
    testEvents: [] as ScreenTestPayload[],
    errors: [] as string[],
  };
  socket.on(SOCKET_EVENTS.displayState, (state: DisplayState) => tracked.states.push(state));
  socket.on(SOCKET_EVENTS.screenTest, (payload: ScreenTestPayload) =>
    tracked.testEvents.push(payload),
  );
  socket.on("connect_error", (error: Error) => tracked.errors.push(error.message));
  return tracked;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function connectThrough(
  origin: string,
  options: { kind: string; transports: string[]; extraHeaders?: Record<string, string> },
): Promise<{ socket: Socket; tracked: ReturnType<typeof trackSocket> }> {
  const socket = clientIo(origin, {
    autoConnect: false,
    reconnection: false,
    timeout: 5000,
    transports: options.transports,
    query: { kind: options.kind },
    ...(options.extraHeaders ? { extraHeaders: options.extraHeaders } : {}),
  });
  clients.push(socket);
  const tracked = trackSocket(socket);
  socket.connect();
  return { socket, tracked };
}

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

describe("real Vite proxy delivery (D9)", () => {
  it("delivers display snapshots through the Display Vite proxy on a custom backend port", async (ctx) => {
    const { address } = await startBackend();
    const vite = await startVite("display", DISPLAY_VITE_PORT, address, "/display/");
    if (!vite) return ctx.skip();
    try {
      for (const transports of [["websocket"], ["polling"], ["polling", "websocket"]]) {
        const { socket, tracked } = await connectThrough(vite.origin, {
          kind: "display",
          transports: [...transports],
        });
        await waitFor(() => socket.connected, "connected through display proxy");
        await waitFor(() => tracked.states.length === 1, "snapshot through display proxy");
        expect(tracked.states[0]).toMatchObject({ status: "ready", sequence: 1, revision: 8 });
        socket.disconnect();
      }

      const upgrade = await connectThrough(vite.origin, {
        kind: "display",
        transports: ["polling", "websocket"],
      });
      await waitFor(() => upgrade.tracked.states.length === 1, "upgrade snapshot");
      expect(built?.displayStateService.selectPage(PAGE_B)).toBe("changed");
      await waitFor(() => upgrade.tracked.states.length === 2, "update through proxy");
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(upgrade.tracked.states.map((state) => state.sequence)).toEqual([1, 2]);

      // Entry guard: foreign Origin and foreign Host never reach the backend.
      const evilOrigin = await rawGet(
        DISPLAY_VITE_PORT,
        "/socket.io/?EIO=4&transport=polling&kind=display",
        { origin: "https://evil.example" },
      );
      expect(evilOrigin).toBe(404);
      const evilHost = await rawGet(
        DISPLAY_VITE_PORT,
        "/socket.io/?EIO=4&transport=polling&kind=display",
        { host: "evil.example:5174" },
      );
      // Refused at the Vite entry (its own host check or our bypass), never proxied.
      expect(evilHost).toBeGreaterThanOrEqual(400);

      const evilClient = await connectThrough(vite.origin, {
        kind: "display",
        transports: ["websocket"],
        extraHeaders: { Origin: "https://evil.example" },
      });
      await waitFor(() => evilClient.tracked.errors.length > 0, "evil origin rejected at proxy");
      expect(evilClient.tracked.states).toEqual([]);
    } finally {
      await stopVite(vite);
    }
  }, 90_000);

  it("never opens the display stream through the control-panel Vite proxy", async (ctx) => {
    const { address } = await startBackend();
    const displayVite = await startVite("display", DISPLAY_VITE_PORT, address, "/display/");
    if (!displayVite) return ctx.skip();
    const panelVite = await startVite("control-panel", PANEL_VITE_PORT, address, "/");
    if (!panelVite) {
      await stopVite(displayVite);
      return ctx.skip();
    }
    try {
      // A legitimate display through its own proxy is the barrier.
      const display = await connectThrough(displayVite.origin, {
        kind: "display",
        transports: ["websocket"],
      });
      await waitFor(() => display.tracked.states.length === 1, "barrier display snapshot");

      for (const transports of [["websocket"], ["polling"]]) {
        const attempt = await connectThrough(panelVite.origin, {
          kind: "display",
          transports: [...transports],
        });
        await waitFor(
          () => attempt.tracked.errors.length > 0,
          "display kind refused at panel proxy",
        );
        expect(attempt.tracked.states).toEqual([]);
        attempt.socket.disconnect();
      }

      // Direct entry-guard proof for polling without any Origin.
      const rawStatus = await rawGet(
        PANEL_VITE_PORT,
        "/socket.io/?EIO=4&transport=polling&kind=display",
        {},
      );
      expect(rawStatus).toBe(404);

      // The panel itself still works through its proxy and can test the screen.
      const panel = await connectThrough(panelVite.origin, {
        kind: "control-panel",
        transports: ["websocket"],
        extraHeaders: { Cookie: sessionCookieHeader(ownerSecret!) },
      });
      await waitFor(() => panel.socket.connected, "panel connected through proxy");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(panel.tracked.states).toEqual([]);
      panel.socket.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 123 });
      await waitFor(() => display.tracked.testEvents.length === 1, "screen test across proxies");
      expect(display.tracked.testEvents[0]).toEqual({ requestedAt: 123 });
    } finally {
      await stopVite(panelVite);
      await stopVite(displayVite);
    }
  }, 90_000);

  it("proxies /api mutations from the dev panel origin and refuses foreign origins", async (ctx) => {
    const { address } = await startBackend();
    const panelVite = await startVite("control-panel", PANEL_VITE_PORT, address, "/");
    if (!panelVite) return ctx.skip();
    try {
      const postRedeem = async (origin: string): Promise<number> => {
        const response = await fetch(`${panelVite.origin}/api/v1/access/redeem`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Miroli-Action": "access",
            Origin: origin,
          },
          body: JSON.stringify({ pin: "000000", name: "Гость" }),
        });
        await response.text();
        return response.status;
      };
      // The legitimate dev-panel origin reaches the backend gate (a domain
      // answer — here: no active invite — not a transport refusal).
      expect(await postRedeem(panelVite.origin)).toBe(409);
      // A foreign Origin is refused at the proxy entry guard (never a
      // domain answer from the backend).
      expect(await postRedeem("http://evil.example")).toBe(404);
    } finally {
      await stopVite(panelVite);
    }
  }, 90_000);
});
