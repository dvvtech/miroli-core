import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { io as clientIo, type Socket } from "socket.io-client";
import { SOCKET_EVENTS, type MiroliConfiguration, type WidgetInstance } from "@miroli/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type BuiltApp } from "../src/app.js";
import { createDefaultConfiguration, PRIMARY_FILE_NAME } from "../src/configuration/index.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";

const PAGE_A = "10000000-0000-4000-8000-000000000001";
const PAGE_B = "10000000-0000-4000-8000-000000000002";
const PAGE_C = "10000000-0000-4000-8000-000000000003";
const WIDGET = "20000000-0000-4000-8000-000000000001";

let built: BuiltApp | undefined;
let ownerSecret: string | undefined;
const clients: Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  if (built) {
    await built.close();
    built = undefined;
  }
  ownerSecret = undefined;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function threePageConfig(): MiroliConfiguration {
  const ids = [PAGE_A, WIDGET];
  let i = 0;
  const config = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: () => ids[i++]! });
  const pageB = structuredClone(config.pages[0]!);
  pageB.id = PAGE_B;
  pageB.name = "B";
  pageB.widgets = [];
  const pageC = structuredClone(pageB);
  pageC.id = PAGE_C;
  pageC.name = "C";
  config.pages.push(pageB, pageC);
  return config;
}

async function startApp(document: unknown = threePageConfig()): Promise<BuiltApp> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-mc004a-api-"));
  dirs.push(dir);
  await writeFile(join(dir, PRIMARY_FILE_NAME), `${JSON.stringify(document, null, 2)}\n`, "utf8");
  ownerSecret = await prepareOwnerAccess(dir);
  built = await buildApp({ logger: false, dataDir: dir });
  return built;
}

function headers(secret?: string, action?: string): Record<string, string> {
  return {
    origin: "http://localhost:80",
    ...(secret !== undefined ? { cookie: sessionCookieHeader(secret) } : {}),
    ...(action !== undefined
      ? { "content-type": "application/json", "x-miroli-action": action }
      : {}),
  };
}

async function call(
  method: "GET" | "POST" | "PUT",
  url: string,
  options: {
    secret?: string | undefined;
    action?: string | undefined;
    body?: unknown;
  } = {},
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await built!.app.inject({
    method,
    url,
    headers: headers(options.secret, options.action ?? (method === "GET" ? undefined : "access")),
    ...(method !== "GET" ? { payload: JSON.stringify(options.body ?? {}) } : {}),
  });
  const text = response.payload;
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.statusCode, body, text };
}

async function enrolPanelOrDisplay(role: "panel" | "display"): Promise<{
  secret: string;
  deviceId: string;
}> {
  const invite = await call("POST", "/api/v1/access/invites", {
    secret: ownerSecret,
    body: { role },
  });
  expect(invite.status, invite.text).toBe(200);
  const pinResult = await built!.accessService.readActivePinForLocalDisplay();
  if (!pinResult.ok || pinResult.value === undefined) throw new Error("no PIN");
  const response = await built!.app.inject({
    method: "POST",
    url: "/api/v1/access/redeem",
    headers: headers(undefined, "access"),
    payload: JSON.stringify({ pin: pinResult.value.pin, name: `${role}-test` }),
  });
  expect(response.statusCode, response.payload).toBe(200);
  const setCookie = response.headers["set-cookie"];
  const cookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const secret = /miroli_session=([^;]+)/.exec(cookie ?? "")?.[1];
  if (secret === undefined) throw new Error("no session cookie");
  const device = (JSON.parse(response.payload) as { device: { id: string } }).device;
  return { secret, deviceId: device.id };
}

async function getConfiguration(secret?: string) {
  return call("GET", "/api/v1/configuration", { secret });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() <= deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function connectPanel(secret?: string): Promise<Socket> {
  const socket = clientIo("http://127.0.0.1:" + String(portOf()), {
    query: { kind: "control-panel" },
    transports: ["websocket"],
    reconnection: false,
    autoConnect: false,
    ...(secret !== undefined ? { extraHeaders: { Cookie: sessionCookieHeader(secret) } } : {}),
  });
  clients.push(socket);
  socket.connect();
  return new Promise((resolve, reject) => {
    socket.on("connect", () => resolve(socket));
    socket.on("connect_error", reject);
    setTimeout(() => reject(new Error("socket connect timed out")), 10_000).unref?.();
  });
}

let listeningPort = 0;
function portOf(): number {
  return listeningPort;
}

async function listen(): Promise<void> {
  const address = await built!.app.listen({ host: "127.0.0.1", port: 0 });
  listeningPort = Number(new URL(address).port);
}

async function putConfiguration(
  secret: string | undefined,
  mutate: (doc: MiroliConfiguration) => void,
) {
  const current = await getConfiguration(ownerSecret);
  const configuration = structuredClone(current.body.configuration) as MiroliConfiguration;
  mutate(configuration);
  return call("PUT", "/api/v1/configuration", {
    secret,
    action: "configuration-save",
    body: {
      generationId: current.body.generationId,
      revision: current.body.revision,
      configuration,
    },
  });
}

describe("Configuration API (MC-004A)", () => {
  it("owner reads and saves; conflict, unchanged and invalid are stable", async () => {
    await startApp();
    const read = await getConfiguration(ownerSecret);
    expect(read.status).toBe(200);
    expect(read.body.generationId).toEqual(expect.any(String));
    expect(read.body.revision).toBe(1);
    expect((read.body.configuration as MiroliConfiguration).schemaVersion).toBe(2);

    const saved = await putConfiguration(ownerSecret, (doc) => {
      doc.device.name = "Renamed";
    });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body).toMatchObject({ status: "saved", revision: 2 });

    // Stale expected version -> conflict with current facts.
    const stale = await call("PUT", "/api/v1/configuration", {
      secret: ownerSecret,
      action: "configuration-save",
      body: {
        generationId: read.body.generationId,
        revision: 1,
        configuration: read.body.configuration,
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "conflict", revision: 2 });

    // Unchanged document -> unchanged, no revision bump.
    const unchanged = await putConfiguration(ownerSecret, () => undefined);
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toMatchObject({ status: "unchanged", revision: 2 });

    // Invalid document -> 422 without leaking raw content.
    const invalid = await call("PUT", "/api/v1/configuration", {
      secret: ownerSecret,
      action: "configuration-save",
      body: {
        generationId: saved.body.generationId,
        revision: 2,
        configuration: { ...(saved.body.configuration as object), surprise: "SECRET-LEAK" },
      },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe("invalid");
    expect(invalid.text).not.toContain("SECRET-LEAK");
  });

  it("manager guard rejects a save whose authorization fails at commit time", async () => {
    const app = await startApp();
    const snapshot = app.configurationManager.getSnapshot();
    expect(snapshot.status).toBe("ready");
    if (snapshot.status !== "ready") return;
    const candidate = structuredClone(snapshot.configuration);
    candidate.device.name = "Nope";
    const result = await app.configurationManager.save({
      expected: { ...snapshot.version },
      candidate,
      authorize: () => false,
    });
    expect(result.status).toBe("forbidden");
    expect(app.configurationManager.getSnapshot()).toMatchObject({
      configuration: { device: { name: "Miroli" } },
    });
  });

  it("trusted panel edits pages/widgets but never device or physical rotation", async () => {
    await startApp();
    const panel = await enrolPanelOrDisplay("panel");
    expect((await getConfiguration(panel.secret)).status).toBe(200);

    const renamed = await putConfiguration(panel.secret, (doc) => {
      doc.pages[0]!.name = "Panel edit";
    });
    expect(renamed.status, renamed.text).toBe(200);

    const rotation = await putConfiguration(panel.secret, (doc) => {
      doc.display.rotation = doc.display.rotation === 0 ? 90 : 0;
    });
    expect(rotation.status).toBe(403);
    expect(rotation.body.code).toBe("forbidden");

    const language = await putConfiguration(panel.secret, (doc) => {
      doc.device.language = "en-US";
    });
    expect(language.status).toBe(403);

    const display = await enrolPanelOrDisplay("display");
    expect((await getConfiguration(display.secret)).status).toBe(403);
    expect(
      (
        await call("POST", "/api/v1/pages/next", {
          secret: display.secret,
          action: "page-switch",
          body: {},
        })
      ).status,
    ).toBe(403);
  });

  it("API rejects creating unknown widget types but preserves existing opaque instances", async () => {
    const config = threePageConfig();
    const futureWidget: WidgetInstance = {
      id: "30000000-0000-4000-8000-000000000001",
      type: "future-widget",
      settingsVersion: 42,
      name: "Future",
      visible: true,
      layouts: {
        landscape: { x: 0, y: 0, width: 100, height: 50, zIndex: 0, locked: false, source: "user" },
      },
      style: {
        opacity: 1,
        backgroundColor: "transparent",
        borderRadius: 0,
        borderWidth: 0,
        borderColor: "#FFFFFF",
        padding: 0,
        rotation: 0,
      },
      settings: { opaque: { deep: [1, 2, 3] } },
    };
    config.pages[1]!.widgets.push(futureWidget);
    await startApp(config);
    const panel = await enrolPanelOrDisplay("panel");

    // Editing elsewhere preserves the unknown instance byte-for-byte.
    const edited = await putConfiguration(panel.secret, (doc) => {
      doc.pages[0]!.name = "Edited around future";
    });
    expect(edited.status, edited.text).toBe(200);
    const after = (edited.body.configuration as MiroliConfiguration).pages[1]!.widgets[0]!;
    expect(after).toEqual(futureWidget);

    // Creating a new unknown type via the API is rejected.
    const created = await putConfiguration(panel.secret, (doc) => {
      doc.pages[0]!.widgets.push({
        ...futureWidget,
        id: "30000000-0000-4000-8000-000000000002",
      });
    });
    expect(created.status).toBe(422);
    expect(JSON.stringify(created.body)).toContain("unknown_widget_type");

    // Creating a new known clock instance is accepted.
    const clockWidget = structuredClone(threePageConfig().pages[0]!.widgets[0]!);
    const withClock = await putConfiguration(panel.secret, (doc) => {
      clockWidget.id = "30000000-0000-4000-8000-000000000003";
      doc.pages[0]!.widgets.push(clockWidget);
    });
    expect(withClock.status, withClock.text).toBe(200);
  });

  it("revoked panel loses configuration access immediately", async () => {
    await startApp();
    const panel = await enrolPanelOrDisplay("panel");
    expect((await getConfiguration(panel.secret)).status).toBe(200);
    const revoke = await call("POST", `/api/v1/access/devices/${panel.deviceId}/revoke`, {
      secret: ownerSecret,
      body: {},
    });
    expect(revoke.status).toBe(200);
    expect((await getConfiguration(panel.secret)).status).toBe(403);
    expect(
      (await putConfiguration(panel.secret, (d) => void (d.pages[0]!.name = "X"))).status,
    ).toBe(403);
  });

  it("not-ready configuration answers 503 from both APIs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miroli-mc004a-notready-"));
    dirs.push(dir);
    await writeFile(join(dir, PRIMARY_FILE_NAME), "{broken json", "utf8");
    ownerSecret = await prepareOwnerAccess(dir);
    built = await buildApp({ logger: false, dataDir: dir });
    const read = await getConfiguration(ownerSecret);
    expect(read.status).toBe(503);
    expect(read.body.code).toBe("not-ready");
    expect(
      (
        await call("POST", "/api/v1/pages/next", {
          secret: ownerSecret,
          action: "page-switch",
          body: {},
        })
      ).status,
    ).toBe(503);
  });
});

describe("Pages API and guest mode (MC-004A)", () => {
  it("owner cycles pages without revision changes; unknown select is a no-op 404", async () => {
    await startApp();
    const revisionBefore = (await getConfiguration(ownerSecret)).body.revision;
    const next = await call("POST", "/api/v1/pages/next", {
      secret: ownerSecret,
      action: "page-switch",
      body: {},
    });
    expect(next.body).toEqual({ changed: true, currentPageId: PAGE_B });
    const previous = await call("POST", "/api/v1/pages/previous", {
      secret: ownerSecret,
      action: "page-switch",
      body: {},
    });
    expect(previous.body).toEqual({ changed: true, currentPageId: PAGE_A });
    const same = await call("POST", "/api/v1/pages/select", {
      secret: ownerSecret,
      action: "page-switch",
      body: { pageId: PAGE_A },
    });
    expect(same.body).toEqual({ changed: false, currentPageId: PAGE_A });
    const unknown = await call("POST", "/api/v1/pages/select", {
      secret: ownerSecret,
      action: "page-switch",
      body: { pageId: "99999999-9999-4999-8999-999999999999" },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("page-not-found");
    const current = await call("GET", "/api/v1/pages/current", { secret: ownerSecret });
    expect(current.body).toMatchObject({ currentPageId: PAGE_A, startPageId: PAGE_A });
    expect((await getConfiguration(ownerSecret)).body.revision).toBe(revisionBefore);
  });

  it("guest with protection off may switch but never read or save the document", async () => {
    await startApp();
    const off = await call("POST", "/api/v1/access/protection", {
      secret: ownerSecret,
      body: { protectionEnabled: false },
    });
    expect(off.status).toBe(200);

    expect((await getConfiguration(undefined)).status).toBe(403);
    const current = await call("GET", "/api/v1/pages/current", {});
    expect(current.status).toBe(200);
    expect(current.body.currentPageId).toBe(PAGE_A);
    expect(JSON.stringify(current.body)).not.toContain("generationId");
    expect(JSON.stringify(current.body)).not.toContain("configuration");

    const switched = await call("POST", "/api/v1/pages/next", {
      action: "page-switch",
      body: {},
    });
    expect(switched.body).toEqual({ changed: true, currentPageId: PAGE_B });

    const save = await call("PUT", "/api/v1/configuration", {
      action: "configuration-save",
      body: { generationId: "x", revision: 1, configuration: threePageConfig() },
    });
    expect(save.status).toBe(403);
  });
});

describe("panel socket synchronization (MC-004A)", () => {
  it("panels receive configuration/page events; guests never receive generation facts", async () => {
    await startApp();
    const panel = await enrolPanelOrDisplay("panel");
    await listen();
    const panelSocket = await connectPanel(panel.secret);
    const configEvents: unknown[] = [];
    const pageEvents: Array<Record<string, unknown>> = [];
    panelSocket.on(SOCKET_EVENTS.configurationChanged, (p: unknown) => configEvents.push(p));
    panelSocket.on(SOCKET_EVENTS.pageChanged, (p: Record<string, unknown>) => pageEvents.push(p));

    const fetchCall = async (
      method: string,
      path: string,
      secret: string | undefined,
      action: string,
      body: unknown,
    ): Promise<{ status: number; body: Record<string, unknown>; text: string }> => {
      const base = `http://127.0.0.1:${listeningPort}`;
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          origin: base,
          ...(secret !== undefined ? { cookie: sessionCookieHeader(secret) } : {}),
          "content-type": "application/json",
          "x-miroli-action": action,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text };
    };
    const fetchPut = async (mutate: (doc: MiroliConfiguration) => void) => {
      const base = `http://127.0.0.1:${listeningPort}`;
      const readResponse = await fetch(`${base}/api/v1/configuration`, {
        headers: { origin: base, cookie: sessionCookieHeader(ownerSecret!) },
      });
      const current = (await readResponse.json()) as {
        generationId: string;
        revision: number;
        configuration: MiroliConfiguration;
      };
      const configuration = structuredClone(current.configuration);
      mutate(configuration);
      return fetchCall("PUT", "/api/v1/configuration", ownerSecret, "configuration-save", {
        generationId: current.generationId,
        revision: current.revision,
        configuration,
      });
    };

    const saved = await fetchPut((doc) => {
      doc.pages[0]!.name = "Socket edit";
    });
    expect(saved.status, saved.text).toBe(200);
    await waitFor(() => configEvents.length > 0, "configuration:changed");
    expect(configEvents[0]).toMatchObject({ revision: 2 });
    expect(JSON.stringify(configEvents)).not.toContain("configuration");

    await fetchCall("POST", "/api/v1/pages/next", ownerSecret, "page-switch", {});
    await waitFor(
      () => pageEvents.some((event) => event.currentPageId === PAGE_B),
      "page:changed to B",
    );

    // Guest panel (protection off): page events yes, configuration events no.
    const off = await fetchCall("POST", "/api/v1/access/protection", ownerSecret, "access", {
      protectionEnabled: false,
    });
    expect(off.status).toBe(200);
    const guestSocket = await connectPanel(undefined);
    const guestConfig: unknown[] = [];
    const guestPages: Array<Record<string, unknown>> = [];
    guestSocket.on(SOCKET_EVENTS.configurationChanged, (p: unknown) => guestConfig.push(p));
    guestSocket.on(SOCKET_EVENTS.pageChanged, (p: Record<string, unknown>) => guestPages.push(p));

    await fetchPut((doc) => {
      doc.pages[0]!.name = "Guest sync edit";
    });
    await fetchCall("POST", "/api/v1/pages/next", ownerSecret, "page-switch", {});
    await waitFor(
      () => guestPages.some((event) => event.currentPageId === PAGE_C),
      "guest page:changed to C",
    );
    expect(JSON.stringify(guestPages)).not.toContain("generationId");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(guestConfig).toHaveLength(0);
  });
});
