// @vitest-environment jsdom
import {
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  SOCKET_EVENTS,
  type AccessSetupPayload,
  type DisplayReadyState,
  type DisplayWidget,
} from "@miroli/shared";
import { afterEach, describe, expect, it } from "vitest";
import { mountDisplay, type MountedDisplay } from "../src/displayApp";
import type { DisplaySyncClient, DisplaySyncClientOptions } from "../src/sync/displaySyncClient";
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

    // Revocation clears the shown page and frees the widget instance.
    options.onAccessRevoked?.({ reason: "revoked" });
    await flush();
    expect(destroyed).toBeGreaterThanOrEqual(1);
    expect(root.querySelector("[data-instance-id]")).toBeNull();
    expect(SOCKET_EVENTS.accessSetup).toBe("access:setup");
  });
});
