/**
 * Working `/display/` page assembly (MC-003G5 + MC-003G6 service layer).
 *
 * One sync client (G4) feeds one Placement layer; only `onPage(ready)`
 * reaches Placement, with the rotation of that delivered page. The G6
 * service layer above the page consumes the same client's
 * `onStateChange` snapshots and `onScreenTest` events: pre-first-page
 * splash/recovery on black, a single corner indicator after a page was
 * shown, and the 3 s screen-test confirmation. Connection loss never
 * clears the shown page, its background, rotation or widget timers.
 *
 * Importing this module starts nothing: call {@link mountDisplay}.
 */
import {
  createDisplaySyncClient,
  type DisplaySyncClient,
  type DisplaySyncClientOptions,
} from "./sync/displaySyncClient";
import {
  createWidgetPlacementLayer,
  type WidgetPlacementDependencies,
  type WidgetPlacementLayer,
} from "./placement/widgetPlacement";
import { createServiceLayer, type ServiceLayer } from "./service/serviceLayer";

export interface MountDisplayDependencies {
  /** Sync-client factory; defaults to the real G4 client. */
  readonly createSyncClient?: (options: DisplaySyncClientOptions) => DisplaySyncClient;
  /** Extra sync options (url, socket factory, environment) for tests. */
  readonly syncOptions?: Omit<
    DisplaySyncClientOptions,
    "onPage" | "onStateChange" | "onScreenTest" | "diagnosticsSource" | "restartSource"
  >;
  /** Placement dependencies (runtime/registry/loaders) for tests. */
  readonly placementDependencies?: WidgetPlacementDependencies;
  /** Timer injection shared with the service layer; defaults to the sync environment, then globals. */
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  /** Monotonic clock shared with the sync client; defaults to its environment, then `performance.now()`. */
  readonly now?: () => number;
  /** Visibility subscription shared with the sync client; defaults to its environment, then the document. */
  readonly onVisibilityChange?: (callback: () => void) => () => void;
}

export interface MountedDisplay {
  /** Idempotent: stop client, release timers/handlers, destroy layer, remove owned DOM. */
  destroy(): void;
}

export { SCREEN_TEST_VISIBLE_MS } from "./service/serviceLayer";

export function mountDisplay(
  root: HTMLElement,
  dependencies: MountDisplayDependencies = {},
): MountedDisplay {
  const doc = root.ownerDocument ?? document;
  const syncEnvironment = dependencies.syncOptions?.environment;
  const setTimeoutFn =
    dependencies.setTimeout ??
    syncEnvironment?.setTimeout ??
    ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn =
    dependencies.clearTimeout ??
    syncEnvironment?.clearTimeout ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const nowFn =
    dependencies.now ??
    syncEnvironment?.now ??
    (() => globalThis.performance?.now?.() ?? Date.now());

  let destroyed = false;

  const appRoot = doc.createElement("div");
  appRoot.className = "display-app";

  const pageContainer = doc.createElement("div");
  pageContainer.className = "display-page";
  appRoot.append(pageContainer);

  root.append(appRoot);

  const onContextMenu = (event: Event): void => {
    event.preventDefault();
  };
  appRoot.addEventListener("contextmenu", onContextMenu);

  const layer: WidgetPlacementLayer = createWidgetPlacementLayer(
    pageContainer,
    dependencies.placementDependencies ?? {},
  );

  // The service layer measures the same container Placement measures and
  // reuses its logical canvas; it is created before the client starts.
  const service: ServiceLayer = createServiceLayer(appRoot, {
    now: nowFn,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    onVisibilityChange: dependencies.onVisibilityChange ?? syncEnvironment?.onVisibilityChange,
    measure: () => ({ width: pageContainer.clientWidth, height: pageContainer.clientHeight }),
    resizeTarget: pageContainer,
  });

  let lastPageId: string | undefined;
  let lastLocale = "ru-RU";
  let lastTimeZone = "UTC";
  let lastRotation: 0 | 90 | 180 | 270 = 0;

  const createSync = dependencies.createSyncClient ?? createDisplaySyncClient;
  const client: DisplaySyncClient = createSync({
    ...dependencies.syncOptions,
    environment: {
      ...syncEnvironment,
      now: nowFn,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      ...(dependencies.onVisibilityChange && {
        onVisibilityChange: dependencies.onVisibilityChange,
      }),
    },
    onPage: (ready) => {
      if (destroyed) return;
      lastPageId = ready.page.id;
      lastLocale = ready.language;
      lastTimeZone = ready.timeZone;
      lastRotation = ready.rotation;
      // Only a page actually handed over here may turn the service
      // layer: rotation of a pending/cancelled frame never applies.
      service.setRotation(ready.rotation);
      layer.apply({
        page: ready.page,
        locale: ready.language,
        timeZone: ready.timeZone,
        rotation: ready.rotation,
      });
      service.update(client.getSnapshot());
    },
    onStateChange: (snapshot) => {
      if (destroyed) return;
      service.update(snapshot);
    },
    onScreenTest: () => {
      if (destroyed) return;
      service.showScreenTest();
    },
    // MC-003I2: local setup overlay only (server sends it solely to the
    // verified direct-local display socket); widgets/page untouched.
    onAccessSetup: (payload) => {
      if (destroyed) return;
      service.showAccessSetup(payload);
    },
    // Explicit revocation clears the shown page and frees its widgets;
    // an ordinary network loss keeps them (handled by G4/G6 paths).
    onAccessRevoked: () => {
      if (destroyed) return;
      service.showAccessSetup(null);
      try {
        layer.apply({
          page: {
            id: lastPageId ?? "00000000-0000-0000-0000-000000000000",
            background: { color: "#000000" },
            widgets: [],
          },
          locale: lastLocale,
          timeZone: lastTimeZone,
          rotation: lastRotation,
        });
      } catch {
        /* Teardown of the revoked page never breaks the screen. */
      }
    },
    // H3: the applied page's Runtime diagnostics go out on this same
    // socket, only after `layer.apply` above succeeded for the pair.
    diagnosticsSource: layer,
    // H4: targeted restarts of placed instances use the same socket and
    // the same Placement/Runtime checks, never a second channel.
    restartSource: layer,
  });

  client.start();

  return {
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      try {
        client.stop();
      } catch {
        // Teardown continues regardless of a broken client.
      }
      try {
        service.destroy();
      } catch {
        // Teardown continues regardless of a broken service layer.
      }
      appRoot.removeEventListener("contextmenu", onContextMenu);
      try {
        layer.destroy();
      } catch {
        // Placement already contains per-instance failures.
      }
      appRoot.remove();
    },
  };
}
