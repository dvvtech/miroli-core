import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SOCKET_EVENTS,
  type MiroliConfiguration,
  type PageConfiguration,
  type ScreenTestPayload,
} from "@miroli/shared";
import { io as clientIo } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";
import {
  createDefaultConfiguration,
  DEFAULT_WIDGET_STYLE,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
} from "../src/configuration/index.js";
import {
  createDisplaySyncClient,
  type DisplaySyncClient,
  type DisplaySyncSnapshot,
} from "../../display/src/sync/displaySyncClient.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const WIDGET = "c07ad522-7a8a-4043-829d-e40c4e6d2234";

const clients: DisplaySyncClient[] = [];
let ownerSecret: string | undefined;
const apps: BuiltApp[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function pageA(): PageConfiguration {
  return {
    id: PAGE_A,
    name: "Page A",
    background: { color: "#000000" },

    autoRotation: { enabled: true, intervalSeconds: null },

    widgets: [
      {
        id: WIDGET,
        type: "miroli.clock",
        settingsVersion: 1,
        name: "Clock",
        visible: true,
        layouts: {
          landscape: {
            x: 0,
            y: 0,
            width: 400,
            height: 150,
            zIndex: 0,
            locked: false,
            source: "user",
          },
        },
        style: { ...DEFAULT_WIDGET_STYLE },
        settings: { showSeconds: true },
      },
    ],
  };
}

function pageB(): PageConfiguration {
  return {
    id: PAGE_B,
    name: "Page B",
    background: { color: "#111111" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets: [],
  };
}

function baseConfig(revision = 8): MiroliConfiguration {
  const config = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: () => PAGE_A });
  config.revision = revision;
  config.device.language = "ru-RU";
  config.activePageId = PAGE_A;
  config.pages = [pageA(), pageB()];
  return config;
}

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-sync-client-"));
  tempDirs.push(dir);
  return dir;
}

async function startApp(
  dir: string,
  port = 0,
): Promise<{ built: BuiltApp; address: string; port: number }> {
  ownerSecret = await prepareOwnerAccess(dir);
  const built = await buildApp({ logger: false, dataDir: dir });
  apps.push(built);
  const address = await built.app.listen({ host: "127.0.0.1", port });
  return { built, address, port: Number(new URL(address).port) };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Rig {
  client: DisplaySyncClient;
  pages: { pageId: string; sequence: number; streamId: string; revision: number }[];
  snapshots: DisplaySyncSnapshot[];
  screenTests: ScreenTestPayload[];
}

function makeClient(address: string): Rig {
  const pages: Rig["pages"] = [];
  const snapshots: DisplaySyncSnapshot[] = [];
  const screenTests: ScreenTestPayload[] = [];
  const client = createDisplaySyncClient({
    url: address,
    // Deterministic frame delivery without requiring a browser rAF.
    environment: {
      requestFrame: (callback) => setTimeout(callback, 0),
      cancelFrame: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      isHidden: () => false,
      onVisibilityChange: () => () => undefined,
    },
    onPage: (state) =>
      pages.push({
        pageId: state.page.id,
        sequence: state.sequence,
        streamId: state.streamId,
        revision: state.revision,
      }),
    onStateChange: (snapshot) => snapshots.push(snapshot),
    onScreenTest: (payload) => screenTests.push(payload),
  });
  clients.push(client);
  return { client, pages, snapshots, screenTests };
}

async function emitScreenTest(address: string, requestedAt: number): Promise<void> {
  const panel = clientIo(address, {
    autoConnect: false,
    reconnection: false,
    transports: ["websocket"],
    query: { kind: "control-panel" },
    ...(ownerSecret !== undefined
      ? { extraHeaders: { Cookie: sessionCookieHeader(ownerSecret) } }
      : {}),
  });
  try {
    panel.connect();
    await waitFor(() => panel.connected, "panel connect");
    panel.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt });
    // Give the packet time to flush before disconnecting the panel.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    panel.disconnect();
  }
}

describe("display sync client against a real backend", () => {
  it("receives the first page, a page switch, screen:test, then resyncs after a backend restart on the same port", async () => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
    const first = await startApp(dir);
    const rig = makeClient(first.address);
    rig.client.start();

    await waitFor(() => rig.pages.length === 1, "first page");
    expect(rig.pages[0]).toMatchObject({ pageId: PAGE_A, sequence: 1, revision: 8 });
    expect(rig.client.getSnapshot().status).toBe("ready");
    const firstStream = rig.pages[0]?.streamId;
    expect(firstStream).toBeTruthy();

    expect(first.built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => rig.pages.length === 2, "page B");
    expect(rig.pages[1]).toMatchObject({ pageId: PAGE_B, sequence: 2 });

    await emitScreenTest(first.address, 99);
    await waitFor(() => rig.screenTests.length === 1, "screen test");
    expect(rig.screenTests[0]).toEqual({ requestedAt: 99 });
    expect(rig.client.getSnapshot().lastAcceptedState?.sequence).toBe(2);

    // Stop the backend: the shown page stays, synchronisation is lost.
    await first.built.close();
    apps.splice(apps.indexOf(first.built), 1);
    await waitFor(() => rig.client.getSnapshot().status === "disconnected", "disconnect");
    expect(rig.client.getSnapshot().lastShownReadyState?.page.id).toBe(PAGE_B);
    expect(rig.pages).toHaveLength(2);

    // Return the backend on the same port without restarting the client.
    const second = await startApp(dir, first.port);
    await waitFor(() => rig.pages.length === 3, "page after restart");
    expect(rig.pages[2]).toMatchObject({ pageId: PAGE_A, sequence: 1, revision: 8 });
    expect(rig.pages[2]?.streamId).not.toBe(firstStream);
    expect(rig.client.getSnapshot().status).toBe("ready");
    expect(rig.client.getSnapshot().syncLostAt).toBeUndefined();

    rig.client.stop();
    await second.built.close();
    apps.splice(apps.indexOf(second.built), 1);
  });

  it("starts in recovery, answers screen:test there, and turns ready after the backend retry", async () => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), "broken");
    await writeFile(join(dir, BACKUP_FILE_NAME), "bad");
    const { address } = await startApp(dir);
    const rig = makeClient(address);
    rig.client.start();

    await waitFor(() => rig.client.getSnapshot().status === "recovery", "recovery status");
    expect(rig.pages).toEqual([]);
    expect(rig.client.getSnapshot()).toMatchObject({
      hasShownPage: false,
      confirmedStatus: "recovery",
    });

    await emitScreenTest(address, 7);
    await waitFor(() => rig.screenTests.length === 1, "screen test in recovery");
    expect(rig.screenTests).toEqual([{ requestedAt: 7 }]);
    expect(rig.client.getSnapshot().status).toBe("recovery");

    // The client itself never retries configuration loading; the panel
    // route does, and the already connected display turns ready.
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
    const response = await fetch(`${address}/api/v1/configuration/retry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-miroli-action": "retry",
        ...(ownerSecret !== undefined ? { Cookie: sessionCookieHeader(ownerSecret) } : {}),
        Origin: new URL(address).origin,
      },
      body: "{}",
    });
    expect(response.status).toBe(200);
    await waitFor(() => rig.pages.length === 1, "ready after retry");
    expect(rig.pages[0]).toMatchObject({ pageId: PAGE_A, sequence: 2, revision: 8 });
    expect(rig.client.getSnapshot().status).toBe("ready");

    rig.client.stop();
  });
});
