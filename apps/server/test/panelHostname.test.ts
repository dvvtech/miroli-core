import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { io as clientIo } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateHttpTransport,
  isNetworkSocketTransport,
  selectPanelUrls,
  type HttpTransportFacts,
  type InterfaceAddress,
} from "../src/access/transport.js";
import {
  parsePanelExcludedAddresses,
  parsePanelHostname,
  parseServerConfig,
} from "../src/config.js";
import {
  evaluateSocketTransport,
  matchesSocketSession,
  parseHostAuthority,
  type SocketTransportFacts,
} from "../src/display/access.js";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";

const HOSTNAME = "miroli-test.local";

const ifaces = (addresses: string[]): Record<string, InterfaceAddress[] | undefined> => ({
  eth: addresses.map((address) => ({ address, internal: false, family: "IPv4" })),
});

describe("parsePanelHostname / MIROLI_PANEL_HOSTNAME", () => {
  it("normalizes case and accepts a single .local label", () => {
    expect(parsePanelHostname("Miroli-E406.LOCAL")).toBe("miroli-e406.local");
    expect(parsePanelHostname("  a.local ")).toBe("a.local");
    expect(parsePanelHostname(undefined)).toBeUndefined();
    expect(parsePanelHostname("")).toBeUndefined();
  });

  it.each([
    "example.com",
    "miroli.local:3000",
    "http://miroli.local",
    "miroli.local/path",
    "miroli.local?x=1",
    "user@miroli.local",
    "*.local",
    "a.b.local",
    "-miroli.local",
    "miroli-.local",
    "miro_li.local",
    "miroli.local.",
    "localhost",
    "192.168.1.5",
    "miro li.local",
  ])("rejects %j", (value) => {
    expect(() => parsePanelHostname(value)).toThrow(/MIROLI_PANEL_HOSTNAME/);
    expect(() => parseServerConfig({ MIROLI_PANEL_HOSTNAME: value } as NodeJS.ProcessEnv)).toThrow(
      /MIROLI_PANEL_HOSTNAME/,
    );
  });

  it("keeps previous behaviour when unset", () => {
    expect(parseServerConfig({} as NodeJS.ProcessEnv).panelHostname).toBeUndefined();
    expect(
      parseServerConfig({ MIROLI_PANEL_HOSTNAME: "" } as NodeJS.ProcessEnv).panelHostname,
    ).toBeUndefined();
    expect(
      parseServerConfig({ MIROLI_PANEL_HOSTNAME: "Miroli-X.Local" } as NodeJS.ProcessEnv)
        .panelHostname,
    ).toBe("miroli-x.local");
  });

  it("parses excluded addresses strictly", () => {
    expect(parsePanelExcludedAddresses("192.168.4.1, 10.0.0.9,192.168.4.1")).toEqual([
      "192.168.4.1",
      "10.0.0.9",
    ]);
    expect(parsePanelExcludedAddresses("")).toBeUndefined();
    expect(() => parsePanelExcludedAddresses("192.168.4.1,banana")).toThrow(/EXCLUDED/);
    expect(() => parsePanelExcludedAddresses("192.168.4.0/24")).toThrow(/EXCLUDED/);
  });
});

const httpFacts = (overrides: Partial<HttpTransportFacts>): HttpTransportFacts => ({
  remoteAddress: "192.168.1.9",
  localAddress: "192.168.1.5",
  host: `${HOSTNAME}:3000`,
  origin: undefined,
  backendPort: 3000,
  hostCount: 1,
  originCount: 0,
  panelHostname: HOSTNAME,
  ...overrides,
});
describe("evaluateHttpTransport with panel hostname", () => {
  it("allows the exact configured hostname from a LAN peer", () => {
    expect(evaluateHttpTransport(httpFacts({}), { requireOrigin: false }).allowed).toBe(true);
    expect(
      evaluateHttpTransport(httpFacts({ host: "MIROLI-TEST.LOCAL:3000" }), {
        requireOrigin: false,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateHttpTransport(
        httpFacts({
          origin: `http://${HOSTNAME}:3000`,
          originCount: 1,
        }),
        { requireOrigin: true },
      ).allowed,
    ).toBe(true);
  });

  it("keeps direct IPv4 access working", () => {
    expect(
      evaluateHttpTransport(httpFacts({ host: "192.168.1.5:3000" }), { requireOrigin: false })
        .allowed,
    ).toBe(true);
  });

  it.each([
    "other.local:3000",
    "sub.miroli-test.local:3000",
    "miroli-test.local:3001",
    "miroli-test.local:80",
    "evil.local:3000",
  ])("rejects Host %s", (host) => {
    expect(evaluateHttpTransport(httpFacts({ host }), { requireOrigin: false }).allowed).toBe(
      false,
    );
  });

  it("rejects Origin/Host mismatch, forwarded headers gain nothing", () => {
    expect(
      evaluateHttpTransport(httpFacts({ origin: "http://192.168.1.5:3000", originCount: 1 }), {
        requireOrigin: true,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateHttpTransport(httpFacts({ origin: `http://other.local:3000`, originCount: 1 }), {
        requireOrigin: true,
      }).allowed,
    ).toBe(false);
  });

  it("does not let a loopback peer use the hostname as local trust", () => {
    expect(
      evaluateHttpTransport(
        httpFacts({
          remoteAddress: "127.0.0.1",
          localAddress: "127.0.0.1",
        }),
        { requireOrigin: false },
      ).allowed,
    ).toBe(false);
  });

  it("excludes a Setup-AP-style arrival interface", () => {
    expect(
      evaluateHttpTransport(
        httpFacts({
          localAddress: "192.168.4.1",
          excludedLocalAddresses: ["192.168.4.1"],
        }),
        { requireOrigin: false },
      ).allowed,
    ).toBe(false);
  });

  it("without configuration the hostname is not an authority at all", () => {
    expect(
      evaluateHttpTransport(httpFacts({ panelHostname: undefined }), { requireOrigin: false })
        .allowed,
    ).toBe(false);
    expect(parseHostAuthority(`${HOSTNAME}:3000`)).toBeUndefined();
    expect(parseHostAuthority(`${HOSTNAME}:3000`, HOSTNAME)).toEqual({
      hostname: HOSTNAME,
      port: 3000,
    });
  });
});

const socketFacts = (overrides: Partial<SocketTransportFacts>): SocketTransportFacts => ({
  remoteAddress: "192.168.1.9",
  localAddress: "192.168.1.5",
  host: `${HOSTNAME}:3000`,
  origin: `http://${HOSTNAME}:3000`,
  backendPort: 3000,
  devDisplayIps: [],
  panelHostname: HOSTNAME,
  ...overrides,
});

describe("Socket.IO transport with panel hostname", () => {
  it("admits network transport for the exact name but never display eligibility", () => {
    expect(isNetworkSocketTransport(socketFacts({}))).toBe(true);
    // evaluateSocketTransport is the local-display gate: a LAN peer is
    // not display-eligible, with or without the hostname.
    expect(evaluateSocketTransport(socketFacts({})).allowed).toBe(false);
    expect(
      evaluateSocketTransport(
        socketFacts({ host: "192.168.1.5:3000", origin: "http://192.168.1.5:3000" }),
      ).allowed,
    ).toBe(false);
  });

  it("rejects foreign names, wrong ports and excluded interfaces", () => {
    expect(isNetworkSocketTransport(socketFacts({ host: "other.local:3000" }))).toBe(false);
    expect(isNetworkSocketTransport(socketFacts({ host: `${HOSTNAME}:3001` }))).toBe(false);
    expect(
      isNetworkSocketTransport(
        socketFacts({ localAddress: "192.168.4.1", excludedLocalAddresses: ["192.168.4.1"] }),
      ),
    ).toBe(false);
    expect(isNetworkSocketTransport(socketFacts({ origin: "http://192.168.1.5:3000" }))).toBe(
      false,
    );
  });

  it("session continuity preserves the hostname authority across requests", () => {
    const initial = socketFacts({});
    expect(matchesSocketSession(initial, socketFacts({ remoteAddress: "192.168.1.9" }))).toBe(true);
    expect(matchesSocketSession(initial, socketFacts({ host: "other.local:3000" }))).toBe(false);
  });

  it("dev-listed display via hostname is transport-ok but not display-eligible", () => {
    const decision = evaluateSocketTransport(socketFacts({ devDisplayIps: ["192.168.1.9"] }));
    expect(decision.allowed).toBe(true);
    expect(decision.displayEligible).toBe(false);
  });
});

describe("selectPanelUrls fallback behaviour", () => {
  it("prefers the hostname and keeps the IPv4 fallback", () => {
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        panelHostname: HOSTNAME,
      }),
    ).toEqual({
      panelUrl: `http://${HOSTNAME}:3000/`,
      fallbackUrl: "http://192.168.1.5:3000/",
    });
  });

  it("works with several LAN addresses when the name is configured", () => {
    const selected = selectPanelUrls({
      interfaces: ifaces(["192.168.1.5", "10.0.0.5"]),
      port: 3000,
      bindAddress: "0.0.0.0",
      panelHostname: HOSTNAME,
    });
    expect(selected.panelUrl).toBe(`http://${HOSTNAME}:3000/`);
    expect(selected.fallbackUrl).toBeUndefined();
  });

  it("never fabricates a URL without an eligible LAN address / on loopback bind", () => {
    expect(
      selectPanelUrls({
        interfaces: ifaces([]),
        port: 3000,
        bindAddress: "0.0.0.0",
        panelHostname: HOSTNAME,
      }),
    ).toEqual({ panelUrl: undefined, fallbackUrl: undefined });
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "127.0.0.1",
        panelHostname: HOSTNAME,
      }).panelUrl,
    ).toBeUndefined();
  });

  it("excluded Setup-AP address is never preferred", () => {
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.4.1"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        excludedAddresses: ["192.168.4.1"],
        panelHostname: HOSTNAME,
      }),
    ).toEqual({ panelUrl: undefined, fallbackUrl: undefined });
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.4.1", "192.168.1.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        excludedAddresses: ["192.168.4.1"],
      }),
    ).toEqual({ panelUrl: "http://192.168.1.5:3000/", fallbackUrl: "http://192.168.1.5:3000/" });
  });

  it("stale explicit IPv4 after DHCP change does not hide a usable hostname (F5)", () => {
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        explicitAddress: "203.0.113.7",
        panelHostname: HOSTNAME,
      }),
    ).toEqual({
      panelUrl: `http://${HOSTNAME}:3000/`,
      fallbackUrl: "http://192.168.1.5:3000/",
    });
    // Without a hostname the old unavailable behaviour is preserved.
    expect(
      selectPanelUrls({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        explicitAddress: "203.0.113.7",
      }),
    ).toEqual({ panelUrl: undefined, fallbackUrl: undefined });
  });

  it("without hostname the old selection is unchanged", () => {
    expect(
      selectPanelUrls({ interfaces: ifaces(["192.168.1.5"]), port: 3000, bindAddress: "0.0.0.0" }),
    ).toEqual({ panelUrl: "http://192.168.1.5:3000/", fallbackUrl: "http://192.168.1.5:3000/" });
  });
});

// ---------------------------------------------------------- integration
let built: BuiltApp | undefined;
let dir: string | undefined;
afterEach(async () => {
  await built?.close();
  built = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

function lanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

function rawGet(
  ip: string,
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: ip, port, path, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

type TestCtx = { skip: () => never };

/** A LAN self-connection that the sandbox cannot even open is an environment limit, not a product failure. */
async function lanGet(ctx: TestCtx, ...args: Parameters<typeof rawGet>) {
  try {
    return await rawGet(...args);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (
      code === "ECONNREFUSED" ||
      code === "ETIMEDOUT" ||
      code === "EHOSTUNREACH" ||
      code === "ENETUNREACH"
    ) {
      ctx.skip();
    }
    throw error;
  }
}

describe("panel hostname over a real LAN socket", () => {
  it("serves the authenticated session via the exact name and rejects others", async (ctx) => {
    const ip = lanAddress();
    if (ip === undefined) return; // sandbox without a LAN interface
    dir = await mkdtemp(join(tmpdir(), "miroli-j5b-"));
    const secret = await prepareOwnerAccess(dir);
    built = await buildApp({
      logger: false,
      dataDir: dir,
      panelHostname: HOSTNAME,
      panelExcludedAddresses: ["198.51.100.99"],
    });
    const address = await built.app.listen({ host: "0.0.0.0", port: 0 });
    const port = Number(new URL(address).port);
    const cookie = sessionCookieHeader(secret);

    const ok = await lanGet(ctx, ip, port, "/api/v1/access/session", {
      Host: `${HOSTNAME}:${port}`,
      Cookie: cookie,
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).authenticated).toBe(true);

    const foreign = await rawGet(ip, port, "/api/v1/access/session", {
      Host: `other.local:${port}`,
      Cookie: cookie,
    });
    expect(foreign.status).toBe(403);

    const wrongPort = await rawGet(ip, port, "/api/v1/access/session", {
      Host: `${HOSTNAME}:1`,
      Cookie: cookie,
    });
    expect(wrongPort.status).toBe(403);

    const directIp = await rawGet(ip, port, "/api/v1/access/session", {
      Host: `${ip}:${port}`,
      Cookie: cookie,
    });
    expect(directIp.status).toBe(200);
  });

  it("Socket.IO (polling+websocket) works for a trusted panel via the hostname, and a display gets no PIN there", async (ctx) => {
    const ip = lanAddress();
    if (ip === undefined) return;
    dir = await mkdtemp(join(tmpdir(), "miroli-j5b-sock-"));
    const secret = await prepareOwnerAccess(dir);
    built = await buildApp({ logger: false, dataDir: dir, panelHostname: HOSTNAME });
    const address = await built.app.listen({ host: "0.0.0.0", port: 0 });
    const port = Number(new URL(address).port);
    const headers = {
      Host: `${HOSTNAME}:${port}`,
      Origin: `http://${HOSTNAME}:${port}`,
      Cookie: sessionCookieHeader(secret),
    };

    // Raw Engine.IO polling handshake (the xhr client cannot override
    // Host): exact hostname is admitted, a foreign name is not.
    const handshake = await lanGet(
      ctx,
      ip,
      port,
      "/socket.io/?EIO=4&transport=polling&kind=control-panel",
      headers,
    );
    expect(handshake.status).toBe(200);
    expect(handshake.body).toContain('"sid"');
    const badHandshake = await rawGet(
      ip,
      port,
      "/socket.io/?EIO=4&transport=polling&kind=control-panel",
      { ...headers, Host: `other.local:${port}` },
    );
    // Engine.IO surfaces middleware denial as a failed handshake (400).
    expect(badHandshake.status).toBeGreaterThanOrEqual(400);

    const panel = clientIo(`http://${ip}:${port}`, {
      query: { kind: "control-panel" },
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: headers,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        panel.on("connect", resolve);
        panel.on("connect_error", reject);
      });
    } finally {
      panel.disconnect();
    }

    // A display-kind socket through the panel hostname is transport
    // admitted for a trusted device, but the owner role is not a
    // network display and the hostname never yields the PIN screen.
    const display = clientIo(`http://${ip}:${port}`, {
      query: { kind: "display" },
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: headers,
    });
    const setupPayloads: unknown[] = [];
    display.on("access:setup", (payload: unknown) => setupPayloads.push(payload));
    try {
      await new Promise<void>((resolve, reject) => {
        display.on("connect", resolve);
        display.on("connect_error", reject);
        setTimeout(() => reject(new Error("display connect timed out")), 5_000).unref?.();
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(setupPayloads).toEqual([]);
    } finally {
      display.disconnect();
    }
  });
});
