import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SOCKET_EVENTS,
  type DisplayWidgetDiagnostic,
  type MiroliConfiguration,
  type PageConfiguration,
} from "@miroli/shared";
import { io as clientIo, type Socket } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import {
  createDefaultConfiguration,
  DEFAULT_WIDGET_STYLE,
  PRIMARY_FILE_NAME,
} from "../src/configuration/index.js";
import {
  createDisplaySyncClient,
  type DisplaySyncClient,
} from "../../display/src/sync/displaySyncClient.js";
import type {
  DisplayDiagnosticsChangePackage,
  DisplayDiagnosticsRecord,
  DisplayDiagnosticsSource,
} from "../../display/src/sync/diagnosticsPublisher.js";
import type { DisplayRestartSource } from "../../display/src/sync/restartCoordinator.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const WIDGET = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const AT = "2026-01-15T10:00:05.000Z";

let apps: BuiltApp[] = [];
const clients: Socket[] = [];
const syncClients: DisplaySyncClient[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of syncClients.splice(0)) client.stop();
  for (const client of clients.splice(0)) client.disconnect();
  for (const app of apps.splice(0)) await app.close();
  apps = [];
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

async function startApp(): Promise<{ built: BuiltApp; address: string }> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-restart-int-"));
  tempDirs.push(dir);
  const config: MiroliConfiguration = createDefaultConfiguration({
    timeZone: "Europe/Moscow",
    uuid: () => PAGE_A,
  });
  config.revision = 8;
  config.device.language = "ru-RU";
  config.activePageId = PAGE_A;
  config.pages = [pageA()];
  await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(config));
  const built = await buildApp({ logger: false, dataDir: dir });
  apps.push(built);
  const address = await built.app.listen({ host: "127.0.0.1", port: 0 });
  return { built, address };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function recordOf(state: DisplayDiagnosticsRecord["state"]): DisplayDiagnosticsRecord {
  return {
    instanceId: WIDGET,
    type: "miroli.clock",
    state,
    health: state === "active" ? "ok" : null,
    code: null,
    retryAttempt: null,
    retryAt: null,
    stateChangedAt: AT,
  };
}

/** One fake placed Runtime surface: diagnostics source + restart source. */
class FakePlacedInstance implements DisplayDiagnosticsSource, DisplayRestartSource {
  readonly records = new Map<string, DisplayDiagnosticsRecord>();
  readonly restartCalls: string[] = [];
  #listeners = new Set<(change: DisplayDiagnosticsChangePackage) => void>();

  getDiagnosticsSnapshot(): readonly DisplayDiagnosticsRecord[] {
    return [...this.records.values()];
  }
  subscribeDiagnostics(listener: (change: DisplayDiagnosticsChangePackage) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  setRecord(record: DisplayDiagnosticsRecord): void {
    this.records.set(record.instanceId, record);
    for (const listener of [...this.#listeners]) listener({ upserted: [record], removed: [] });
  }
  checkRestartInstance(
    instanceId: string,
  ): DisplayWidgetDiagnostic["state"] extends never
    ? never
    : "unsupported-state" | "instance-not-found" | null {
    const record = this.records.get(instanceId);
    if (record === undefined) return "instance-not-found";
    return record.state === "active" || record.state === "error" ? null : "unsupported-state";
  }
  restartInstance(instanceId: string): boolean {
    if (this.checkRestartInstance(instanceId) !== null) return false;
    this.restartCalls.push(instanceId);
    this.setRecord(recordOf("loading")); // new generation began, still loading
    return true;
  }
}

function connectRaw(address: string, kind: string, offers: unknown[]): Socket {
  const socket = clientIo(address, {
    autoConnect: false,
    reconnection: false,
    timeout: 5000,
    transports: ["websocket"],
    query: { kind },
  });
  clients.push(socket);
  socket.on(SOCKET_EVENTS.displayRestartOffer, (payload: unknown) => offers.push(payload));
  socket.connect();
  return socket;
}

describe("MC-003H4 end-to-end: real Backend, real sync client, observable restart", () => {
  it("restarts only the addressed instance on only the addressed socket and reports started early", async () => {
    const { built, address } = await startApp();
    const placed = new FakePlacedInstance();
    placed.records.set(WIDGET, recordOf("active"));
    const applied: string[] = [];
    const client = createDisplaySyncClient({
      url: address,
      environment: {
        requestFrame: (callback) => setTimeout(callback, 0),
        cancelFrame: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        isHidden: () => false,
        onVisibilityChange: () => () => undefined,
      },
      diagnosticsSource: placed,
      restartSource: placed,
      onPage: (state) => applied.push(state.page.id),
    });
    syncClients.push(client);
    client.start();
    await waitFor(() => applied.length === 1, "page applied");
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections[0]?.status === "ready",
      "backend diagnostics ready",
    );
    const connection = built.displayDiagnostics.getSnapshot().connections[0]!;
    const shown = built.displayStateService.getSnapshot();
    if (shown.status !== "ready") throw new Error("expected a ready snapshot");
    const pair = { streamId: shown.streamId, displaySequence: shown.sequence };

    // A second admitted Display and a control-panel socket watch for
    // addressivity: neither may ever see an offer.
    const otherOffers: unknown[] = [];
    const panelOffers: unknown[] = [];
    connectRaw(address, "display", otherOffers);
    const panel = connectRaw(address, "control-panel", panelOffers);
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections.length === 2,
      "second display connected",
    );

    // Incoming initiation attempts from Display/panel sockets do nothing.
    const stray = { ...pair, commandSequence: 1, instanceId: WIDGET };
    panel.emit(SOCKET_EVENTS.displayRestartOffer, stray);
    panel.emit(SOCKET_EVENTS.displayRestartConfirm, stray);
    panel.emit(SOCKET_EVENTS.displayRestartResult, {
      ...stray,
      outcome: "started",
      reason: null,
    });

    const outcome = await built.displayCommands.restartWidget({
      connectionKey: connection.key,
      ...pair,
      instanceId: WIDGET,
    });
    expect(outcome).toEqual({ status: "started", commandSequence: 1 });
    expect(placed.restartCalls).toEqual([WIDGET]); // exactly once, addressed
    expect(otherOffers).toEqual([]);
    expect(panelOffers).toEqual([]);

    // `started` arrived while the fake load is still gated in `loading`;
    // the H3 stream then independently delivers loading -> active.
    await waitFor(
      () =>
        built.displayDiagnostics.getSnapshot().connections.find((c) => c.key === connection.key)
          ?.widgets[0]?.state === "loading",
      "backend saw loading",
    );
    placed.setRecord(recordOf("active"));
    await waitFor(
      () =>
        built.displayDiagnostics.getSnapshot().connections.find((c) => c.key === connection.key)
          ?.widgets[0]?.state === "active",
      "backend saw active again",
    );

    // A stale expected pair is refused as such (never silently replaced).
    await expect(
      built.displayCommands.restartWidget({
        connectionKey: connection.key,
        streamId: pair.streamId,
        displaySequence: pair.displaySequence - 1,
        instanceId: WIDGET,
      }),
    ).resolves.toEqual({ status: "rejected", reason: "stale-state" });
    await expect(
      built.displayCommands.restartWidget({
        connectionKey: "display-gone",
        ...pair,
        instanceId: WIDGET,
      }),
    ).resolves.toEqual({ status: "disconnected" });
    expect(placed.restartCalls).toEqual([WIDGET]);
  });
});
