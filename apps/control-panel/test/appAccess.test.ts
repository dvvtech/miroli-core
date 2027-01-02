import { createApp, type App as VueApp } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessSessionResponse } from "@miroli/shared";
import { createPinia } from "pinia";
import App from "../src/App.vue";
import { router } from "../src/router";
import { createPanelI18n } from "../src/i18n";

/* ------------------------------------------------------------------ */
/* Fake Socket.IO client                                               */
/* ------------------------------------------------------------------ */
type Handler = (...args: unknown[]) => void;

const socketRegistry = vi.hoisted(() => ({ sockets: [] as FakeSocketLike[] }));

interface FakeSocketLike {
  listeners: Map<string, Set<Handler>>;
  connected: boolean;
  disconnectCalls: number;
  emitted: { event: string; payload: unknown }[];
  io: { on: (event: string, cb: Handler) => void };
  fire: (event: string, ...args: unknown[]) => void;
}

class FakeSocket implements FakeSocketLike {
  listeners = new Map<string, Set<Handler>>();
  connected = false;
  disconnectCalls = 0;
  emitted: { event: string; payload: unknown }[] = [];
  io = { on: () => undefined };

  on(event: string, cb: Handler): this {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(cb);
    this.listeners.set(event, set);
    return this;
  }
  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }
  disconnect(): this {
    this.disconnectCalls += 1;
    this.connected = false;
    return this;
  }
  emit(event: string, payload?: unknown): this {
    this.emitted.push({ event, payload });
    return this;
  }
  fire(event: string, ...args: unknown[]): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args);
  }
}

vi.mock("socket.io-client", () => ({
  io: () => {
    const socket = new FakeSocket();
    socketRegistry.sockets.push(socket);
    return socket;
  },
}));

/* ------------------------------------------------------------------ */
/* Stateful fake backend                                               */
/* ------------------------------------------------------------------ */
interface FakeDevice {
  id: string;
  name: string;
  role: "owner" | "panel" | "display";
  createdAt: string;
  lastActivityAt: string;
  connected: boolean;
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

class FakeServer {
  device: FakeDevice | null = null;
  protectionEnabled = true;
  inviteAvailable = true;
  invite: { role: "panel" | "display"; expiresAt: string; attemptsRemaining: number } | null = null;
  transfer: {
    proposalId: string;
    fromDeviceId: string;
    toDeviceId: string;
    createdAt: string;
    expiresAt: string;
  } | null = null;
  devices: FakeDevice[] = [
    {
      id: "owner-1",
      name: "Владелец",
      role: "owner",
      createdAt: "2026-01-01T10:00:00.000Z",
      lastActivityAt: "2026-01-02T10:00:00.000Z",
      connected: true,
    },
    {
      id: "panel-1",
      name: "Панель дома",
      role: "panel",
      createdAt: "2026-01-03T10:00:00.000Z",
      lastActivityAt: "2026-01-04T10:00:00.000Z",
      connected: false,
    },
  ];
  calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  /** One-shot hooks consumed by the next matching request. */
  sessionJsonGate: (() => Promise<unknown>) | null = null;
  sessionGate: (() => Promise<Response>) | null = null;
  redeemGate: (() => Promise<Response>) | null = null;
  failNextSession = false;

  session(): AccessSessionResponse {
    return {
      state: "ready",
      protectionEnabled: this.protectionEnabled,
      hasOwner: true,
      authenticated: this.device !== null,
      device: this.device
        ? { id: this.device.id, name: this.device.name, role: this.device.role }
        : null,
      inviteAvailable: this.inviteAvailable || this.invite !== null,
      invite: this.device?.role === "owner" && this.invite !== null ? { ...this.invite } : null,
      ownershipTransfer:
        this.device !== null &&
        this.transfer !== null &&
        (this.transfer.fromDeviceId === this.device.id ||
          this.transfer.toDeviceId === this.device.id)
          ? { ...this.transfer }
          : null,
    };
  }

  asOwner(): this {
    this.device = this.devices.find((d) => d.role === "owner")!;
    this.inviteAvailable = false;
    return this;
  }
  asPanel(): this {
    this.device = this.devices.find((d) => d.role === "panel")!;
    this.inviteAvailable = false;
    return this;
  }

  fetch = (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body !== "") {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    if (url.startsWith("/api/v1/access")) {
      this.calls.push({ url, method, body });
    }
    if (url === "/api/v1/health") {
      return Promise.resolve(jsonResponse({ status: "ok", version: "test" }));
    }
    if (url === "/api/v1/configuration/status") {
      return Promise.resolve(
        jsonResponse({
          status: "ready",
          revision: 3,
          source: "current",
          warnings: [],
          writeObstacles: [],
          canRetry: false,
        }),
      );
    }
    if (url === "/api/v1/configuration/retry") {
      return Promise.resolve(jsonResponse({ status: "recovery", code: "load-failed" }));
    }
    if (url === "/api/v1/access/session") {
      if (this.failNextSession) {
        this.failNextSession = false;
        return Promise.reject(new Error("network down"));
      }
      if (this.sessionGate !== null) {
        const gate = this.sessionGate;
        this.sessionGate = null;
        return gate();
      }
      if (this.sessionJsonGate !== null) {
        const gate = this.sessionJsonGate;
        this.sessionJsonGate = null;
        const session = this.session();
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => gate().then(() => session),
        } as Response);
      }
      return Promise.resolve(jsonResponse(this.session()));
    }
    if (url === "/api/v1/access/redeem") {
      if (this.redeemGate !== null) {
        const gate = this.redeemGate;
        this.redeemGate = null;
        return gate();
      }
      const pin = String(body.pin ?? "");
      if (pin !== "012345") {
        return Promise.resolve(jsonResponse({ code: "invalid-pin", attemptsRemaining: 2 }, 403));
      }
      this.device = {
        id: "owner-1",
        name: String(body.name ?? "Владелец"),
        role: "owner",
        createdAt: "2026-01-01T10:00:00.000Z",
        lastActivityAt: "2026-01-02T10:00:00.000Z",
        connected: true,
      };
      this.devices = [this.device, ...this.devices.filter((d) => d.id !== "owner-1")];
      this.inviteAvailable = false;
      this.invite = null;
      return Promise.resolve(jsonResponse({ device: { id: "owner-1" } }));
    }
    if (url === "/api/v1/access/logout") {
      this.devices = this.devices.filter((d) => d.id !== this.device?.id);
      this.device = null;
      return Promise.resolve(jsonResponse({ loggedOut: true }));
    }
    if (url === "/api/v1/access/devices") {
      return Promise.resolve(
        jsonResponse({
          devices: this.devices.map((d) => ({
            ...d,
            isCurrent: d.id === this.device?.id,
          })),
        }),
      );
    }
    const renameMatch = /^\/api\/v1\/access\/devices\/(.+)\/rename$/.exec(url);
    if (renameMatch) {
      const target = this.devices.find((d) => d.id === renameMatch[1]);
      if (target) target.name = String(body.name ?? target.name);
      if (target && this.device !== null && this.device.id === renameMatch[1]) {
        this.device.name = target.name;
      }
      return Promise.resolve(jsonResponse({ device: { id: renameMatch[1] } }));
    }
    const revokeMatch = /^\/api\/v1\/access\/devices\/(.+)\/revoke$/.exec(url);
    if (revokeMatch) {
      this.devices = this.devices.filter((d) => d.id !== revokeMatch[1]);
      return Promise.resolve(jsonResponse({ revoked: true }));
    }
    if (url === "/api/v1/access/revoke-others") {
      this.devices = this.devices.filter((d) => d.role === "owner");
      return Promise.resolve(jsonResponse({ revokedDeviceIds: ["panel-1"] }));
    }
    if (url === "/api/v1/access/invites" && method === "POST") {
      this.invite = {
        role: body.role as "panel" | "display",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        attemptsRemaining: 5,
      };
      return Promise.resolve(jsonResponse({ invite: { ...this.invite } }));
    }
    if (url === "/api/v1/access/invites/cancel") {
      this.invite = null;
      return Promise.resolve(jsonResponse({ cancelled: true }));
    }
    if (url === "/api/v1/access/protection") {
      this.protectionEnabled = body.protectionEnabled === true;
      return Promise.resolve(
        jsonResponse({ protectionEnabled: this.protectionEnabled, state: "ready" }),
      );
    }
    if (url === "/api/v1/access/ownership/propose") {
      this.transfer = {
        proposalId: "proposal-1",
        fromDeviceId: this.device?.id ?? "owner-1",
        toDeviceId: String(body.targetDeviceId ?? ""),
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
      return Promise.resolve(jsonResponse({ ownershipTransfer: { ...this.transfer } }));
    }
    if (url === "/api/v1/access/ownership/accept") {
      if (this.transfer) {
        const from = this.devices.find((d) => d.id === this.transfer!.fromDeviceId);
        const to = this.devices.find((d) => d.id === this.transfer!.toDeviceId);
        if (from) from.role = "panel";
        if (to) to.role = "owner";
        if (to && this.device !== null && this.device.id === to.id) this.device.role = "owner";
        if (from && this.device !== null && this.device.id === from.id) {
          this.device.role = "panel";
        }
      }
      this.transfer = null;
      return Promise.resolve(jsonResponse({ ownershipTransfer: { proposalId: "proposal-1" } }));
    }
    if (url === "/api/v1/access/ownership/cancel") {
      this.transfer = null;
      return Promise.resolve(jsonResponse({ cancelled: true }));
    }
    return Promise.resolve(jsonResponse({ code: "not-found" }, 404));
  };
}

/* ------------------------------------------------------------------ */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function flushUi(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await Promise.resolve();
  }
  await sleep(5);
  for (let i = 0; i < 40; i++) {
    await Promise.resolve();
  }
}

let server: FakeServer;
let app: VueApp<Element> | undefined;
let root: HTMLElement;

function mountPanel(): HTMLElement {
  root = document.createElement("div");
  document.body.append(root);
  vi.stubGlobal("fetch", server.fetch);
  window.location.hash = "#/settings";
  app = createApp(App);
  app.use(createPinia());
  app.use(createPanelI18n("ru"));
  app.use(router);
  app.mount(root);
  void router.push("/settings");
  return root;
}

function byTestId(id: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`no element with data-testid=${id}`);
  return el;
}

async function setInput(el: HTMLInputElement, value: string): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await flushUi();
}

beforeEach(() => {
  server = new FakeServer();
  socketRegistry.sockets.length = 0;
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("MC-003I3 control panel access UI", () => {
  it("redeems with a leading-zero PIN as text, clears the PIN and keeps the name on error", async () => {
    mountPanel();
    await flushUi();
    const pinInput = byTestId("access-pin") as HTMLInputElement;
    const nameInput = byTestId("device-name") as HTMLInputElement;
    await setInput(nameInput, "Телефон владельца");
    await setInput(pinInput, "999999");
    byTestId("redeem-submit").click();
    await flushUi();
    const redeem = server.calls.find((c) => c.url.endsWith("/redeem"))!;
    expect(redeem.body).toMatchObject({ pin: "999999", name: "Телефон владельца" });
    expect(typeof redeem.body.pin).toBe("string");
    expect(pinInput.value).toBe("");
    expect(nameInput.value).toBe("Телефон владельца");
    expect(root.textContent).toContain("Осталось попыток: 2");
  });

  it("accepts a leading-zero PIN and verifies the server role after redeem", async () => {
    mountPanel();
    await flushUi();
    await setInput(byTestId("access-pin") as HTMLInputElement, "012345");
    byTestId("redeem-submit").click();
    await flushUi();
    await flushUi();
    const redeem = server.calls.find((c) => c.url.endsWith("/redeem"))!;
    expect(redeem.body.pin).toBe("012345");
    expect(root.textContent).toContain("Устройства");
    expect(root.textContent).toContain("Безопасность");
    expect(root.querySelector('[data-testid="access-pin"]')).toBeNull();
  });

  it("guards against double submit while a redeem is in flight", async () => {
    let release: (() => void) | undefined;
    server.redeemGate = () =>
      new Promise<Response>((resolve) => {
        release = () => {
          server.device = server.devices.find((d) => d.role === "owner")!;
          server.inviteAvailable = false;
          resolve(jsonResponse({ device: { id: "owner-1" } }));
        };
      });
    mountPanel();
    await flushUi();
    await setInput(byTestId("access-pin") as HTMLInputElement, "012345");
    const submit = byTestId("redeem-submit") as HTMLButtonElement;
    submit.click();
    await flushUi();
    submit.click();
    submit.click();
    await flushUi();
    expect(server.calls.filter((c) => c.url.endsWith("/redeem"))).toHaveLength(1);
    expect(submit.disabled).toBe(true);
    release!();
    await flushUi();
    await flushUi();
    expect(root.textContent).toContain("Устройства");
  });

  it("shows lockout timing from the server error extras", async () => {
    server.redeemGate = () =>
      Promise.resolve(
        jsonResponse(
          {
            code: "pin-rate-limited",
            lockoutUntil: new Date(Date.now() + 60_000).toISOString(),
          },
          429,
        ),
      );
    mountPanel();
    await flushUi();
    await setInput(byTestId("access-pin") as HTMLInputElement, "012345");
    byTestId("redeem-submit").click();
    await flushUi();
    expect(root.textContent).toContain("Пауза после неверных попыток");
    expect((byTestId("redeem-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a slow earlier session response cannot resurrect a stale owner role", async () => {
    let releaseJson: (() => void) | undefined;
    const ownerSession = server.asOwner().session();
    server.sessionJsonGate = () =>
      new Promise<unknown>((resolve) => {
        releaseJson = () => resolve(undefined);
      });
    mountPanel();
    await flushUi();
    // A fresher check (focus) runs against the now-unauthenticated server.
    server.device = null;
    server.inviteAvailable = true;
    window.dispatchEvent(new Event("focus"));
    await flushUi();
    await flushUi();
    expect(root.textContent).not.toContain("Безопасность");
    // The stale owner body finally arrives; it must be discarded.
    releaseJson!();
    await flushUi();
    expect(root.textContent).not.toContain("Безопасность");
    expect(root.textContent).not.toContain("Панель дома");
    expect(ownerSession.device?.role).toBe("owner");
    expect(root.querySelector('[data-testid="access-pin"]')).not.toBeNull();
  });

  it("guest mode loses ordinary management immediately when protection is turned on", async () => {
    server.protectionEnabled = false;
    server.inviteAvailable = false;
    mountPanel();
    await flushUi();
    expect(root.textContent).toContain("Гостевой режим");
    expect(root.querySelector('[data-testid="devices-section"]')).toBeNull();
    const socket = socketRegistry.sockets[0]!;
    socket.connected = true;
    server.protectionEnabled = true;
    socket.fire("access:changed", { reason: "protection-changed" });
    await flushUi();
    await flushUi();
    expect(root.textContent).not.toContain("Гостевой режим");
    expect(root.textContent).toContain("Защита включена");
    expect(socket.disconnectCalls).toBeGreaterThan(0);
  });

  it("panel logs out with confirmation and private data disappears", async () => {
    server.asPanel();
    mountPanel();
    await flushUi();
    expect(root.textContent).toContain("Панель дома");
    expect(root.querySelector('[data-testid="protection-on"]')).toBeNull();
    byTestId("logout").click();
    await flushUi();
    byTestId("logout-confirm").click();
    await flushUi();
    await flushUi();
    expect(server.calls.some((c) => c.url.endsWith("/logout"))).toBe(true);
    expect(root.querySelector('[data-testid="devices-section"]')).toBeNull();
    expect(root.textContent).toContain("Защита включена");
  });

  it("owner revokes another device by id and updates the list", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    expect(root.textContent).toContain("Панель дома");
    byTestId("revoke-panel-1").click();
    await flushUi();
    byTestId("revoke-confirm-panel-1").click();
    await flushUi();
    await flushUi();
    expect(server.calls.some((c) => c.url === "/api/v1/access/devices/panel-1/revoke")).toBe(true);
    expect(root.textContent).not.toContain("Панель дома");
  });

  it("owner toggles protection off with confirmation and on again", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    byTestId("protection-off").click();
    await flushUi();
    expect(root.textContent).toContain("для всех клиентов локальной сети");
    byTestId("protection-off-confirm").click();
    await flushUi();
    await flushUi();
    expect(server.protectionEnabled).toBe(false);
    expect(root.querySelector('[data-testid="protection-on"]')).not.toBeNull();
    byTestId("protection-on").click();
    await flushUi();
    await flushUi();
    expect(server.protectionEnabled).toBe(true);
  });

  it("transfer: owner proposes, the panel accepts, roles change only after the server", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    byTestId("transfer-propose").click();
    await flushUi();
    byTestId("transfer-propose-confirm").click();
    await flushUi();
    await flushUi();
    expect(server.transfer).not.toBeNull();
    expect(root.textContent).toContain("Предложение действует");

    // The panel side in a second mount against the same fake server.
    app?.unmount();
    server.device = server.devices.find((d) => d.role === "panel")!;
    mountPanel();
    await flushUi();
    expect(root.textContent).toContain("предлагает вам владение");
    byTestId("transfer-accept").click();
    await flushUi();
    await flushUi();
    expect(server.devices.find((d) => d.id === "panel-1")?.role).toBe("owner");
    expect(root.querySelector('[data-testid="security-section"]')).not.toBeNull();
  });

  it("a transient session-check failure retries while the socket stays connected and blocks commands meanwhile", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    const socket = socketRegistry.sockets[0]!;
    socket.connected = true;
    server.failNextSession = true;
    socket.fire("connect");
    await flushUi();
    const testButton = byTestId("screen-test") as HTMLButtonElement;
    expect(testButton.disabled).toBe(true);
    expect(socket.disconnectCalls).toBe(0);
    await sleep(2_300);
    await flushUi();
    expect(testButton.disabled).toBe(false);
    expect(socket.disconnectCalls).toBe(0);
  });

  it("simultaneous connect and access:changed collapse to the newest verdict without a stale disconnect loop", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    const socket = socketRegistry.sockets[0]!;
    socket.connected = true;
    // First (stale) check hangs on json; the second decides revoked.
    let releaseJson: (() => void) | undefined;
    server.sessionJsonGate = () =>
      new Promise<unknown>((resolve) => {
        releaseJson = () => resolve(undefined);
      });
    socket.fire("connect");
    await flushUi();
    server.device = null;
    server.inviteAvailable = true;
    socket.fire("access:changed", { reason: "device-revoked" });
    await flushUi();
    await flushUi();
    expect(root.textContent).not.toContain("Безопасность");
    const disconnectsAfterFresh = socket.disconnectCalls;
    releaseJson!();
    await flushUi();
    expect(root.textContent).not.toContain("Безопасность");
    // The stale completion must not disconnect again or resurrect data.
    expect(socket.disconnectCalls).toBe(disconnectsAfterFresh);
    expect(socket.connected).toBe(false);
  });

  it("a display-role session at the panel root redirects to /display/", async () => {
    const replace = vi.fn();
    Object.defineProperty(window, "location", {
      value: { replace, href: "http://localhost/" },
      configurable: true,
    });
    server.device = {
      id: "disp-1",
      name: "Экран кухни",
      role: "display",
      createdAt: "2026-01-01T10:00:00.000Z",
      lastActivityAt: "2026-01-02T10:00:00.000Z",
      connected: true,
    };
    server.inviteAvailable = false;
    mountPanel();
    await flushUi();
    expect(replace).toHaveBeenCalledWith("/display/");
    expect(root.querySelector('[data-testid="devices-section"]')).toBeNull();
  });

  it("cleans timers and sockets on unmount", async () => {
    server.asOwner();
    mountPanel();
    await flushUi();
    const socket = socketRegistry.sockets[0]!;
    app?.unmount();
    app = undefined;
    expect(socket.disconnectCalls).toBeGreaterThan(0);
    const callsAfterUnmount = server.calls.length;
    await sleep(50);
    expect(server.calls.length).toBe(callsAfterUnmount);
  });

  it("reconnects a guest after a server disconnect and a new open-mode verdict", async () => {
    server.protectionEnabled = false;
    server.inviteAvailable = false;
    mountPanel();
    await flushUi();
    const old = socketRegistry.sockets[0]!;
    server.protectionEnabled = true;
    old.fire("disconnect", "io server disconnect");
    await flushUi();
    expect(root.textContent).toContain("Защита включена");
    server.protectionEnabled = false;
    window.dispatchEvent(new Event("focus"));
    await flushUi();
    expect(root.textContent).toContain("Гостевой режим");
    expect(socketRegistry.sockets).toHaveLength(2);
    const fresh = socketRegistry.sockets[1]!;
    fresh.connected = true;
    fresh.fire("connect");
    await flushUi();
    expect((byTestId("screen-test") as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the confirmed panel connection when logout never reached the backend", async () => {
    server.asPanel();
    const original = server.fetch;
    const logout = vi.fn(async () => {
      throw new Error("offline");
    });
    server.fetch = (url, init) => (url.endsWith("/logout") ? logout() : original(url, init));
    mountPanel();
    await flushUi();
    const socket = socketRegistry.sockets[0]!;
    socket.connected = true;
    socket.fire("connect");
    await flushUi();
    byTestId("logout").click();
    await flushUi();
    byTestId("logout-confirm").click();
    await flushUi();
    expect(logout).toHaveBeenCalledTimes(1);
    expect(socket.disconnectCalls).toBe(0);
    expect(byTestId("devices-section").textContent).toContain("Панель дома");
    expect((byTestId("screen-test") as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not start a session check or create a socket after unmount during redeem", async () => {
    let reject!: (error: Error) => void;
    server.redeemGate = () =>
      new Promise<Response>((_, fail) => {
        reject = fail;
      });
    mountPanel();
    await flushUi();
    await setInput(byTestId("access-pin") as HTMLInputElement, "012345");
    byTestId("redeem-submit").click();
    await flushUi();
    app!.unmount();
    app = undefined;
    const calls = server.calls.length;
    server.asOwner();
    reject(new Error("lost response"));
    await flushUi();
    expect(server.calls).toHaveLength(calls);
    expect(socketRegistry.sockets).toHaveLength(0);
  });

  it("uses the verified role even if a redundant second check would fail", async () => {
    mountPanel();
    await flushUi();
    server.redeemGate = async () => {
      server.asOwner();
      server.sessionGate = async () => {
        server.failNextSession = true;
        return jsonResponse(server.session());
      };
      throw new Error("lost response");
    };
    await setInput(byTestId("access-pin") as HTMLInputElement, "012345");
    byTestId("redeem-submit").click();
    await flushUi();
    expect(server.calls.filter((c) => c.url.endsWith("/redeem"))).toHaveLength(1);
    expect(socketRegistry.sockets).toHaveLength(1);
    expect(byTestId("security-section")).toBeDefined();
  });

  it("aborts pending session reads on unmount", async () => {
    let signal: AbortSignal | null | undefined;
    server.fetch = (_, init) => {
      signal = init?.signal;
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      });
    };
    mountPanel();
    await flushUi();
    expect(signal?.aborted).toBe(false);
    app!.unmount();
    app = undefined;
    expect(signal?.aborted).toBe(true);
    await flushUi();
    expect(socketRegistry.sockets).toHaveLength(0);
  });
});
