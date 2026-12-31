// @vitest-environment jsdom
import {
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  SOCKET_EVENTS,
  type AccessSetupPayload,
  type DisplayReadyState,
  type DisplayWidget,
} from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServiceLayer } from "../src/service/serviceLayer";
import { mountDisplay, type MountedDisplay } from "../src/displayApp";
import {
  createDisplaySyncClient,
  type DisplayAdmission,
  type DisplaySyncClient,
  type DisplaySyncClientOptions,
  type DisplaySyncSocketLike,
} from "../src/sync/displaySyncClient";
import { createWidgetRuntime } from "../src/runtime/runtime";
import type { WidgetDefinition } from "../src/runtime/contracts";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const WIDGET = "c07ad522-7a8a-4043-829d-e40c4e6d2234";
const SCHEMA = { label: { type: "string", label: "Label", default: "Widget" } } as const;

let app: MountedDisplay | undefined;
let root: HTMLElement | undefined;

afterEach(() => {
  app?.destroy();
  app = undefined;
  root?.remove();
  root = undefined;
});

function manifest(id: string) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1 });
  if (!parsed.success) throw new Error(`bad manifest ${id}`);
  return parsed.value;
}

const BASE_STYLE = {
  opacity: 1,
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  borderColor: "#FFFFFF",
  padding: 0,
  rotation: 0,
} as const;

function widget(): DisplayWidget {
  return {
    id: WIDGET,
    type: "miroli.clock",
    settingsVersion: 1,
    visible: true,
    layouts: { landscape: { x: 0, y: 0, width: 400, height: 200, zIndex: 0 } },
    style: { ...BASE_STYLE },
    settings: { label: "One" },
  };
}

function ready(): DisplayReadyState {
  return {
    status: "ready",
    streamId: "11111111-1111-4111-8111-111111111111",
    sequence: 1,
    revision: 1,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: { id: PAGE_A, background: { color: "#112233" }, widgets: [widget()] },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe("MC-003I2 local setup screen and revocation", () => {
  it("shows URL, QR and PIN, ignores stale generations, clears on null and on revocation", async () => {
    root = document.createElement("div");
    document.body.append(root);
    Object.defineProperty(root, "clientWidth", { value: 1280, configurable: true });
    Object.defineProperty(root, "clientHeight", { value: 720, configurable: true });

    let destroyed = 0;
    let mountedWith: string | undefined;
    const definition = {
      mount(context: { container: HTMLElement; settings: { label: string } }) {
        mountedWith = context.settings.label;
        context.container.textContent = context.settings.label;
        return {
          destroy() {
            destroyed += 1;
          },
        };
      },
    } as unknown as WidgetDefinition<{ label: string }>;
    const registry = createBuiltinWidgetRegistry([
      { manifest: manifest("miroli.clock"), settings: SCHEMA },
    ]);

    let captured: DisplaySyncClientOptions | undefined;
    const fakeClient: DisplaySyncClient = {
      start() {},
      stop() {},
      close() {},
      getSnapshot() {
        return {
          status: "ready",
          running: true,
          connected: true,
          hasShownPage: true,
          lastAcceptedState: undefined,
          lastShownReadyState: undefined,
          confirmedStatus: "ready",
          lastConfirmedRevision: 1,
          startedAt: 0,
          lastSynchronizedAt: 0,
          syncLostAt: undefined,
          lastShownAt: 0,
        };
      },
      subscribe() {
        return () => undefined;
      },
    };

    app = mountDisplay(root, {
      createSyncClient: (options) => {
        captured = options;
        return fakeClient;
      },
      placementDependencies: {
        registry,
        createRuntime: () =>
          createWidgetRuntime({
            registry,
            getLoader: () => async () => ({ definition, css: undefined }),
          }),
      },
    });

    const options = captured!;
    const pageEl = root.querySelector(".display-page")!;
    Object.defineProperty(pageEl, "clientWidth", { value: 1280, configurable: true });
    Object.defineProperty(pageEl, "clientHeight", { value: 720, configurable: true });
    options.onPage?.(ready());
    await flush();
    for (let i = 0; i < 50 && mountedWith === undefined; i++) {
      await flush();
    }
    const outer = root.querySelector("[data-instance-id]");
    expect(outer).not.toBeNull();
    expect(mountedWith).toBe("One");

    const payload = (overrides: Partial<AccessSetupPayload>): AccessSetupPayload => ({
      generation: 1,
      pin: "123456",
      role: "owner",
      panelUrl: "http://192.168.1.5:3000/",
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      ...overrides,
    });

    options.onAccessSetup?.(payload({}));
    const setup = root.querySelector(".display-access-setup") as HTMLElement;
    expect(setup.hidden).toBe(false);
    expect(root.querySelector(".display-access-setup-pin")?.textContent).toBe("123456");
    expect(root.querySelector(".display-access-setup-url")?.textContent).toBe(
      "http://192.168.1.5:3000/",
    );
    const qr = root.querySelector(".display-access-setup-qr") as HTMLCanvasElement;
    expect(qr).not.toBeNull();
    expect(root.textContent).toContain("Осталось:");
    // The page/widgets keep working underneath the overlay.
    expect(root.querySelector("[data-instance-id]")).not.toBeNull();

    // A stale generation cannot resurrect or replace the current code.
    options.onAccessSetup?.(payload({ generation: 0, pin: "999999" }));
    expect(root.querySelector(".display-access-setup-pin")?.textContent).toBe("123456");

    // Clear wins, and an older generation stays ignored afterwards.
    options.onAccessSetup?.({
      generation: 2,
      pin: null,
      role: null,
      panelUrl: null,
      expiresAt: null,
    });
    expect(setup.hidden).toBe(true);
    options.onAccessSetup?.(payload({ generation: 1 }));
    expect(setup.hidden).toBe(true);

    options.onAccessSetup?.(payload({ generation: 4 }));
    options.onStateChange?.({
      ...fakeClient.getSnapshot(),
      status: "disconnected",
      connected: false,
    });
    expect(setup.hidden).toBe(true);
    expect(root.textContent).not.toContain("123456");
    options.onStateChange?.(fakeClient.getSnapshot());
    options.onAccessSetup?.(payload({ generation: 0, pin: "654321" }));
    expect(setup.hidden).toBe(false);
    expect(root.textContent).toContain("654321");

    // Revocation clears the shown page and frees the widget instance.
    options.onAccessRevoked?.({ reason: "revoked" });
    await flush();
    expect(destroyed).toBeGreaterThanOrEqual(1);
    expect(root.querySelector("[data-instance-id]")).toBeNull();
    expect(SOCKET_EVENTS.accessSetup).toBe("access:setup");
  });
});

it("ticks each second and removes expired PIN without a zero-delay loop", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const layer = createServiceLayer(host, {
    now: Date.now,
    ensureFonts: () => {},
    observeResize: false,
  });
  try {
    layer.showAccessSetup({
      generation: 1,
      pin: "123456",
      role: "owner",
      panelUrl: null,
      expiresAt: new Date(Date.now() + 3000).toISOString(),
    });
    vi.advanceTimersByTime(1000);
    expect(host.textContent).toContain("Осталось: 2 с");
    vi.advanceTimersByTime(2000);
    expect(host.textContent).not.toContain("123456");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    layer.destroy();
    vi.useRealTimers();
  }
});

type Handler = (...args: unknown[]) => void;

class AdmissionFakeSocket implements DisplaySyncSocketLike {
  readonly listeners = new Map<string, Set<Handler>>();
  on(event: string, listener: Handler): void {
    const set = this.listeners.get(event) ?? new Set<Handler>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: Handler): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(): void {}
  connect(): void {
    this.fire("connect");
  }
  disconnect(): void {}
  fire(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }
}

describe("MC-003I2-R1 revocation while disconnected", () => {
  function rig(admission: () => DisplayAdmission) {
    const sockets: AdmissionFakeSocket[] = [];
    const pages: DisplayReadyState[] = [];
    const revoked: string[] = [];
    let hidden = false;
    let visibilityCb: (() => void) | undefined;
    const client = createDisplaySyncClient({
      url: "http://192.0.2.10:3000",
      createSocket: () => {
        const socket = new AdmissionFakeSocket();
        sockets.push(socket);
        return socket;
      },
      environment: {
        checkDisplayAdmission: async () => admission(),
        requestFrame: (cb) => setTimeout(cb, 0),
        cancelFrame: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        isHidden: () => hidden,
        onVisibilityChange: (cb) => {
          visibilityCb = cb;
          return () => undefined;
        },
      },
      onPage: (page) => pages.push(page),
      onAccessRevoked: (p) => revoked.push(p.reason),
    });
    return {
      client,
      sockets,
      pages,
      revoked,
      setHidden: (v: boolean) => {
        hidden = v;
      },
      show: () => visibilityCb?.(),
    };
  }

  async function waitSocket(
    r: ReturnType<typeof rig>,
    index: number,
  ): Promise<AdmissionFakeSocket> {
    for (let i = 0; i < 50 && r.sockets[index] === undefined; i++) await flush();
    return r.sockets[index]!;
  }

  it("confirmed denial after a hidden-tab pending frame clears it and never delivers the stale page", async () => {
    let admission: DisplayAdmission = "admitted";
    const r = rig(() => admission);
    r.setHidden(true);
    r.client.start();
    const socket = await waitSocket(r, 0);
    socket.fire(SOCKET_EVENTS.displayState, ready());
    await flush();
    expect(r.pages).toEqual([]); // frame pending in the hidden tab

    // The screen drops offline; the revocation event is lost with it.
    socket.fire("disconnect");
    admission = "denied";
    await new Promise((resolve) => setTimeout(resolve, 1600));

    expect(r.revoked).toEqual(["revoked"]);
    expect(r.client.getSnapshot().hasShownPage).toBe(false);
    r.setHidden(false);
    r.show();
    await flush();
    expect(r.pages).toEqual([]); // stale generation never paints
    r.client.stop();
  }, 15_000);

  it("unknown admission (plain network loss) keeps the shown page and retries (G6)", async () => {
    let admission: DisplayAdmission = "admitted";
    const r = rig(() => admission);
    r.client.start();
    const socket = await waitSocket(r, 0);
    socket.fire(SOCKET_EVENTS.displayState, ready());
    await flush();
    expect(r.pages).toHaveLength(1);

    socket.fire("disconnect");
    admission = "unknown";
    await new Promise((resolve) => setTimeout(resolve, 1600));

    expect(r.revoked).toEqual([]);
    expect(r.client.getSnapshot().hasShownPage).toBe(true);
    expect(r.sockets.length).toBeGreaterThanOrEqual(2); // retry created a new attempt
    const next = r.sockets[r.sockets.length - 1]!;
    next.fire(SOCKET_EVENTS.displayState, { ...ready(), sequence: 2 });
    await flush();
    expect(r.pages).toHaveLength(2);
    r.client.stop();
  }, 15_000);
});

it("bounds pending admission and ignores late denial after timeout", async () => {
  vi.useFakeTimers();
  let resolveFirst!: (result: DisplayAdmission) => void;
  let checks = 0;
  const revoked = vi.fn();
  const sockets: AdmissionFakeSocket[] = [];
  const client = createDisplaySyncClient({
    environment: {
      checkDisplayAdmission: async () =>
        ++checks === 1
          ? new Promise<DisplayAdmission>((resolve) => {
              resolveFirst = resolve;
            })
          : "admitted",
    },
    createSocket: () => {
      const socket = new AdmissionFakeSocket();
      sockets.push(socket);
      return socket;
    },
    onAccessRevoked: revoked,
  });
  try {
    client.start();
    await vi.advanceTimersByTimeAsync(11500);
    expect(sockets).toHaveLength(1);
    resolveFirst("denied");
    await vi.advanceTimersByTimeAsync(1);
    expect(revoked).not.toHaveBeenCalled();
  } finally {
    client.stop();
    vi.useRealTimers();
  }
});

it("retains a dev-listed LAN screen on reconnect without a device cookie", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    json: async () => ({
      state: "closed",
      authenticated: false,
      device: null,
      devDisplayEligible: true,
    }),
  }));
  const sockets: AdmissionFakeSocket[] = [];
  const revoked = vi.fn();
  const client = createDisplaySyncClient({
    url: "http://192.0.2.10:3000",
    environment: { requestFrame: (cb) => setTimeout(cb, 0), isHidden: () => false },
    createSocket: () => {
      const socket = new AdmissionFakeSocket();
      sockets.push(socket);
      return socket;
    },
    onAccessRevoked: revoked,
  });
  try {
    client.start();
    sockets[0]!.fire(SOCKET_EVENTS.displayState, ready());
    await vi.advanceTimersByTimeAsync(1);
    expect(client.getSnapshot().hasShownPage).toBe(true);
    sockets[0]!.fire("disconnect");
    await vi.advanceTimersByTimeAsync(1100);
    expect(revoked).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
  } finally {
    client.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
