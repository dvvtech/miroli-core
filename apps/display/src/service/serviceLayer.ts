/**
 * Service layer of the Display screen (MC-003G6, D6–D8).
 *
 * One layer above the shown page: the pre-first-page splash on black,
 * recovery text, at most one corner indicator after a page was shown,
 * and the centred screen-test confirmation. The decision is a pure
 * function of the G4 snapshot and monotonic time; DOM updates and the
 * next-threshold one-shot timer are kept separate from that decision.
 * There is no polling, `setInterval` or endless RAF here.
 *
 * Geometry reuses the Placement logical canvas (`computeCanvasGeometry`
 * plus the same centre/rotate/scale transform), so a 24 logical px
 * indicator with 24 logical px right/bottom offsets is 16 CSS px at
 * 1280×720 unrotated, and follows the last page actually handed to
 * Placement (rotation 0 before the first page). The layer never
 * intercepts input and never resizes the page.
 */
import type { AccessSetupPayload, DisplayRotation } from "@miroli/shared";
import QRCode from "qrcode";
import { FONT_FAMILIES, ensureFontFace, fontFamilyStack } from "../fonts/fonts";
import { canvasTransform, type AvailableSize } from "../placement/widgetPlacement";
import { computeCanvasGeometry } from "../placement/geometry";
import type { DisplaySyncSnapshot } from "../sync/displaySyncClient";

export const SERVICE_PREPAGE_CONNECTING_MS = 10_000;
export const SERVICE_PREPAGE_WAITING_MS = 30_000;
export const SERVICE_SYNC_LOST_INDICATOR_MS = 30_000;
export const SCREEN_TEST_VISIBLE_MS = 3000;

export type ServiceLayerKind =
  | "pre-page-logo"
  | "pre-page-connecting"
  | "pre-page-waiting"
  | "pre-page-recovery"
  | "hidden"
  | "disconnected"
  | "recovery-warning";

export type ServiceIndicator = "none" | "disconnected" | "recovery-warning";

export interface ServiceLayerDecision {
  readonly kind: ServiceLayerKind;
  /** Black pre-first-page splash (logo ± caption) is the current base state. */
  readonly showPrePage: boolean;
  readonly indicator: ServiceIndicator;
  /**
   * Absolute monotonic time of the next threshold needing a repaint, or
   * `undefined` when no boundary is pending. A delayed browser timer or
   * a hidden tab never replays skipped phases: the next refresh simply
   * recomputes from the current time.
   */
  readonly nextBoundaryAt: number | undefined;
}

type SnapshotInput = Pick<
  DisplaySyncSnapshot,
  "status" | "hasShownPage" | "confirmedStatus" | "startedAt" | "syncLostAt"
>;

function decision(
  kind: ServiceLayerKind,
  nextBoundaryAt: number | undefined,
): ServiceLayerDecision {
  return {
    kind,
    showPrePage: kind.startsWith("pre-page-"),
    indicator:
      kind === "disconnected"
        ? "disconnected"
        : kind === "recovery-warning"
          ? "recovery-warning"
          : "none",
    nextBoundaryAt,
  };
}

/**
 * Pure G6 state decision from a G4 snapshot and monotonic `now` (same
 * clock scale as the sync client, by default `performance.now()`).
 *
 * - Before the first shown page the confirmed status wins: `recovery`
 *   shows immediately at any elapsed time and survives later disconnects
 *   until the next valid state; a confirmed `ready` whose frame has not
 *   been handed over yet (hidden tab) stays a neutral logo instead of a
 *   fresh timeout caption.
 * - Otherwise elapsed time is measured from `startedAt` (handshakes,
 *   reconnects and invalid data never restart it): logo only below
 *   10 s, "Подключение…" until 30 s, then the waiting caption.
 * - After a page was shown (an empty page counts) the splash never
 *   returns. A confirmed `recovery` paints the single muted-yellow
 *   warning with priority over the grey disconnect icon, which appears
 *   at 30 000 ms without synchronisation (`syncLostAt` is kept across
 *   attempts by G4). A valid `ready` clears both at confirmation time,
 *   before any widget load finishes.
 */
export function resolveServiceLayerState(
  snapshot: SnapshotInput | undefined,
  now: number,
): ServiceLayerDecision {
  if (snapshot === undefined || !snapshot.hasShownPage) {
    if (snapshot?.confirmedStatus === "recovery") {
      return decision("pre-page-recovery", undefined);
    }
    if (
      snapshot?.confirmedStatus === "ready" &&
      snapshot.status !== "disconnected" &&
      snapshot.syncLostAt === undefined
    ) {
      // Correct ready accepted, frame not handed over yet (hidden tab):
      // neutral splash only — no new timeout message.
      return decision("pre-page-logo", undefined);
    }
    const startedAt = snapshot?.startedAt;
    if (startedAt === undefined || !Number.isFinite(startedAt)) {
      return decision("pre-page-logo", undefined);
    }
    const elapsed = Math.max(0, now - startedAt);
    if (elapsed < SERVICE_PREPAGE_CONNECTING_MS) {
      return decision("pre-page-logo", startedAt + SERVICE_PREPAGE_CONNECTING_MS);
    }
    if (elapsed < SERVICE_PREPAGE_WAITING_MS) {
      return decision("pre-page-connecting", startedAt + SERVICE_PREPAGE_WAITING_MS);
    }
    return decision("pre-page-waiting", undefined);
  }

  if (snapshot.confirmedStatus === "recovery") {
    return decision("recovery-warning", undefined);
  }
  const syncLostAt = snapshot.syncLostAt;
  if (syncLostAt !== undefined && Number.isFinite(syncLostAt)) {
    const boundary = syncLostAt + SERVICE_SYNC_LOST_INDICATOR_MS;
    if (now >= boundary) return decision("disconnected", undefined);
    return decision("hidden", boundary);
  }
  return decision("hidden", undefined);
}

export interface ServiceLayerDependencies {
  /** Monotonic clock; defaults to the sync client's scale (`performance.now()`). */
  readonly now?: () => number;
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  /** Visibility subscription; defaults to `document` `visibilitychange`. */
  readonly onVisibilityChange?: ((callback: () => void) => () => void) | undefined;
  /** Measures the available area before rotation; defaults to the host size. */
  readonly measure?: () => AvailableSize;
  /** Element observed for resizes; defaults to the host. */
  readonly resizeTarget?: HTMLElement;
  /** Load the local Inter faces for the service texts. Defaults to the font library. */
  readonly ensureFonts?: () => void;
  /** Observe resizes when `ResizeObserver` exists. Default true. */
  readonly observeResize?: boolean;
}

export interface ServiceLayer {
  /** Recompute from the newest G4 snapshot and reschedule the next boundary. */
  update(snapshot: DisplaySyncSnapshot): void;
  /** Show the screen-test confirmation for 3 s from local receipt. */
  showScreenTest(): void;
  /** Rotation of the last page actually handed to Placement (0 before it). */
  setRotation(rotation: DisplayRotation): void;
  /**
   * Local setup overlay (MC-003I2): shows the panel URL, its QR and the
   * one-time PIN above everything else. `null` clears it; stale
   * generations never resurrect a cleared code. Has priority over the
   * pre-page splash, recovery caption and screen test while visible.
   */
  showAccessSetup(payload: AccessSetupPayload | null): void;
  /** Re-measure and repaint geometry (resize without a Backend included). */
  refreshGeometry(): void;
  /** Idempotent: cancel timers/observers/subscriptions, remove owned DOM. */
  destroy(): void;
}

const CAPTIONS: Readonly<
  Record<ServiceLayerKind, { readonly line1: string; readonly line2: string }>
> = {
  "pre-page-logo": { line1: "", line2: "" },
  "pre-page-connecting": { line1: "Подключение…", line2: "" },
  "pre-page-waiting": { line1: "Ожидание подключения к зеркалу", line2: "" },
  "pre-page-recovery": {
    line1: "Не удалось загрузить настройки зеркала.",
    line2: "Откройте панель управления для восстановления.",
  },
  hidden: { line1: "", line2: "" },
  disconnected: { line1: "", line2: "" },
  "recovery-warning": { line1: "", line2: "" },
};

const FONT_SAMPLE =
  "Miroli Подключение… Ожидание подключения к зеркалу " +
  "Не удалось загрузить настройки зеркала. Откройте панель управления для восстановления.";

function svgIcon(doc: Document, color: string, paths: readonly string[]): SVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", color);
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function checkIcon(doc: Document): SVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 68 68");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "#FFFFFF");
  svg.setAttribute("stroke-width", "3.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const circle = doc.createElementNS("http://www.w3.org/2000/svg", "circle");
  circle.setAttribute("cx", "34");
  circle.setAttribute("cy", "34");
  circle.setAttribute("r", "30");
  const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M20 34l10 10 19-21");
  svg.append(circle, path);
  return svg;
}

export function createServiceLayer(
  host: HTMLElement,
  dependencies: ServiceLayerDependencies = {},
): ServiceLayer {
  const doc = host.ownerDocument ?? document;
  const view = doc.defaultView ?? (globalThis as unknown as Window);
  const nowFn =
    dependencies.now ??
    (() => (typeof view.performance?.now === "function" ? view.performance.now() : Date.now()));
  const setTimeoutFn =
    dependencies.setTimeout ??
    ((callback: () => void, ms: number) => view.setTimeout(callback, ms));
  const clearTimeoutFn =
    dependencies.clearTimeout ??
    ((handle: unknown) => view.clearTimeout(handle as Parameters<Window["clearTimeout"]>[0]));
  const measureFn =
    dependencies.measure ?? (() => ({ width: host.clientWidth, height: host.clientHeight }));

  let destroyed = false;
  let rotation: DisplayRotation = 0;
  let lastSnapshot: DisplaySyncSnapshot | undefined;
  let boundaryTimer: unknown;
  let boundaryGeneration = 0;
  let screenTestUntil: number | undefined;
  let setupPayload: AccessSetupPayload | null = null;
  let setupGeneration = -1;
  let setupQrUrl: string | null = null;
  let current: ServiceLayerDecision = resolveServiceLayerState(undefined, nowFn());

  // --- Owned DOM: service > transformed logical canvas > splash/icons. ---
  const root = doc.createElement("div");
  root.className = "display-service";
  const inter = FONT_FAMILIES.inter;
  if (inter !== undefined) root.style.fontFamily = fontFamilyStack(inter);

  const canvas = doc.createElement("div");
  canvas.className = "display-service-canvas";
  root.append(canvas);

  const prePage = doc.createElement("div");
  prePage.className = "display-service-prepage";
  const logo = doc.createElement("p");
  logo.className = "display-service-logo";
  logo.textContent = "Miroli";
  const caption = doc.createElement("div");
  caption.className = "display-service-caption";
  const captionLine1 = doc.createElement("p");
  captionLine1.className = "display-service-caption-line";
  captionLine1.dataset.line = "1";
  captionLine1.hidden = true;
  const captionLine2 = doc.createElement("p");
  captionLine2.className = "display-service-caption-line display-service-caption-line-2";
  captionLine2.dataset.line = "2";
  captionLine2.hidden = true;
  caption.append(captionLine1, captionLine2);
  prePage.append(logo, caption);
  canvas.append(prePage);

  const disconnectedIcon = doc.createElement("div");
  disconnectedIcon.className = "display-service-indicator display-service-indicator-disconnected";
  // 24×24 logical px, 24 logical px from the right and bottom edges.
  disconnectedIcon.style.cssText =
    "position:absolute;right:24px;bottom:24px;width:24px;height:24px";
  disconnectedIcon.hidden = true;
  disconnectedIcon.append(
    svgIcon(doc, "#90979F", [
      "M11 6l2-2a5 5 0 0 1 7 7l-2 2M13 18l-2 2a5 5 0 0 1-7-7l2-2M3 3l18 18",
    ]),
  );
  const warningIcon = doc.createElement("div");
  warningIcon.className = "display-service-indicator display-service-indicator-warning";
  warningIcon.style.cssText = "position:absolute;right:24px;bottom:24px;width:24px;height:24px";
  warningIcon.hidden = true;
  warningIcon.append(
    svgIcon(doc, "#D2AB4F", [
      "M10.4 4a1.8 1.8 0 0 1 3.2 0l8 14.2a1.8 1.8 0 0 1-1.6 2.7H4A1.8 1.8 0 0 1 2.4 18.2Z M12 9v5m0 3v.2",
    ]),
  );
  canvas.append(disconnectedIcon, warningIcon);

  // Setup overlay (MC-003I2): panel URL + local QR + separate PIN text.
  const setup = doc.createElement("div");
  setup.className = "display-access-setup";
  setup.hidden = true;
  const setupTitle = doc.createElement("p");
  setupTitle.className = "display-access-setup-title";
  setupTitle.textContent = "Подключение панели";
  const setupUrl = doc.createElement("p");
  setupUrl.className = "display-access-setup-url";
  const setupFallbackUrl = doc.createElement("p");
  setupFallbackUrl.className = "display-access-setup-url";
  const setupQr = doc.createElement("canvas");
  setupQr.className = "display-access-setup-qr";
  setupQr.setAttribute("aria-label", "QR-код адреса панели");
  const setupPinLabel = doc.createElement("p");
  setupPinLabel.className = "display-access-setup-pin-label";
  setupPinLabel.textContent = "Код подтверждения";
  const setupPin = doc.createElement("p");
  setupPin.className = "display-access-setup-pin";
  const setupCountdown = doc.createElement("p");
  setupCountdown.className = "display-access-setup-countdown";
  setup.append(
    setupTitle,
    setupUrl,
    setupFallbackUrl,
    setupQr,
    setupPinLabel,
    setupPin,
    setupCountdown,
  );
  canvas.append(setup);

  const screenTest = doc.createElement("div");
  screenTest.className = "display-screen-test";
  screenTest.hidden = true;
  const screenTestLabel = doc.createElement("span");
  screenTestLabel.className = "display-screen-test-label";
  screenTestLabel.textContent = "Miroli";
  screenTest.append(screenTestLabel, checkIcon(doc));
  canvas.append(screenTest);
  // Re-appended last: the setup overlay stays above the screen test.
  canvas.append(setup);

  host.append(root);

  // Lazy local Inter for Latin and Cyrillic; never blocks the first frame,
  // and a late settlement after destroy touches no DOM.
  const ensureFonts =
    dependencies.ensureFonts ??
    (() => {
      if (inter === undefined) return;
      for (const weight of [300, 400]) {
        try {
          void ensureFontFace(inter, weight, doc, FONT_SAMPLE).catch(() => undefined);
        } catch {
          /* System fallback stays available. */
        }
      }
    });
  try {
    ensureFonts();
  } catch {
    /* Font loading must never stop the service layer. */
  }

  function drawSetupQr(url: string): void {
    if (setupQrUrl === url) return;
    setupQrUrl = url;
    try {
      const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
      const modules = qr.modules;
      const quiet = 2;
      const scale = 8;
      const size = (modules.size + quiet * 2) * scale;
      setupQr.width = size;
      setupQr.height = size;
      const ctx = setupQr.getContext("2d");
      if (ctx === null) {
        setupQr.width = 0;
        setupQr.height = 0;
        return;
      }
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = "#000000";
      for (let y = 0; y < modules.size; y++) {
        for (let x = 0; x < modules.size; x++) {
          if (modules.data[y * modules.size + x]) {
            ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
          }
        }
      }
    } catch {
      // QR drawing is best-effort: the printed URL and PIN stay readable,
      // but a stale drawing from a previous URL is always removed.
      setupQr.width = 0;
      setupQr.height = 0;
    }
  }

  function renderSetup(): void {
    const payload = setupPayload;
    const visible =
      payload?.pin != null &&
      payload.expiresAt !== null &&
      Date.parse(payload.expiresAt) > Date.now();
    setup.hidden = !visible;
    if (!visible || !payload?.pin || !payload.expiresAt) {
      setupPayload = null;
      setupPin.textContent = "";
      setupCountdown.textContent = "";
      setupUrl.textContent = "";
      setupFallbackUrl.textContent = "";
      setupFallbackUrl.hidden = true;
      setupQrUrl = null;
      setupQr.width = 0;
      return;
    }
    setupPin.textContent = payload.pin;
    setupCountdown.textContent = `Осталось: ${Math.max(1, Math.ceil((Date.parse(payload.expiresAt) - Date.now()) / 1000))} с`;
    if (payload.panelUrl !== null) {
      setupUrl.textContent = payload.panelUrl;
      setupUrl.hidden = false;
      // First pairing may not resolve the local hostname yet: show the
      // IPv4 address as a labelled fallback, never as proof of mDNS.
      if (payload.panelFallbackUrl) {
        setupFallbackUrl.textContent = `Резервный адрес: ${payload.panelFallbackUrl}`;
        setupFallbackUrl.hidden = false;
      } else {
        setupFallbackUrl.textContent = "";
        setupFallbackUrl.hidden = true;
      }
      setupQr.hidden = false;
      drawSetupQr(payload.panelUrl);
    } else {
      setupUrl.textContent = "Адрес панели недоступен";
      setupUrl.hidden = false;
      setupFallbackUrl.textContent = "";
      setupFallbackUrl.hidden = true;
      setupQr.hidden = true;
    }
  }

  function render(decisionState: ServiceLayerDecision): void {
    root.dataset.state = decisionState.kind;
    renderSetup();
    // During the screen test the splash/recovery screen is visually
    // replaced by the single confirmation; its state keeps updating.
    screenTest.hidden = screenTestUntil === undefined;
    prePage.hidden = !screenTest.hidden || !decisionState.showPrePage;
    const text = CAPTIONS[decisionState.kind];
    captionLine1.textContent = text.line1;
    captionLine1.hidden = text.line1 === "";
    captionLine2.textContent = text.line2;
    captionLine2.hidden = text.line2 === "";
    disconnectedIcon.hidden = decisionState.indicator !== "disconnected";
    warningIcon.hidden = decisionState.indicator !== "recovery-warning";
  }

  function clearBoundaryTimer(): void {
    boundaryGeneration += 1;
    if (boundaryTimer !== undefined) {
      clearTimeoutFn(boundaryTimer);
      boundaryTimer = undefined;
    }
  }

  function scheduleNext(nextBoundaryAt: number | undefined): void {
    clearBoundaryTimer();
    if (destroyed || nextBoundaryAt === undefined) return;
    const generation = boundaryGeneration;
    const delay = Math.max(0, Math.ceil(nextBoundaryAt - nowFn()));
    boundaryTimer = setTimeoutFn(() => {
      if (destroyed || generation !== boundaryGeneration) return;
      boundaryTimer = undefined;
      refresh();
    }, delay);
  }

  function refresh(): void {
    if (destroyed) return;
    // Re-measure on every state refresh too: a usable size may appear
    // before the first ResizeObserver delivery, and measuring here is
    // paint-only (the transformed canvas never resizes its container).
    updateGeometry();
    // A throttled timer can still be queued when visibility or a snapshot
    // changes. The receipt deadline, not callback order, decides visibility.
    const now = nowFn();
    if (screenTestUntil !== undefined && now >= screenTestUntil) screenTestUntil = undefined;
    current = resolveServiceLayerState(lastSnapshot, now);
    render(current);
    const boundary = current.nextBoundaryAt;
    let next: number | undefined = boundary;
    if (screenTestUntil !== undefined && (next === undefined || screenTestUntil < next)) {
      next = screenTestUntil;
    }
    if (setupPayload?.pin !== null && setupPayload?.expiresAt != null) {
      const setupBoundary =
        now + Math.min(1000, Math.max(1, Date.parse(setupPayload.expiresAt) - Date.now()));
      if (next === undefined || setupBoundary < next) next = setupBoundary;
    }
    scheduleNext(next);
  }

  function updateGeometry(): void {
    if (destroyed) return;
    let size: AvailableSize;
    try {
      size = measureFn();
    } catch {
      return;
    }
    const geometry = computeCanvasGeometry(size, rotation);
    if (geometry === undefined) {
      // Zero/invalid area (hidden container): paint nothing laid out;
      // the black app background remains and the next usable size wins.
      canvas.style.visibility = "hidden";
      return;
    }
    canvas.style.visibility = "";
    canvas.style.width = `${geometry.logicalWidth}px`;
    canvas.style.height = `${geometry.logicalHeight}px`;
    canvas.style.transform = canvasTransform(geometry);
  }

  // Visibility return: recompute from monotonic time instead of
  // replaying phases whose timers were delayed in a hidden tab.
  let unsubscribeVisibility: (() => void) | undefined;
  const onVisibility =
    dependencies.onVisibilityChange ??
    ((callback: () => void) => {
      if (typeof doc.addEventListener !== "function") return () => undefined;
      doc.addEventListener("visibilitychange", callback);
      return () => doc.removeEventListener?.("visibilitychange", callback);
    });
  try {
    unsubscribeVisibility = onVisibility(() => {
      if (!destroyed) refresh();
    });
  } catch {
    unsubscribeVisibility = undefined;
  }

  // Resize observation on the measured element only; the transformed
  // canvas is paint-only, so this cannot create a measurement loop.
  let resizeObserver: ResizeObserver | undefined;
  let onWindowResize: (() => void) | undefined;
  const resizeTarget = dependencies.resizeTarget ?? host;
  if (dependencies.observeResize !== false && typeof globalThis.ResizeObserver === "function") {
    try {
      resizeObserver = new globalThis.ResizeObserver(() => updateGeometry());
      resizeObserver.observe(resizeTarget);
    } catch {
      resizeObserver = undefined;
    }
  }
  if (resizeObserver === undefined && typeof view.addEventListener === "function") {
    onWindowResize = () => updateGeometry();
    try {
      view.addEventListener("resize", onWindowResize);
    } catch {
      onWindowResize = undefined;
    }
  }

  updateGeometry();
  render(current);

  return {
    update(snapshot) {
      if (destroyed) return;
      if (snapshot.status === "disconnected") {
        setupGeneration = -1;
        setupPayload = null;
      }
      lastSnapshot = snapshot;
      refresh();
    },
    showScreenTest() {
      if (destroyed) return;
      screenTestUntil = nowFn() + SCREEN_TEST_VISIBLE_MS;
      refresh();
    },
    showAccessSetup(payload) {
      if (destroyed) return;
      if (payload !== null && payload.generation < setupGeneration) return;
      if (payload !== null) setupGeneration = payload.generation;
      setupPayload = payload !== null && payload.pin === null ? null : payload;
      if (setupPayload === null) setupQrUrl = null;
      refresh();
    },
    setRotation(nextRotation) {
      if (destroyed || rotation === nextRotation) return;
      rotation = nextRotation;
      updateGeometry();
    },
    refreshGeometry() {
      updateGeometry();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearBoundaryTimer();
      screenTestUntil = undefined;
      try {
        unsubscribeVisibility?.();
      } catch {
        /* Best-effort teardown. */
      }
      unsubscribeVisibility = undefined;
      try {
        resizeObserver?.disconnect();
      } catch {
        /* Best-effort teardown. */
      }
      resizeObserver = undefined;
      if (onWindowResize !== undefined && typeof view.removeEventListener === "function") {
        try {
          view.removeEventListener("resize", onWindowResize);
        } catch {
          /* Best-effort teardown. */
        }
        onWindowResize = undefined;
      }
      root.remove();
    },
  };
}
