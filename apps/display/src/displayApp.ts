/**
 * Working `/display/` page assembly (MC-003G5).
 *
 * One sync client (G4) feeds one Placement layer; only `onPage(ready)`
 * reaches Placement. Connection/service states never clear the shown
 * page: `onStateChange` is used only to swap the pre-first-page splash
 * for the brief recovery note. The G6 service layer (D8 thresholds,
 * icons) is not implemented here; the temporary screen-test overlay is
 * the former MC-001 message shown for three seconds.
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

export interface MountDisplayDependencies {
  /** Sync-client factory; defaults to the real G4 client. */
  readonly createSyncClient?: (options: DisplaySyncClientOptions) => DisplaySyncClient;
  /** Extra sync options (url, socket factory, environment) for tests. */
  readonly syncOptions?: Omit<
    DisplaySyncClientOptions,
    "onPage" | "onStateChange" | "onScreenTest"
  >;
  /** Placement dependencies (runtime/registry/loaders) for tests. */
  readonly placementDependencies?: WidgetPlacementDependencies;
  /** Timer injection for the screen-test overlay; defaults to globals. */
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

export interface MountedDisplay {
  /** Idempotent: stop client, release timers/handlers, destroy layer, remove owned DOM. */
  destroy(): void;
}

export const SCREEN_TEST_VISIBLE_MS = 3000;

const RECOVERY_MESSAGE =
  "Не удалось загрузить настройки зеркала. Откройте панель управления для восстановления.";

export function mountDisplay(
  root: HTMLElement,
  dependencies: MountDisplayDependencies = {},
): MountedDisplay {
  const doc = root.ownerDocument ?? document;
  const setTimeoutFn =
    dependencies.setTimeout ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn =
    dependencies.clearTimeout ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let destroyed = false;
  let hasShownPage = false;
  let screenTestTimer: unknown;
  let screenTestGeneration = 0;

  const appRoot = doc.createElement("div");
  appRoot.className = "display-app";

  const pageContainer = doc.createElement("div");
  pageContainer.className = "display-page";
  appRoot.append(pageContainer);

  const splash = doc.createElement("div");
  splash.className = "display-splash";
  const splashTitle = doc.createElement("p");
  splashTitle.className = "display-splash-title";
  splashTitle.textContent = "Miroli";
  const splashMessage = doc.createElement("p");
  splashMessage.className = "display-splash-message";
  splashMessage.hidden = true;
  splash.append(splashTitle, splashMessage);
  appRoot.append(splash);

  const screenTest = doc.createElement("p");
  screenTest.className = "display-screen-test";
  screenTest.textContent = "Miroli работает";
  screenTest.hidden = true;
  appRoot.append(screenTest);

  root.append(appRoot);

  const onContextMenu = (event: Event): void => {
    event.preventDefault();
  };
  appRoot.addEventListener("contextmenu", onContextMenu);

  const layer: WidgetPlacementLayer = createWidgetPlacementLayer(
    pageContainer,
    dependencies.placementDependencies ?? {},
  );

  const createSync = dependencies.createSyncClient ?? createDisplaySyncClient;
  const client: DisplaySyncClient = createSync({
    ...dependencies.syncOptions,
    onPage: (ready) => {
      if (destroyed) return;
      hasShownPage = true;
      splash.hidden = true;
      layer.apply({
        page: ready.page,
        locale: ready.language,
        timeZone: ready.timeZone,
        rotation: ready.rotation,
      });
    },
    onStateChange: (snapshot) => {
      if (destroyed || hasShownPage) return;
      // Only the pre-first-page splash reacts; a shown page is never
      // covered, cleared or re-shown from the service state.
      if (snapshot.status === "recovery") {
        splashMessage.hidden = false;
        splashMessage.textContent = RECOVERY_MESSAGE;
      }
    },
    onScreenTest: () => {
      if (destroyed) return;
      const generation = ++screenTestGeneration;
      screenTest.hidden = false;
      if (screenTestTimer !== undefined) clearTimeoutFn(screenTestTimer);
      screenTestTimer = setTimeoutFn(() => {
        if (destroyed || generation !== screenTestGeneration) return;
        screenTestTimer = undefined;
        screenTest.hidden = true;
      }, SCREEN_TEST_VISIBLE_MS);
    },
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
      if (screenTestTimer !== undefined) {
        clearTimeoutFn(screenTestTimer);
        screenTestTimer = undefined;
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
