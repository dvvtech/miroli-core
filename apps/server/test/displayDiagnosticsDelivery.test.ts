import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseDisplayDiagnosticsSnapshot,
  SOCKET_EVENTS,
  type DisplayState,
  type DisplayWidgetDiagnostic,
  type MiroliConfiguration,
  type PageConfiguration,
} from "@miroli/shared";
import { io as clientIo, type Socket } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";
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

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const WIDGET = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const AT = "2026-01-15T10:00:05.000Z";

let apps: BuiltApp[] = [];
let ownerSecret: string | undefined;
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

async function startApp(): Promise<{ built: BuiltApp; address: string }> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-diag-delivery-"));
  tempDirs.push(dir);
  await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
  ownerSecret = await prepareOwnerAccess(dir);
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

async function settle(ms = 200): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface Tracked {
  socket: Socket;
  states: DisplayState[];
  resyncs: { streamId: string; displaySequence: number }[];
  otherDiagnostics: unknown[];
}

function connectRaw(address: string, kind?: string): Tracked {
  const socket = clientIo(address, {
    autoConnect: false,
    reconnection: false,
    timeout: 5000,
    transports: ["websocket"],
    ...(kind !== undefined ? { query: { kind } } : {}),
    ...(kind === "control-panel" && ownerSecret !== undefined
      ? { extraHeaders: { Cookie: sessionCookieHeader(ownerSecret) } }
      : {}),
  });
  clients.push(socket);
  const tracked: Tracked = { socket, states: [], resyncs: [], otherDiagnostics: [] };
  socket.on(SOCKET_EVENTS.displayState, (state: DisplayState) => tracked.states.push(state));
  socket.on(SOCKET_EVENTS.displayDiagnosticsResync, (payload) => tracked.resyncs.push(payload));
  socket.on("panel:diagnostics:snapshot", (...args: unknown[]) =>
    tracked.otherDiagnostics.push(args),
  );
  socket.on("panel:diagnostics:changed", (...args: unknown[]) =>
    tracked.otherDiagnostics.push(args),
  );
  socket.connect();
  return tracked;
}

function diagRecord(overrides: Partial<DisplayWidgetDiagnostic> = {}): DisplayWidgetDiagnostic {
  return {
    instanceId: WIDGET,
    type: "miroli.clock",
    state: "active",
    health: "ok",
    code: null,
    retryAttempt: null,
    retryAt: null,
    stateChangedAt: AT,
    ...overrides,
  };
}

function sendSnapshot(
  socket: Socket,
  state: DisplayState,
  seq: number,
  widgets: DisplayWidgetDiagnostic[],
): void {
  socket.emit(SOCKET_EVENTS.displayDiagnosticsSnapshot, {
    streamId: state.streamId,
    displaySequence: state.sequence,
    diagnosticsSequence: seq,
    widgets,
  });
}

describe("MC-003H3 real Backend reception over Socket.IO", () => {
  it("keeps diagnostics isolated between buildApp instances", async () => {
    const first = await startApp();
    const second = await startApp();
    const display = connectRaw(first.address, "display");
    await waitFor(() => display.states.length === 1, "state");
    sendSnapshot(display.socket, display.states[0]!, 1, [diagRecord()]);
    await waitFor(
      () => first.built.displayDiagnostics.getSnapshot().connections[0]?.status === "ready",
      "first app ready",
    );
    expect(second.built.displayDiagnostics.getSnapshot().connections).toEqual([]);
  });

  it("keeps two Displays' health for the same UUID independent; resync is addressed to one", async () => {
    const { built, address } = await startApp();
    const d1 = connectRaw(address, "display");
    await waitFor(() => d1.states.length === 1, "d1 state");
    const d2 = connectRaw(address, "display");
    await waitFor(() => d2.states.length === 1, "d2 state");
    const state = d1.states[0]!;

    sendSnapshot(d1.socket, state, 1, [diagRecord()]);
    sendSnapshot(d2.socket, state, 1, [diagRecord({ health: "error", code: "widget-error" })]);
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections.every((c) => c.status === "ready"),
      "both ready",
    );
    const snapshot = built.displayDiagnostics.getSnapshot();
    expect(snapshot.connections).toHaveLength(2);
    expect(new Set(snapshot.connections.map((c) => c.key)).size).toBe(2);
    expect(snapshot.connections.map((c) => c.widgets[0]?.health).sort()).toEqual(["error", "ok"]);

    // A gap on d1 only: resync goes to d1 alone; d2 stays ready.
    d1.socket.emit(SOCKET_EVENTS.displayDiagnosticsChanged, {
      streamId: state.streamId,
      displaySequence: state.sequence,
      diagnosticsSequence: 7,
      upserted: [diagRecord({ health: "warning", code: "data-stale" })],
      removed: [],
    });
    await waitFor(() => d1.resyncs.length === 1, "d1 resync");
    await settle(200);
    expect(d1.resyncs[0]).toEqual({ streamId: state.streamId, displaySequence: state.sequence });
    expect(d2.resyncs).toEqual([]);
    const after = built.displayDiagnostics.getSnapshot();
    expect(after.connections.filter((c) => c.status === "unknown")).toHaveLength(1);
    expect(after.connections.filter((c) => c.status === "ready")).toHaveLength(1);

    // d1 recovers with a full snapshot; screen-test routing is untouched.
    sendSnapshot(d1.socket, state, 8, [diagRecord({ health: "warning", code: "data-stale" })]);
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections.every((c) => c.status === "ready"),
      "d1 recovered",
    );
    const panel = connectRaw(address, "control-panel");
    await waitFor(() => panel.socket.connected, "panel connected");
    const tests: unknown[] = [];
    d2.socket.on(SOCKET_EVENTS.screenTest, (p: unknown) => tests.push(p));
    panel.socket.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 5 });
    await waitFor(() => tests.length === 1, "screen test");
    expect(tests[0]).toEqual({ requestedAt: 5 });
  });

  it("panel, role-less and unknown clients cannot publish diagnostics or receive resync", async () => {
    const { built, address } = await startApp();
    const display = connectRaw(address, "display");
    await waitFor(() => display.states.length === 1, "display state");
    const state = display.states[0]!;
    const panel = connectRaw(address, "control-panel");
    const anonymous = connectRaw(address);
    const unknown = connectRaw(address, "tv");
    await waitFor(
      () => panel.socket.connected && anonymous.socket.connected && unknown.socket.connected,
      "others connected",
    );

    for (const other of [panel, anonymous, unknown]) {
      sendSnapshot(other.socket, state, 1, [diagRecord()]);
      other.socket.emit(SOCKET_EVENTS.displayDiagnosticsChanged, {
        streamId: state.streamId,
        displaySequence: state.sequence,
        diagnosticsSequence: 1,
        upserted: [diagRecord()],
        removed: [],
      });
      other.socket.emit("panel:diagnostics:subscribe", {});
    }
    await settle(300);
    const snapshot = built.displayDiagnostics.getSnapshot();
    expect(snapshot.connections).toHaveLength(1); // only the admitted display
    expect(snapshot.connections[0]?.status).toBe("unknown");
    expect(panel.resyncs).toEqual([]);
    expect(anonymous.resyncs).toEqual([]);
    expect(unknown.resyncs).toEqual([]);
    expect(panel.otherDiagnostics).toEqual([]);
    expect(display.states).toHaveLength(1);
  });

  it("page switch through selectPage resets the pair; disconnect removes the connection", async () => {
    const { built, address } = await startApp();
    const removedKeys: string[] = [];
    built.displayDiagnostics.subscribe((n) => {
      if (n.type === "removed") removedKeys.push(n.connectionKey);
    });
    const display = connectRaw(address, "display");
    await waitFor(() => display.states.length === 1, "state A");
    const stateA = display.states[0]!;
    sendSnapshot(display.socket, stateA, 1, [diagRecord()]);
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections[0]?.status === "ready",
      "ready A",
    );
    const key = built.displayDiagnostics.getSnapshot().connections[0]?.key;

    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => display.states.length === 2, "state B");
    const stateB = display.states[1]!;
    // Backend immediately expects the new pair; the old pair's snapshot is stale.
    expect(built.displayDiagnostics.getSnapshot().connections[0]).toMatchObject({
      status: "unknown",
      widgets: [],
    });
    sendSnapshot(display.socket, stateA, 2, [diagRecord()]);
    await settle(150);
    expect(built.displayDiagnostics.getSnapshot().connections[0]?.status).toBe("unknown");
    // Empty page B snapshot under the new pair is a valid ready.
    sendSnapshot(display.socket, stateB, 1, []);
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections[0]?.status === "ready",
      "ready B",
    );

    display.socket.disconnect();
    await waitFor(() => built.displayDiagnostics.getSnapshot().connections.length === 0, "removed");
    expect(removedKeys).toEqual([key]);
  });

  it("an authority-violating packet is dropped whole and answered with one resync", async () => {
    const { built, address } = await startApp();
    const display = connectRaw(address, "display");
    await waitFor(() => display.states.length === 1, "state");
    const state = display.states[0]!;
    const seen: string[] = [];
    built.displayDiagnostics.subscribe((n) => {
      if (n.type === "changed") seen.push(`${n.status}:${n.widgets.map((w) => w.type).join(",")}`);
    });
    display.socket.emit(SOCKET_EVENTS.displayDiagnosticsSnapshot, {
      streamId: state.streamId,
      displaySequence: state.sequence,
      diagnosticsSequence: 1,
      widgets: [diagRecord({ type: "miroli.unknown-type" })], // page says miroli.clock
    });
    await waitFor(() => display.resyncs.length === 1, "resync after authority mismatch");
    await settle(150);
    expect(display.resyncs).toHaveLength(1);
    expect(built.displayDiagnostics.getSnapshot().connections[0]).toMatchObject({
      status: "unknown",
      widgets: [],
    });
    expect(seen.some((s) => s.includes("unknown-type"))).toBe(false);
    // The shared parser agrees the shape itself was fine; authority is the Backend's layer.
    expect(
      parseDisplayDiagnosticsSnapshot({
        streamId: state.streamId,
        displaySequence: state.sequence,
        diagnosticsSequence: 1,
        widgets: [diagRecord({ type: "miroli.unknown-type" })],
      }).success,
    ).toBe(true);
  });
});

class ManualSource implements DisplayDiagnosticsSource {
  records = new Map<string, DisplayDiagnosticsRecord>();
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
  set(rec: DisplayDiagnosticsRecord): void {
    this.records.set(rec.instanceId, rec);
    for (const listener of [...this.#listeners]) listener({ upserted: [rec], removed: [] });
  }
}

describe("MC-003H3 end-to-end: real sync client against the real Backend", () => {
  it("publishes snapshot, update, page-switch snapshot and removal through Socket.IO", async () => {
    const { built, address } = await startApp();
    const source = new ManualSource();
    const applied: string[] = [];
    const client = createDisplaySyncClient({
      url: address,
      environment: {
        requestFrame: (callback) => setTimeout(callback, 0),
        cancelFrame: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        isHidden: () => false,
        onVisibilityChange: () => () => undefined,
      },
      diagnosticsSource: source,
      onPage: (state) => {
        applied.push(state.page.id);
        // The real Runtime drops the previous page's records on apply.
        if (state.page.id === PAGE_B) source.records.clear();
      },
    });
    syncClients.push(client);
    client.start();
    await waitFor(() => applied.length === 1, "page A applied");

    const rec = (
      health: "ok" | "warning",
      code: DisplayWidgetDiagnostic["code"],
    ): DisplayDiagnosticsRecord => ({
      instanceId: WIDGET,
      type: "miroli.clock",
      state: "active",
      health,
      code,
      retryAttempt: null,
      retryAt: null,
      stateChangedAt: AT,
    });
    source.set(rec("ok", null));
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections[0]?.widgets[0]?.health === "ok",
      "backend saw snapshot",
    );
    expect(built.displayDiagnostics.getSnapshot().connections[0]?.widgets).toEqual([
      expect.objectContaining({ health: "ok" }),
    ]);

    source.set(rec("warning", "data-stale"));
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections[0]?.widgets[0]?.health === "warning",
      "backend saw update",
    );

    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => applied.length === 2, "page B applied");
    await waitFor(
      () =>
        built.displayDiagnostics.getSnapshot().connections[0]?.status === "ready" &&
        built.displayDiagnostics.getSnapshot().connections[0]?.widgets.length === 0,
      "backend saw empty B snapshot",
    );

    const removed: string[] = [];
    built.displayDiagnostics.subscribe((n) => {
      if (n.type === "removed") removed.push(n.connectionKey);
    });
    client.stop();
    await waitFor(
      () => built.displayDiagnostics.getSnapshot().connections.length === 0,
      "backend removal",
    );
    expect(removed).toHaveLength(1);
  });
});
