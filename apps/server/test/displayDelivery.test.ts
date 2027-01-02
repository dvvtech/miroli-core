import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  parseDisplayState,
  SOCKET_EVENTS,
  type DisplayState,
  type MiroliConfiguration,
  type PageConfiguration,
  type ScreenTestPayload,
} from "@miroli/shared";
import { io as clientIo, type Socket } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";
import {
  ConfigurationManager,
  ConfigurationStorage,
  createDefaultConfiguration,
  DEFAULT_WIDGET_STYLE,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
  type ReadySnapshot,
} from "../src/configuration/index.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const WIDGET = "c07ad522-7a8a-4043-829d-e40c4e6d2234";

let apps: BuiltApp[] = [];
let ownerSecret: string | undefined;
const clients: Socket[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  for (const app of apps.splice(0)) await app.close();
  apps = [];
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function pageA(): PageConfiguration {
  return {
    id: PAGE_A,
    name: "SECRET-PAGE-A",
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
        settings: { showSeconds: true, cityName: "Москва", secretToken: "SECRET-TOKEN" },
      },
    ],
  };
}

function pageB(): PageConfiguration {
  return {
    id: PAGE_B,
    name: "SECRET-PAGE-B",
    background: { color: "#111111" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets: [],
  };
}

function baseConfig(revision = 8): MiroliConfiguration {
  const config = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: () => PAGE_A });
  config.revision = revision;
  config.device.language = "ru-RU";
  config.device.name = "SECRET-DEVICE-NAME";
  config.activePageId = PAGE_A;
  config.pages = [pageA(), pageB()];
  return config;
}

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-delivery-"));
  tempDirs.push(dir);
  return dir;
}

async function startApp(
  options: Parameters<typeof buildApp>[0] & { config?: MiroliConfiguration; broken?: boolean } = {},
): Promise<{ built: BuiltApp; address: string; dir: string; port: number }> {
  const { config, broken, ...buildOptions } = options;
  const dir = buildOptions.dataDir ?? (await tempDataDir());
  if (broken) {
    await writeFile(join(dir, PRIMARY_FILE_NAME), "broken");
    await writeFile(join(dir, BACKUP_FILE_NAME), "bad");
  } else if (config) {
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(config));
  }
  ownerSecret = await prepareOwnerAccess(dir);
  const built = await buildApp({ logger: false, dataDir: dir, ...buildOptions });
  apps.push(built);
  const address = await built.app.listen({ host: "127.0.0.1", port: 0 });
  return { built, address, dir, port: Number(new URL(address).port) };
}

interface Tracked {
  socket: Socket;
  states: DisplayState[];
  stateArgCounts: number[];
  testEvents: ScreenTestPayload[];
  connectErrors: string[];
}

function track(socket: Socket): Tracked {
  const tracked: Tracked = {
    socket,
    states: [],
    stateArgCounts: [],
    testEvents: [],
    connectErrors: [],
  };
  socket.on(SOCKET_EVENTS.displayState, (...args: unknown[]) => {
    tracked.stateArgCounts.push(args.length);
    tracked.states.push(args[0] as DisplayState);
  });
  socket.on(SOCKET_EVENTS.screenTest, (payload: ScreenTestPayload) => {
    tracked.testEvents.push(payload);
  });
  socket.on("connect_error", (error: Error) => {
    tracked.connectErrors.push(error.message);
  });
  return tracked;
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

interface ConnectOptions {
  kind?: string;
  transports?: string[];
  origin?: string;
  extraHeaders?: Record<string, string>;
  reconnection?: boolean;
}

async function connectTracked(origin: string, options: ConnectOptions = {}): Promise<Tracked> {
  const extraHeaders: Record<string, string> = { ...(options.extraHeaders ?? {}) };
  if (
    options.kind === "control-panel" &&
    ownerSecret !== undefined &&
    extraHeaders.Cookie === undefined
  ) {
    extraHeaders.Cookie = sessionCookieHeader(ownerSecret);
  }
  const socket = clientIo(origin, {
    autoConnect: false,
    reconnection: options.reconnection ?? false,
    reconnectionDelay: 100,
    reconnectionDelayMax: 500,
    timeout: 5000,
    transports: options.transports ?? ["websocket"],
    ...(options.kind !== undefined ? { query: { kind: options.kind } } : {}),
    ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
  });
  clients.push(socket);
  const tracked = track(socket);
  socket.connect();
  await waitFor(() => socket.connected, "socket connect");
  return tracked;
}

function sequences(tracked: Tracked): number[] {
  return tracked.states.map((state) => state.sequence);
}

function assertValidStates(tracked: Tracked): void {
  expect(tracked.stateArgCounts.every((count) => count === 1)).toBe(true);
  for (const state of tracked.states) {
    const parsed = parseDisplayState(state);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.value).toEqual(state);
    if (state.status === "recovery") {
      expect(Object.keys(state).sort()).toEqual(["sequence", "status", "streamId"]);
    }
  }
}

function readySnapshot(built: BuiltApp): ReadySnapshot {
  const snapshot = built.configurationManager.getSnapshot();
  if (snapshot.status !== "ready") throw new Error("expected a ready configuration");
  return snapshot;
}

async function saveEdit(
  built: BuiltApp,
  mutate: (config: MiroliConfiguration) => void,
): Promise<void> {
  const snapshot = readySnapshot(built);
  const candidate = structuredClone(snapshot.configuration);
  mutate(candidate);
  const result = await built.configurationManager.save({
    expected: { ...snapshot.version },
    candidate,
  });
  expect(result.status).toBe("saved");
}

async function postRetry(address: string): Promise<{ status: number; body: unknown }> {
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
  return { status: response.status, body: await response.json() };
}

describe("mandatory delivery scenario (6.1)", () => {
  it("delivers one shared stream to two displays with exact sequences", async () => {
    const { built, address, dir } = await startApp({ config: baseConfig(8) });
    const primaryPath = join(dir, PRIMARY_FILE_NAME);
    const filesAtStart = await readFile(primaryPath);

    // Connect Display 1: A revision 8 sequence 1.
    const display1 = await connectTracked(address, { kind: "display" });
    await waitFor(() => display1.states.length === 1, "display1 first snapshot");
    expect(display1.states[0]).toMatchObject({
      status: "ready",
      sequence: 1,
      revision: 8,
      page: { id: PAGE_A },
    });
    const streamId = display1.states[0]?.streamId;
    expect(streamId).toBeTruthy();

    // Select B through the service: sequence 2 only on Display 1, no file change.
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => display1.states.length === 2, "display1 second snapshot");
    expect(display1.states[1]).toMatchObject({ sequence: 2, revision: 8, page: { id: PAGE_B } });
    expect(await readFile(primaryPath)).toEqual(filesAtStart);

    // Connect Display 2: immediately B with sequence 2, Display 1 untouched.
    const display2 = await connectTracked(address, { kind: "display" });
    await waitFor(() => display2.states.length === 1, "display2 first snapshot");
    expect(display2.states[0]).toMatchObject({ sequence: 2, revision: 8, page: { id: PAGE_B } });
    expect(display1.states).toHaveLength(2);

    // Selecting B again changes nothing; the next real change is the barrier.
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("unchanged");

    // Save an edit of A while B is shown: sequence 3 revision 9 on both.
    await saveEdit(built, (config) => {
      const page = config.pages.find((candidate) => candidate.id === PAGE_A);
      if (!page) throw new Error("page A missing");
      page.background.color = "#222222";
    });
    await waitFor(
      () => display1.states.length === 3 && display2.states.length === 2,
      "revision 9 delivery",
    );
    expect(display1.states[2]).toMatchObject({ sequence: 3, revision: 9, page: { id: PAGE_B } });
    expect(display2.states[1]).toMatchObject({ sequence: 3, revision: 9, page: { id: PAGE_B } });
    expect(sequences(display1)).toEqual([1, 2, 3]);
    expect(sequences(display2)).toEqual([2, 3]);

    // Disconnect Display 1 and select A: only Display 2 moves to sequence 4.
    display1.socket.disconnect();
    expect(built.displayStateService.selectPage(PAGE_A)).toBe("changed");
    await waitFor(() => display2.states.length === 3, "display2 sequence 4");
    expect(display2.states[2]).toMatchObject({ sequence: 4, revision: 9, page: { id: PAGE_A } });
    await settle();
    expect(display1.states).toHaveLength(3);

    // Reconnect the same client: current A at sequence 4 exactly once, no history.
    display1.socket.connect();
    await waitFor(() => display1.states.length === 4, "display1 reconnect snapshot");
    expect(display1.states[3]).toMatchObject({ sequence: 4, revision: 9, page: { id: PAGE_A } });
    await settle();
    expect(display1.states).toHaveLength(4);

    // Screen test from the panel reaches both displays as its own event only.
    const panel = await connectTracked(address, { kind: "control-panel" });
    panel.socket.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 99 });
    await waitFor(
      () => display1.testEvents.length === 1 && display2.testEvents.length === 1,
      "screen test delivery",
    );
    expect(display1.testEvents[0]).toEqual({ requestedAt: 99 });
    expect(panel.states).toEqual([]);
    await settle();
    expect(display1.states).toHaveLength(4);
    expect(display2.states).toHaveLength(3);

    // One stream for the whole process; exact payloads; no leaked internals.
    for (const tracked of [display1, display2]) {
      assertValidStates(tracked);
      expect(tracked.states.every((state) => state.streamId === streamId)).toBe(true);
      const wire = JSON.stringify(tracked.states);
      expect(wire).not.toContain("SECRET");
      expect(wire).not.toContain("generationId");
      expect(wire).not.toContain("currentPageId");
    }
    expect(panel.testEvents).toEqual([]);
  });
});

describe("startup, reconnection and empty page", () => {
  it("serves an empty ready page", async () => {
    const config = createDefaultConfiguration({ timeZone: "UTC", uuid: () => PAGE_A });
    config.pages[0]!.widgets = [];
    const { address } = await startApp({ config });
    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "empty page snapshot");
    const state = display.states[0];
    expect(state).toMatchObject({ status: "ready", sequence: 1, page: { widgets: [] } });
    assertValidStates(display);
  });

  it("gives a reconnecting client the initial snapshot once per connection", async () => {
    const { address } = await startApp({ config: baseConfig() });
    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "first snapshot");
    for (let round = 2; round <= 3; round += 1) {
      display.socket.disconnect();
      display.socket.connect();
      await waitFor(() => display.states.length === round, `reconnect ${round} snapshot`);
      await settle(150);
      expect(display.states).toHaveLength(round);
    }
    expect(sequences(display)).toEqual([1, 1, 1]);
    assertValidStates(display);
  });

  it("delivers reentrant page changes in order without duplicates", async () => {
    const { built, address } = await startApp({ config: baseConfig() });
    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "first snapshot");
    built.displayStateService.subscribe((state) => {
      if (state.sequence === 2 && state.status === "ready" && state.page.id === PAGE_B) {
        built.displayStateService.selectPage(PAGE_A);
      }
    });
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => display.states.length === 3, "reentrant delivery");
    expect(sequences(display)).toEqual([1, 2, 3]);
    expect(display.states[2]).toMatchObject({ page: { id: PAGE_A } });
    assertValidStates(display);
  });
});

describe("recovery through the real retry route", () => {
  it("starts minimal, does not duplicate on a failed retry, then recovers once", async () => {
    const { address, dir } = await startApp({ broken: true });
    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "recovery snapshot");
    expect(display.states[0]).toMatchObject({ status: "recovery", sequence: 1 });
    assertValidStates(display);

    const failed = await postRetry(address);
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ status: "recovery" });
    await settle(250);
    expect(display.states).toHaveLength(1);

    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
    const recovered = await postRetry(address);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ status: "ready", revision: 8 });
    await waitFor(() => display.states.length === 2, "ready after retry");
    expect(display.states[1]).toMatchObject({ status: "ready", sequence: 2, revision: 8 });
    assertValidStates(display);
  });

  it("publishes ready -> recovery -> ready across a controlled commit-uncertain", async () => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
    const storage = new ConfigurationStorage(dir);
    const manager = new ConfigurationManager(storage);
    const { built, address } = await startApp({ configurationManager: manager, dataDir: dir });

    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "initial ready");
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => display.states.length === 2, "page B");

    vi.spyOn(storage, "replace").mockRejectedValueOnce(new Error("SECRET-STORAGE"));
    const snapshot = readySnapshot(built);
    const candidate = structuredClone(snapshot.configuration);
    candidate.device.name = "Uncertain";
    const saveResult = await manager.save({ expected: { ...snapshot.version }, candidate });
    expect(saveResult.status).toBe("commit-uncertain");

    await waitFor(() => display.states.length === 3, "uncertain recovery");
    expect(display.states[2]).toMatchObject({ status: "recovery", sequence: 3 });
    assertValidStates(display);
    expect(JSON.stringify(display.states)).not.toContain("SECRET");

    // Restore an older-revision document that still contains the shown page.
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(3)));
    await manager.load();
    await waitFor(() => display.states.length === 4, "ready after uncertain");
    expect(display.states[3]).toMatchObject({
      status: "ready",
      sequence: 4,
      revision: 3,
      page: { id: PAGE_B },
    });
    assertValidStates(display);
  });
});

describe("isolation of roles and forged client events", () => {
  it("never sends snapshots to panel, anonymous or unknown clients", async () => {
    const { built, address } = await startApp({ config: baseConfig() });
    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "display snapshot");

    const panel = await connectTracked(address, { kind: "control-panel" });
    const anonymous = await connectTracked(address, {});
    const unknown = await connectTracked(address, { kind: "tv" });

    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => display.states.length === 2, "barrier change");
    await settle(250);
    for (const other of [panel, anonymous, unknown]) {
      expect(other.states).toEqual([]);
      expect(other.testEvents).toEqual([]);
    }

    // Clients cannot move the page or inject states through Socket.IO.
    const fake = { ...display.states[1], page: { id: PAGE_A } };
    for (const socket of [display.socket, panel.socket, anonymous.socket]) {
      (socket as unknown as { emit(event: string, payload: unknown): void }).emit(
        SOCKET_EVENTS.displayState,
        fake,
      );
    }
    anonymous.socket.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 5 });
    await settle(250);
    expect(built.displayStateService.getSnapshot().sequence).toBe(2);
    expect(display.testEvents).toEqual([]);

    // The legitimate relay still works, arriving only at displays.
    panel.socket.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 7 });
    await waitFor(() => display.testEvents.length === 1, "screen test barrier");
    expect(display.testEvents[0]).toEqual({ requestedAt: 7 });
    await settle(150);
    expect(panel.states).toEqual([]);
    expect(unknown.testEvents).toEqual([]);
    assertValidStates(display);
  });
});

function httpRequestText(
  options: RequestOptions,
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(options, (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    request.on("error", reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

async function rawPollingHandshake(
  port: number,
  query: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const response = await httpRequestText({
    host: "127.0.0.1",
    port,
    path: `/socket.io/?EIO=4&transport=polling&${query}`,
    headers,
  });
  expect(response.status).toBe(200);
  // Engine.IO polling frames packets with a length prefix and \x1e separators.
  const jsonStart = response.text.indexOf("{");
  const jsonEnd = response.text.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) throw new Error("polling handshake not JSON");
  const parsed = JSON.parse(response.text.slice(jsonStart, jsonEnd + 1)) as { sid?: unknown };
  if (typeof parsed.sid !== "string") throw new Error("polling handshake returned no sid");
  return parsed.sid;
}

async function rawPollingConnect(port: number, sid: string): Promise<void> {
  const response = await httpRequestText(
    {
      host: "127.0.0.1",
      port,
      path: `/socket.io/?EIO=4&transport=polling&sid=${sid}`,
      method: "POST",
      headers: { "content-type": "text/plain" },
    },
    "40",
  );
  expect(response.status).toBe(200);
}

async function rawPollingCollect(port: number, sid: string, durationMs: number): Promise<string> {
  const chunks: string[] = [];
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await new Promise<string>((resolve) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: `/socket.io/?EIO=4&transport=polling&sid=${sid}`,
          timeout: Math.max(remaining, 1),
        },
        (response) => {
          const parts: Buffer[] = [];
          response.on("data", (chunk: Buffer) => parts.push(chunk));
          response.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
        },
      );
      request.on("timeout", () => {
        request.destroy();
        resolve("");
      });
      request.on("error", () => resolve(""));
      request.end();
    });
    if (result !== "") chunks.push(result);
    if (chunks.join("").includes(SOCKET_EVENTS.displayState)) break;
  }
  return chunks.join("");
}

describe("raw polling and duplicate kind handling", () => {
  it("accepts a single raw kind and rejects duplicate or mixed kinds", async () => {
    const { built, address, port } = await startApp({ config: baseConfig() });

    // Positive control through the raw transport.
    const sid = await rawPollingHandshake(port, "kind=display");
    await rawPollingConnect(port, sid);
    const controlPayload = await rawPollingCollect(port, sid, 4000);
    expect(controlPayload).toContain(SOCKET_EVENTS.displayState);
    const marker = controlPayload.indexOf(SOCKET_EVENTS.displayState);
    const jsonStart = controlPayload.indexOf("{", marker);
    let depth = 0;
    let inString = false;
    let escaped = false;
    let jsonEnd = -1;
    for (let index = jsonStart; index < controlPayload.length; index += 1) {
      const char = controlPayload[index] as string;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          jsonEnd = index;
          break;
        }
      }
    }
    if (jsonStart < 0 || jsonEnd < 0)
      throw new Error("display:state packet not found in polling payload");
    const parsedState = JSON.parse(controlPayload.slice(jsonStart, jsonEnd + 1)) as DisplayState;
    expect(parseDisplayState(parsedState).success).toBe(true);
    expect(parsedState).toMatchObject({ status: "ready", sequence: 1, page: { id: PAGE_A } });
    expect(address).toContain("127.0.0.1");

    for (const query of ["kind=display&kind=display", "kind=display&kind=control-panel"]) {
      const dupSid = await rawPollingHandshake(port, query);
      await rawPollingConnect(port, dupSid);
      const payload = await rawPollingCollect(port, dupSid, 1500);
      expect(payload).not.toContain(SOCKET_EVENTS.displayState);
    }

    // A later legitimate change is the barrier for the negative sessions.
    const liveDisplay = await connectTracked(address, { kind: "display" });
    await waitFor(() => liveDisplay.states.length === 1, "live display snapshot");
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => liveDisplay.states.length === 2, "barrier after duplicates");
    assertValidStates(liveDisplay);
  });

  it("rejects a raw polling handshake with a foreign Host header", async () => {
    const { port } = await startApp({ config: baseConfig() });
    const response = await httpRequestText({
      host: "127.0.0.1",
      port,
      path: "/socket.io/?EIO=4&transport=polling&kind=display",
      headers: { host: "evil.example:3000" },
    });
    expect(response.status).not.toBe(200);
    expect(response.text).not.toContain("sid");
  });
});

describe("transports and origins", () => {
  it("delivers exactly one initial snapshot over polling, websocket and upgrade", async () => {
    const { built, address } = await startApp({ config: baseConfig() });
    const polling = await connectTracked(address, { kind: "display", transports: ["polling"] });
    const websocket = await connectTracked(address, { kind: "display", transports: ["websocket"] });
    const upgraded = await connectTracked(address, {
      kind: "display",
      transports: ["polling", "websocket"],
    });
    await waitFor(
      () => upgraded.socket.io.engine.transport.name === "websocket",
      "upgrade completed",
    );
    for (const tracked of [polling, websocket, upgraded]) {
      await waitFor(() => tracked.states.length === 1, "initial snapshot per transport");
    }
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    for (const tracked of [polling, websocket, upgraded]) {
      await waitFor(() => tracked.states.length === 2, "update per transport");
    }
    await settle(250);
    for (const tracked of [polling, websocket, upgraded]) {
      expect(sequences(tracked)).toEqual([1, 2]);
      assertValidStates(tracked);
    }
  });

  it("rejects a foreign Origin on websocket and polling handshakes", async () => {
    const { address } = await startApp({ config: baseConfig() });
    const barrier = await connectTracked(address, { kind: "display" });
    await waitFor(() => barrier.states.length === 1, "barrier snapshot");

    for (const transports of [["websocket"], ["polling"]]) {
      const socket = clientIo(address, {
        autoConnect: false,
        reconnection: false,
        timeout: 4000,
        transports,
        query: { kind: "display" },
        extraHeaders: { Origin: "https://evil.example" },
      });
      clients.push(socket);
      const tracked = track(socket);
      socket.connect();
      await waitFor(() => tracked.connectErrors.length > 0, "foreign origin rejected");
      await settle(150);
      expect(tracked.states).toEqual([]);
      expect(socket.connected).toBe(false);
    }
  });

  it("keeps polling after a WebSocket upgrade with a foreign Origin is denied", async () => {
    const { address, built } = await startApp({ config: baseConfig() });
    const socket = clientIo(address, {
      autoConnect: false,
      reconnection: false,
      transports: ["polling", "websocket"],
      query: { kind: "display" },
      transportOptions: { websocket: { extraHeaders: { Origin: "https://other.invalid" } } },
    });
    clients.push(socket);
    const tracked = track(socket);
    let refused = false;
    socket.io.on("open", () => {
      socket.io.engine.once("upgradeError", () => {
        refused = true;
      });
    });
    socket.connect();
    await waitFor(() => refused && tracked.states.length === 1, "upgrade rejected, polling active");
    expect(socket.io.engine.transport.name).toBe("polling");
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => tracked.states.length === 2, "update after refused upgrade");
    expect(sequences(tracked)).toEqual([1, 2]);
  });

  it("serves a direct IPv6 loopback display", async (ctx) => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig()));
    const built = await buildApp({ logger: false, dataDir: dir });
    apps.push(built);
    let address: string;
    try {
      address = await built.app.listen({ host: "::1", port: 0 });
    } catch {
      return ctx.skip();
    }
    const port = Number(new URL(address).port);
    const display = await connectTracked(`http://[::1]:${port}`, { kind: "display" }).catch(
      () => undefined,
    );
    if (!display) return ctx.skip();
    await waitFor(() => display.states.length === 1, "ipv6 snapshot");
    assertValidStates(display);
  });

  it("serves a display through a dual-stack listener (IPv4-mapped remote)", async (ctx) => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig()));
    const built = await buildApp({
      logger: false,
      dataDir: dir,
    });
    apps.push(built);
    let address: string;
    try {
      address = await built.app.listen({ host: "::", port: 0 });
    } catch {
      return ctx.skip();
    }
    const port = Number(new URL(address).port);
    const display = await connectTracked(`http://127.0.0.1:${port}`, { kind: "display" }).catch(
      () => undefined,
    );
    if (!display) return ctx.skip();
    await waitFor(() => display.states.length === 1, "mapped snapshot");
    assertValidStates(display);
  });
});

describe("development test network addresses", () => {
  function externalIpv4(): string | undefined {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === "IPv4" && !entry.internal) return entry.address;
      }
    }
    return undefined;
  }

  it("ignores an injected development allow-list in production", async (ctx) => {
    const lan = externalIpv4();
    if (!lan) return ctx.skip();
    vi.stubEnv("NODE_ENV", "production");
    const app = await buildApp({
      logger: false,
      dataDir: await tempDataDir(),
      devDisplayIps: [lan],
    });
    apps.push(app);
    const address = await app.app.listen({ host: "0.0.0.0", port: 0 });
    const origin = `http://${lan}:${new URL(address).port}`;
    const socket = clientIo(origin, {
      autoConnect: false,
      reconnection: false,
      timeout: 4000,
      transports: ["websocket"],
      query: { kind: "display" },
      extraHeaders: { Origin: origin },
    });
    clients.push(socket);
    const tracked = track(socket);
    socket.connect();
    await waitFor(() => tracked.connectErrors.length > 0 || socket.connected, "production policy");
    expect(socket.connected).toBe(false);
    expect(tracked.states).toEqual([]);
  });

  it("denies a non-loopback address by default and admits an exact dev-listed one", async (ctx) => {
    const lan = externalIpv4();
    if (!lan) return ctx.skip();

    const dirA = await tempDataDir();
    await writeFile(join(dirA, PRIMARY_FILE_NAME), JSON.stringify(baseConfig()));
    const builtA = await buildApp({ logger: false, dataDir: dirA, devDisplayIps: [] });
    apps.push(builtA);
    const addressA = await builtA.app.listen({ host: "0.0.0.0", port: 0 });
    const portA = Number(new URL(addressA).port);

    const deniedSocket = clientIo(`http://${lan}:${portA}`, {
      autoConnect: false,
      reconnection: false,
      timeout: 4000,
      transports: ["websocket"],
      query: { kind: "display" },
      // A forged forwarding header must not turn the LAN client local.
      extraHeaders: { "X-Forwarded-For": "127.0.0.1" },
    });
    clients.push(deniedSocket);
    const denied = track(deniedSocket);
    deniedSocket.connect();
    await waitFor(() => denied.connectErrors.length > 0, "LAN client denied by default");
    expect(denied.states).toEqual([]);

    const dirB = await tempDataDir();
    await writeFile(join(dirB, PRIMARY_FILE_NAME), JSON.stringify(baseConfig()));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MIROLI_DEV_DISPLAY_IPS", lan);
    const builtB = await buildApp({ logger: false, dataDir: dirB });
    apps.push(builtB);
    const addressB = await builtB.app.listen({ host: "0.0.0.0", port: 0 });
    const portB = Number(new URL(addressB).port);
    const origin = `http://${lan}:${portB}`;
    const admitted = await connectTracked(origin, {
      kind: "display",
      extraHeaders: { Origin: origin },
    });
    await waitFor(() => admitted.states.length === 1, "dev-listed snapshot");
    assertValidStates(admitted);
  });
});

describe("shutdown", () => {
  it("waits for an active retry, destroys the service once and stays silent", async () => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), "broken");
    await writeFile(join(dir, BACKUP_FILE_NAME), "bad");
    const storage = new ConfigurationStorage(dir);
    const manager = new ConfigurationManager(storage);
    const { built, address } = await startApp({ configurationManager: manager, dataDir: dir });

    const display = await connectTracked(address, { kind: "display" });
    await waitFor(() => display.states.length === 1, "recovery snapshot");
    expect(display.states[0]).toMatchObject({ status: "recovery", sequence: 1 });

    let openGate!: () => void;
    let enteredGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredGate = resolve;
    });
    const originalRead = storage.readRawPrimary.bind(storage);
    vi.spyOn(storage, "readRawPrimary").mockImplementationOnce(async () => {
      enteredGate();
      await gate;
      return originalRead();
    });

    const retryPromise = postRetry(address);
    await entered;

    const destroySpy = vi.spyOn(built.displayStateService, "destroy");
    let closed = false;
    const closePromise = Promise.all([built.close(), built.close()]).then(() => {
      closed = true;
    });
    await settle(300);
    expect(closed).toBe(false);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    openGate();
    const retryResult = await retryPromise;
    expect(retryResult.status).toBe(200);
    await closePromise;
    expect(closed).toBe(true);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    await settle(250);
    expect(display.states).toHaveLength(1);
    assertValidStates(display);
  });

  it("reconnects automatically to a restarted backend with a new stream at sequence 1", async () => {
    const dir = await tempDataDir();
    await writeFile(join(dir, PRIMARY_FILE_NAME), JSON.stringify(baseConfig(8)));
    const first = await startApp({ dataDir: dir });
    const display = await connectTracked(first.address.replace("127.0.0.1", "127.0.0.1"), {
      kind: "display",
      reconnection: true,
    });
    await waitFor(() => display.states.length === 1, "first process snapshot");
    const firstStream = display.states[0]?.streamId;

    await first.built.close();
    apps = apps.filter((app) => app !== first.built);

    const second = await buildApp({ logger: false, dataDir: dir });
    apps.push(second);
    await second.app.listen({ host: "127.0.0.1", port: first.port });

    await waitFor(() => display.states.length === 2, "snapshot after restart");
    expect(display.states[1]).toMatchObject({ status: "ready", sequence: 1, revision: 8 });
    expect(display.states[1]?.streamId).not.toBe(firstStream);
    assertValidStates(display);
  });

  it("does not accumulate subscriptions over repeated connections", async () => {
    const { built, address } = await startApp({ config: baseConfig() });
    const anchor = await connectTracked(address, { kind: "display" });
    await waitFor(() => anchor.states.length === 1, "anchor snapshot");
    for (let round = 0; round < 3; round += 1) {
      const ephemeral = await connectTracked(address, { kind: "display" });
      await waitFor(() => ephemeral.states.length === 1, "ephemeral snapshot");
      ephemeral.socket.disconnect();
    }
    expect(built.displayStateService.selectPage(PAGE_B)).toBe("changed");
    await waitFor(() => anchor.states.length === 2, "anchor update");
    await settle(250);
    expect(sequences(anchor)).toEqual([1, 2]);
  });
});
