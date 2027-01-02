/**
 * MC-003G7 Chromium integration runner (test-only tool, not shipped).
 *
 * Serves the REAL production Display/control-panel builds through the REAL
 * built backend (`apps/server/dist/app.js` -> `buildApp`), opens the real
 * `/display/` page in headless Chromium (Playwright), and checks the whole
 * path: miroli.json -> ConfigurationManager -> DisplayStateService ->
 * Socket.IO -> DisplaySyncClient -> Placement -> Runtime -> clocks/fonts/
 * service layer. Internal test actions use the already exposed
 * `BuiltApp.configurationManager` / `displayStateService` / `io` objects of
 * the test process only; no product route, globals or test page is added.
 *
 * Reports and screenshots go to MIROLI_CHROMIUM_REPORT_DIR or a fresh
 * directory under the OS temp dir (never into git / production dist).
 * Exit code is non-zero on any failed case, missing build/browser, timeout
 * or unhandled error.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import jsQR from "jsqr";
import { chromium, type Browser, type Page } from "playwright";
import type { MiroliConfiguration } from "@miroli/shared";
import type { BuiltApp } from "../../apps/server/dist/app.js";
import { pathToFileURL } from "node:url";
import { runH5Group, type H5Rig } from "./h5.js";

type BuildAppFn = (options: {
  logger?: boolean;
  dataDir?: string;
  panelAddress?: string;
  staticDirs?: { displayDir?: string; controlPanelDir?: string };
}) => Promise<BuiltApp>;
// Loaded by absolute repo-root path at runtime: the compiled runner lives
// deeper (tools/display/dist/...) than its source, so a relative import
// specifier would resolve to the wrong directory.
let buildApp: BuildAppFn;

const HERE = dirname(fileURLToPath(import.meta.url)); // tools/display (src) or dist mirror
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "examples", "clock-demo", "miroli.json"))) return dir;
    dir = join(dir, "..");
  }
  throw new Error(`cannot locate repository root from ${start}`);
}
const REPO_ROOT = findRepoRoot(HERE);
const DEMO_PATH = join(REPO_ROOT, "examples", "clock-demo", "miroli.json");
const SERVER_DIST = join(REPO_ROOT, "apps", "server", "dist", "app.js");
const DISPLAY_DIST = join(REPO_ROOT, "apps", "display", "dist");
const PANEL_DIST = join(REPO_ROOT, "apps", "control-panel", "dist");
const SERVER_INDEX = join(REPO_ROOT, "apps", "server", "dist", "index.js");
const TOL = 3; // CSS px tolerance for fractional geometry
const ROTATIONS = [0, 90, 180, 270] as const;
type Rotation = (typeof ROTATIONS)[number];

const VIEWPORTS: { width: number; height: number }[] = [
  { width: 1920, height: 1080 },
  { width: 1080, height: 1920 },
  { width: 1280, height: 720 },
  { width: 720, height: 1280 },
  { width: 1024, height: 600 },
  { width: 600, height: 1024 },
];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface ClockSnap {
  id: string;
  outer: Rect;
  parts: Record<string, Rect | null>;
  root: Rect | null;
  time: Rect | null;
  meta: Rect | null;
  appearance: string | null;
  hour: string;
  minute: string;
  second: string;
  secondsHidden: boolean;
  city: string;
  cityHidden: boolean;
  date: string;
  dateHidden: boolean;
  weekday: string;
  weekdayHidden: boolean;
  timeFont: string;
  dateFont: string;
  cityFont: string;
  hourColor: string;
}
interface PageSnap {
  clocks: ClockSnap[];
  canvas: Rect | null;
  canvasBg: string;
  serviceState: string | null;
  prePageHidden: boolean;
  captions: string[];
  disconnected: { hidden: boolean; rect: Rect | null };
  warning: { hidden: boolean; rect: Rect | null };
  screenTestHidden: boolean;
  innerWidth: number;
  innerHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  overflow: string;
  cursor: string;
  userSelect: string;
  fonts: Record<string, boolean>;
}

/* ---------------- browser-side snapshot (runs in the page) ---------------- */
function pageSnapshot(fontFamilies: string[]): PageSnap {
  const rect = (el: Element | null | undefined): Rect | null => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const text = (root: ParentNode, sel: string): string =>
    root.querySelector(sel)?.textContent ?? "";
  const hiddenOf = (root: ParentNode, sel: string): boolean => {
    const el = root.querySelector(sel) as HTMLElement | null;
    return el === null || el.hidden;
  };
  const fontOf = (root: ParentNode, sel: string): string => {
    const el = root.querySelector(sel);
    return el ? getComputedStyle(el).fontFamily : "";
  };
  const clocks: ClockSnap[] = [...document.querySelectorAll("[data-instance-id]")].map((outer) => {
    let shadow: ShadowRoot | null = null;
    for (const node of outer.querySelectorAll("*")) {
      if (node.shadowRoot) {
        shadow = node.shadowRoot;
        break;
      }
    }
    const rootEl: ParentNode = shadow ?? outer;
    const clockRoot = shadow?.querySelector(".clock-root") ?? null;
    return {
      id: outer.getAttribute("data-instance-id") ?? "",
      outer: rect(outer) as Rect,
      parts: Object.fromEntries(
        [
          "body",
          "time",
          "hour",
          "minute",
          "seconds",
          "second",
          "city",
          "date",
          "weekday",
          "meta",
        ].map((key) => [key, rect(shadow?.querySelector(".clock-" + key))]),
      ),
      root: rect(clockRoot),
      time: rect(shadow?.querySelector(".clock-time") ?? null),
      meta: rect(shadow?.querySelector(".clock-meta") ?? null),
      appearance: clockRoot?.getAttribute("data-appearance") ?? null,
      hour: text(rootEl, ".clock-hour"),
      minute: text(rootEl, ".clock-minute"),
      second: text(rootEl, ".clock-second"),
      secondsHidden: hiddenOf(rootEl, ".clock-seconds"),
      city: text(rootEl, ".clock-city"),
      cityHidden: hiddenOf(rootEl, ".clock-city"),
      date: text(rootEl, ".clock-date"),
      dateHidden: hiddenOf(rootEl, ".clock-date"),
      weekday: text(rootEl, ".clock-weekday"),
      weekdayHidden: hiddenOf(rootEl, ".clock-weekday"),
      timeFont: fontOf(rootEl, ".clock-hour"),
      dateFont: fontOf(rootEl, ".clock-date"),
      cityFont: fontOf(rootEl, ".clock-city"),
      hourColor: (() => {
        const el = rootEl.querySelector(".clock-hour");
        return el ? getComputedStyle(el).color : "";
      })(),
    };
  });
  const page = document.querySelector(".display-page");
  const stage = page?.firstElementChild ?? null;
  const canvas = stage?.firstElementChild ?? null;
  const svc = document.querySelector(".display-service");
  const pre = document.querySelector<HTMLElement>(".display-service-prepage");
  const disc = document.querySelector(".display-service-indicator-disconnected");
  const warn = document.querySelector(".display-service-indicator-warning");
  const scr = document.querySelector<HTMLElement>(".display-screen-test");
  const app = document.querySelector(".display-app");
  const fonts: Record<string, boolean> = {};
  for (const family of fontFamilies) {
    // check() also succeeds for unknown families. Require registered loaded subsets.
    const faces = Array.from(document.fonts).filter(
      (face) => face.family.replaceAll('"', "") === family && face.status === "loaded",
    );
    const covers = (code: number) =>
      faces.some((face) =>
        face.unicodeRange.split(",").some((interval) => {
          const [a, b = a] = interval.trim().slice(2).split("-");
          return code >= parseInt(a!, 16) && code <= parseInt(b!, 16);
        }),
      );
    fonts[family] = covers(0x30) && (family === "Miroli Digital 7Seg" || covers(0x41c));
  }
  return {
    clocks,
    canvas: rect(canvas),
    canvasBg: canvas ? getComputedStyle(canvas).backgroundColor : "",
    serviceState: svc?.getAttribute("data-state") ?? null,
    prePageHidden: pre?.hidden ?? true,
    captions: [...document.querySelectorAll(".display-service-caption-line")]
      .filter((el) => !(el as HTMLElement).hidden)
      .map((el) => el.textContent ?? ""),
    disconnected: {
      hidden: (disc as HTMLElement | null)?.hidden ?? true,
      rect: rect(disc),
    },
    warning: { hidden: (warn as HTMLElement | null)?.hidden ?? true, rect: rect(warn) },
    screenTestHidden: scr?.hidden ?? true,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    overflow:
      getComputedStyle(document.documentElement).overflow +
      "/" +
      getComputedStyle(document.body).overflow,
    cursor: app ? getComputedStyle(app).cursor : "",
    userSelect: app ? getComputedStyle(app).userSelect : "",
    fonts,
  };
}

/* ------------------------------ pure helpers ------------------------------ */
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface LogicalCanvas {
  logicalWidth: number;
  logicalHeight: number;
  orientation: "landscape" | "portrait";
}
/** Independent oracle: same contract, recomputed here (not via product code). */
function logicalCanvas(w: number, h: number, rotation: Rotation): LogicalCanvas {
  const swapped = rotation === 90 || rotation === 270;
  const W = swapped ? h : w;
  const H = swapped ? w : h;
  const scale = Math.min(W, H) / 1080;
  return {
    logicalWidth: W / scale,
    logicalHeight: H / scale,
    orientation: W > H ? "landscape" : "portrait",
  };
}
function toScreen(
  w: number,
  h: number,
  rotation: Rotation,
  canvas: LogicalCanvas,
  x: number,
  y: number,
): { x: number; y: number } {
  const scale = Math.min(w, h) / 1080;
  const dx = (x - canvas.logicalWidth / 2) * scale;
  const dy = (y - canvas.logicalHeight / 2) * scale;
  let rx = dx;
  let ry = dy;
  if (rotation === 90) {
    rx = -dy;
    ry = dx;
  } else if (rotation === 180) {
    rx = -dx;
    ry = -dy;
  } else if (rotation === 270) {
    rx = dy;
    ry = -dx;
  }
  return { x: w / 2 + rx, y: h / 2 + ry };
}
function expectedBox(
  w: number,
  h: number,
  rotation: Rotation,
  box: { x: number; y: number; width: number; height: number },
): Rect {
  const canvas = logicalCanvas(w, h, rotation);
  const corners = [
    toScreen(w, h, rotation, canvas, box.x, box.y),
    toScreen(w, h, rotation, canvas, box.x + box.width, box.y),
    toScreen(w, h, rotation, canvas, box.x, box.y + box.height),
    toScreen(w, h, rotation, canvas, box.x + box.width, box.y + box.height),
  ];
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}
function deviation(a: Rect, b: Rect): number {
  return Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.x + a.width - (b.x + b.width)),
    Math.abs(a.y + a.height - (b.y + b.height)),
  );
}
function partsInTime(
  zone: string,
  t0: number,
  t1: number,
): { hour: string; minute: string; second: string; weekday: string; date: string }[] {
  const fmt = (t: number) => {
    const d = new Date(t);
    const hour = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(d);
    const minute = new Intl.DateTimeFormat("en-GB", { timeZone: zone, minute: "2-digit" }).format(
      d,
    );
    const second = new Intl.DateTimeFormat("en-GB", { timeZone: zone, second: "2-digit" }).format(
      d,
    );
    const pad = (v: string): string => v.padStart(2, "0");
    return {
      hour: pad(hour === "24" ? "00" : hour),
      minute: pad(minute),
      second: pad(second),
    };
  };
  // Sample complete tuples. A boundary tick may still be pending in the renderer.
  const result = [];
  for (let t = Math.floor(t0 / 1000) * 1000 - 1000; t <= t1; t += 1000) {
    result.push({ ...fmt(t), ...ruStrings(zone, t) });
  }
  return result;
}
function ruStrings(zone: string, t: number): { weekday: string; date: string } {
  const d = new Date(t);
  return {
    weekday: new Intl.DateTimeFormat("ru-RU", { timeZone: zone, weekday: "long" })
      .format(d)
      .toLowerCase(),
    date: new Intl.DateTimeFormat("ru-RU", {
      timeZone: zone,
      day: "numeric",
      month: "long",
    })
      .format(d)
      .toLowerCase(),
  };
}

/* --------------------------------- rig ------------------------------------ */
interface Tracker {
  external: string[];
  failed: string[];
  pageErrors: string[];
  consoleErrors: string[];
  blockedSocket: boolean;
}
function attachTracker(page: Page, origin: string): Tracker {
  const t: Tracker = {
    external: [],
    failed: [],
    pageErrors: [],
    consoleErrors: [],
    blockedSocket: false,
  };
  page.on("request", (req) => {
    const url = req.url();
    if (new URL(url).origin !== origin && !url.startsWith("data:") && !url.startsWith("blob:")) {
      t.external.push(url);
    }
  });
  page.on("websocket", (ws) => {
    const url = new URL(ws.url());
    if (url.protocol !== "ws:" || url.host !== new URL(origin).host) t.external.push(url.origin);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) t.failed.push(`${res.status()} ${res.url()}`);
  });
  page.on("requestfailed", (req) => {
    if (t.blockedSocket && req.url().includes("/socket.io")) return;
    t.failed.push(`failed ${req.url()} ${req.failure()?.errorText ?? ""}`);
  });
  page.on("pageerror", (err) => t.pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    if (t.blockedSocket && (msg.text().includes("socket.io") || msg.text().includes("ERR_FAILED")))
      return;
    t.consoleErrors.push(msg.text());
  });
  return t;
}
function assertTrackerCleanExceptStoppedSocket(t: Tracker, label: string): number {
  // Intentionally stopped backend: the client's own polling retries fail
  // with ERR_CONNECTION_REFUSED. Those exact socket.io failures are the
  // expected disconnect evidence — classify and count them, keep every
  // other failed request / console error as a failure.
  const isExpected = (entry: string): boolean =>
    (entry.includes("/socket.io/") && entry.includes("ERR_CONNECTION_REFUSED")) ||
    // MC-004B panel re-reads pages/configuration on (re)connect; during the
    // forced recovery stop the backend answers 503 not-ready for both.
    (entry.startsWith("503 ") &&
      (entry.includes("/api/v1/pages/current") || entry.endsWith("/api/v1/configuration")));
  const expectedFailed = t.failed.filter(isExpected);
  const expectedConsole = t.consoleErrors.filter(
    (e) =>
      e.includes("ERR_CONNECTION_REFUSED") ||
      // Browser console echoes of the classified recovery 503 responses.
      e.includes("503 (Service Unavailable)"),
  );
  const unexpectedFailed = t.failed.filter((e) => !isExpected(e));
  const unexpectedConsole = t.consoleErrors.filter((e) => !expectedConsole.includes(e));
  assert(t.external.length === 0, `${label}: external requests ${JSON.stringify(t.external)}`);
  assert(
    unexpectedFailed.length === 0,
    `${label}: failed requests ${JSON.stringify(unexpectedFailed)}`,
  );
  assert(t.pageErrors.length === 0, `${label}: pageerrors ${JSON.stringify(t.pageErrors)}`);
  assert(
    unexpectedConsole.length === 0,
    `${label}: console errors ${JSON.stringify(unexpectedConsole)}`,
  );
  return expectedFailed.length + expectedConsole.length;
}
function assertTrackerClean(t: Tracker, label: string): void {
  assert(t.external.length === 0, `${label}: external requests ${JSON.stringify(t.external)}`);
  assert(t.failed.length === 0, `${label}: failed requests ${JSON.stringify(t.failed)}`);
  assert(t.pageErrors.length === 0, `${label}: pageerrors ${JSON.stringify(t.pageErrors)}`);
  assert(
    t.consoleErrors.length === 0,
    `${label}: console errors ${JSON.stringify(t.consoleErrors)}`,
  );
}

interface Backend {
  built: BuiltApp;
  address: string;
  origin: string;
  port: number;
  dataDir: string;
}
async function startBackend(
  dataDir: string,
  port = 0,
  options: { host?: string; panelAddress?: string } = {},
): Promise<Backend> {
  const built = await buildApp({
    logger: false,
    dataDir,
    ...(options.panelAddress !== undefined ? { panelAddress: options.panelAddress } : {}),
    staticDirs: { displayDir: DISPLAY_DIST, controlPanelDir: PANEL_DIST },
  });
  const address = await built.app.listen({ host: options.host ?? "127.0.0.1", port });
  const url = new URL(address);
  return { built, address, origin: url.origin, port: Number(url.port), dataDir };
}
async function saveConfig(
  backend: Backend,
  label: string,
  mutate: (c: MiroliConfiguration) => void,
): Promise<MiroliConfiguration> {
  const snap = backend.built.configurationManager.getSnapshot();
  assert(snap.status === "ready", `${label}: manager not ready (${snap.status})`);
  if (snap.status !== "ready") throw new Error("unreachable");
  const candidate = structuredClone(snap.configuration) as MiroliConfiguration;
  mutate(candidate);
  const res = await backend.built.configurationManager.save({
    expected: snap.version,
    candidate,
  });
  assert(
    res.status === "saved" || res.status === "unchanged",
    `${label}: save -> ${JSON.stringify(res.status)}`,
  );
  const after = backend.built.configurationManager.getSnapshot();
  assert(after.status === "ready", `${label}: not ready after save`);
  if (after.status !== "ready") throw new Error("unreachable");
  return after.configuration;
}
function widgetOf(config: MiroliConfiguration, pageIndex: number, widgetIndex: number) {
  const w = config.pages[pageIndex]?.widgets[widgetIndex];
  assert(w !== undefined, `widget ${pageIndex}/${widgetIndex} missing`);
  return w!;
}

async function freshDataDir(dirs: string[], fromDemo = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-g7-"));
  dirs.push(dir);
  if (fromDemo) await copyFile(DEMO_PATH, join(dir, "miroli.json"));
  return dir;
}
async function snapshot(page: Page, fonts: string[] = []): Promise<PageSnap> {
  return page.evaluate(pageSnapshot, fonts);
}
async function waitSnap(
  page: Page,
  label: string,
  pred: (s: PageSnap) => boolean,
  timeoutMs = 15_000,
  fonts: string[] = [],
  unavailableId?: string,
): Promise<{ snap: PageSnap; t0: number; t1: number }> {
  const deadline = Date.now() + timeoutMs;
  let last: PageSnap | undefined;
  while (Date.now() <= deadline) {
    const iterT0 = Date.now();
    last = await snapshot(page, fonts);
    const iterT1 = Date.now();
    if (
      last.clocks.every(
        (c) => c.id === unavailableId || (c.root !== null && /^\d{2}$/.test(c.hour)),
      ) &&
      pred(last)
    )
      return { snap: last, t0: iterT0, t1: iterT1 };
    await sleep(120);
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 900)}`);
}
async function stashClock(page: Page, id: string): Promise<void> {
  await page.evaluate((widgetId) => {
    const outer = document.querySelector(`[data-instance-id="${widgetId}"]`);
    let root: Element | null = null;
    if (outer) {
      for (const node of outer.querySelectorAll("*")) {
        if (node.shadowRoot) {
          root = node.shadowRoot.querySelector(".clock-root");
          break;
        }
      }
    }
    const w = window as unknown as Record<string, unknown>;
    w.__g7outer = outer;
    w.__g7root = root;
  }, id);
}
async function stashAlive(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const outer = w.__g7outer as Element | null | undefined;
    const root = w.__g7root as Element | null | undefined;
    if (!outer || !root) return false;
    let currentRoot: Element | null = null;
    for (const node of outer.querySelectorAll("*")) {
      if (node.shadowRoot) {
        currentRoot = node.shadowRoot.querySelector(".clock-root");
        break;
      }
    }
    return outer.isConnected && root.isConnected && currentRoot === root;
  });
}
interface CaseResult {
  viewport: string;
  rotation: number;
  page: string;
  pass: boolean;
  maxDeviationPx?: number;
  measured?: PageSnap;
  expected?: { canvas: Rect; widgets: Rect[] };
  detail?: string;
}
interface ScenarioResult {
  name: string;
  pass: boolean;
  durationMs: number;
  detail: string;
}

async function main(): Promise<number> {
  // Production D9 mode for this test process; never inherit a dev allow-list.
  process.env.NODE_ENV = "production";
  delete process.env.MIROLI_DEV_DISPLAY_IPS;
  delete process.env.MIROLI_DATA_DIR;

  assert(existsSync(SERVER_DIST), `missing ${SERVER_DIST} — run npm run build first`);
  assert(existsSync(join(DISPLAY_DIST, "index.html")), "missing display build — run npm run build");
  assert(
    existsSync(join(PANEL_DIST, "index.html")),
    "missing control-panel build — run npm run build",
  );
  assert(existsSync(SERVER_INDEX), "missing server build index.js");
  const serverMod = (await import(pathToFileURL(SERVER_DIST).href)) as { buildApp: BuildAppFn };
  buildApp = serverMod.buildApp;

  // MC-003I2 fixtures: prepare/enrol through the real access modules of
  // the built server, then use ordinary HTTP sessions (no bypass).
  const accessMod = (await import(
    pathToFileURL(join(REPO_ROOT, "apps", "server", "dist", "access", "index.js")).href
  )) as {
    AccessStorage: new (path: string) => {
      prepareNew(): Promise<{ status: string }>;
    };
    AccessService: new (options: { storage: unknown }) => {
      open(): Promise<unknown>;
      issueSetupPinForLocalDisplay(): Promise<unknown>;
      readActivePinForLocalDisplay(): Promise<{
        ok: boolean;
        value?: { pin: string } | undefined;
      }>;
      redeemInvite(
        pin: unknown,
        name: unknown,
      ): Promise<{ ok: boolean; value?: { sessionSecret: string }; error?: { code: string } }>;
      destroy(): void;
    };
  };
  async function prepareAccess(dir: string): Promise<void> {
    const storage = new accessMod.AccessStorage(join(dir, "access", "access.json"));
    const result = await storage.prepareNew();
    assert(
      result.status === "saved" || result.status === "already-exists",
      `access prepare -> ${result.status}`,
    );
  }
  async function enrolOwnerSecret(dir: string): Promise<string> {
    const storage = new accessMod.AccessStorage(join(dir, "access", "access.json"));
    const service = new accessMod.AccessService({ storage });
    try {
      await service.open();
      await service.issueSetupPinForLocalDisplay();
      const pinResult = await service.readActivePinForLocalDisplay();
      assert(pinResult.ok && pinResult.value !== undefined, "no setup PIN for fixture enrolment");
      const redeemed = await service.redeemInvite(pinResult.value!.pin, "Владелец (Chromium)");
      assert(redeemed.ok && redeemed.value !== undefined, "fixture enrolment redeem failed");
      return redeemed.value!.sessionSecret;
    } finally {
      service.destroy();
    }
  }
  async function redeemOwnerSecret(origin: string, builtApp: BuiltApp): Promise<string> {
    const pinResult = await builtApp.accessService.readActivePinForLocalDisplay();
    assert(pinResult.ok && pinResult.value !== undefined, "no setup PIN on live backend");
    const res = await fetch(`${origin}/api/v1/access/redeem`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Miroli-Action": "access",
        Origin: origin,
      },
      body: JSON.stringify({ pin: pinResult.value!.pin, name: "Владелец (Chromium)" }),
    });
    assert(res.status === 200, `owner redeem -> ${res.status} ${await res.text()}`);
    const match = /miroli_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
    assert(match?.[1], "owner redeem set no cookie");
    return match![1]!;
  }

  const demoBefore = createHash("sha256")
    .update(await readFile(DEMO_PATH))
    .digest("hex");
  const demo = JSON.parse(await readFile(DEMO_PATH, "utf8")) as MiroliConfiguration;
  const pageIds = demo.pages.map((p) => p.id);
  const pageNames = demo.pages.map((p) => p.name);
  const expectedWidgets = demo.pages.map((p) =>
    p.widgets.map((w) => ({
      id: w.id,
      zone:
        w.settings.useDeviceTimeZone === false && typeof w.settings.timeZone === "string"
          ? w.settings.timeZone
          : demo.device.timeZone,
      cityName: typeof w.settings.cityName === "string" ? w.settings.cityName : "",
      showCity: w.settings.showCity === true,
      showSeconds: w.settings.showSeconds === true,
      appearance: String(w.settings.appearance ?? ""),
      timeFont: String(w.settings.timeFont ?? ""),
      dateFont: String(w.settings.dateFont ?? w.settings.timeFont ?? ""),
    })),
  );
  const FONT_FAMILY: Record<string, string> = {
    inter: "Miroli Inter",
    roboto: "Miroli Roboto",
    montserrat: "Miroli Montserrat",
    digital: "Miroli Digital 7Seg",
  };

  const reportDir =
    process.env.MIROLI_CHROMIUM_REPORT_DIR ??
    join(tmpdir(), `miroli-g7-report-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const shotsDir = join(reportDir, "screenshots");
  await mkdir(shotsDir, { recursive: true });

  const cases: CaseResult[] = [];
  const scenarios: ScenarioResult[] = [];
  const h5Scenarios: ScenarioResult[] = [];
  const i2Scenarios: ScenarioResult[] = [];
  const i3Scenarios: ScenarioResult[] = [];
  const i3rScenarios: ScenarioResult[] = [];
  const b004Scenarios: ScenarioResult[] = [];
  const tempDirs: string[] = [];
  const backends = new Set<Backend>();
  let browser: Browser | undefined;
  let exitCode = 0;

  const trackBackend = async (
    dir: string,
    port = 0,
    options: { host?: string; panelAddress?: string } = {},
  ): Promise<Backend> => {
    const b = await startBackend(dir, port, options);
    backends.add(b);
    return b;
  };
  const stopBackend = async (b: Backend): Promise<void> => {
    backends.delete(b);
    await b.built.close();
  };
  async function scenario(name: string, fn: () => Promise<string>): Promise<void> {
    const started = Date.now();
    try {
      const detail = await fn();
      scenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      scenarios.push({
        name,
        pass: false,
        durationMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
      });
      console.log(`FAIL ${name}: ${scenarios[scenarios.length - 1]!.detail}`);
    }
  }
  async function i2Scenario(name: string, fn: () => Promise<string>): Promise<void> {
    const started = Date.now();
    try {
      const detail = await fn();
      i2Scenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      i2Scenarios.push({
        name,
        pass: false,
        durationMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
      });
      console.log(`FAIL ${name}: ${i2Scenarios[i2Scenarios.length - 1]!.detail}`);
    }
  }
  async function i3Scenario(
    name: string,
    fn: (step: (label: string) => void) => Promise<string>,
  ): Promise<void> {
    const started = Date.now();
    let currentStep = "start";
    const timeout = new Error(name + ": scenario deadline exceeded");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), 240_000);
      });
      const detail = await Promise.race([fn((label) => (currentStep = label)), deadline]);
      i3Scenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      const detail =
        err === timeout ? `${base} at step ${currentStep}` : `${base} (step ${currentStep})`;
      i3Scenarios.push({ name, pass: false, durationMs: Date.now() - started, detail });
      console.log(`FAIL ${name}: ${detail}`);
      if (err === timeout) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  async function i3rScenario(
    name: string,
    fn: (step: (label: string) => void) => Promise<string>,
  ): Promise<void> {
    const started = Date.now();
    let currentStep = "start";
    const timeout = new Error(name + ": scenario deadline exceeded");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), 240_000);
      });
      const detail = await Promise.race([fn((label) => (currentStep = label)), deadline]);
      i3rScenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      const detail =
        err === timeout ? `${base} at step ${currentStep}` : `${base} (step ${currentStep})`;
      i3rScenarios.push({ name, pass: false, durationMs: Date.now() - started, detail });
      console.log(`FAIL ${name}: ${detail}`);
      if (err === timeout) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  async function bScenario(
    name: string,
    fn: (step: (label: string) => void) => Promise<string>,
  ): Promise<void> {
    const started = Date.now();
    let currentStep = "start";
    const timeout = new Error(name + ": scenario deadline exceeded");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), 240_000);
      });
      const detail = await Promise.race([fn((label) => (currentStep = label)), deadline]);
      b004Scenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      const detail =
        err === timeout ? `${base} at step ${currentStep}` : `${base} (step ${currentStep})`;
      b004Scenarios.push({ name, pass: false, durationMs: Date.now() - started, detail });
      console.log(`FAIL ${name}: ${detail}`);
      if (err === timeout) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  async function h5Scenario(name: string, fn: () => Promise<string>): Promise<void> {
    const started = Date.now();
    const timeout = new Error(name + ": scenario deadline exceeded");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), 90_000);
      });
      const detail = await Promise.race([fn(), deadline]);
      h5Scenarios.push({ name, pass: true, durationMs: Date.now() - started, detail });
      console.log(`PASS ${name} (${Date.now() - started}ms) ${detail}`);
    } catch (err) {
      h5Scenarios.push({
        name,
        pass: false,
        durationMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
      });
      console.log(`FAIL ${name}: ${h5Scenarios[h5Scenarios.length - 1]!.detail}`);
      // Stop the group on a stuck operation. Outer finally owns all backends and the browser.
      if (err === timeout) throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const executablePath = process.env.MIROLI_CHROMIUM_PATH || undefined;
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    console.log(`Chromium: ${browser.version()} (playwright) reportDir=${reportDir}`);

    /* ------------------------- 5.1 matrix: 72 cases ------------------------ */
    {
      const dir = await freshDataDir(tempDirs);
      const backend = await trackBackend(dir);
      const ctx = await browser.newContext({ viewport: VIEWPORTS[0]! });
      const page = await ctx.newPage();
      const tracker = attachTracker(page, backend.origin);
      await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
      let currentPage = pageIds[0]!;
      let currentRotation: Rotation = 0;

      for (const rotation of ROTATIONS) {
        if (rotation !== currentRotation) {
          await saveConfig(backend, `rotation ${rotation}`, (c) => {
            c.display.rotation = rotation;
          });
          currentRotation = rotation;
        }
        for (const vp of VIEWPORTS) {
          await page.setViewportSize(vp);
          for (let pi = 0; pi < 3; pi++) {
            const pageId = pageIds[pi]!;
            if (pageId !== currentPage) {
              const res = backend.built.displayStateService.selectPage(pageId);
              assert(res === "changed", `selectPage ${pageNames[pi]} -> ${res}`);
              currentPage = pageId;
            }
            const expected = expectedWidgets[pi]!;
            const fontsNeeded = [
              ...new Set([
                ...expected.map((w) => FONT_FAMILY[w.timeFont] ?? ""),
                ...expected.map((w) => FONT_FAMILY[w.dateFont] ?? ""),
              ]),
            ].filter(Boolean);
            const label = `${vp.width}x${vp.height} rot${rotation} ${pageNames[pi]}`;
            let measured: PageSnap | undefined;
            const canvas = logicalCanvas(vp.width, vp.height, rotation);
            const targets = demo.pages[pi]!.widgets.map((w) =>
              expectedBox(vp.width, vp.height, rotation, w.layouts[canvas.orientation]!),
            );
            const goal = {
              canvas: { x: 0, y: 0, width: vp.width, height: vp.height },
              widgets: targets,
            };
            try {
              await waitSnap(
                page,
                label,
                (s) =>
                  s.clocks.length === expected.length &&
                  s.clocks.every((c) => c.root !== null && /\d/.test(c.hour)) &&
                  Object.values(s.fonts).every(Boolean),
                15_000,
                fontsNeeded,
              );
              await page.evaluate(async () => {
                await document.fonts.ready;
                await new Promise<void>((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                );
              });
              const t0 = Date.now();
              const snap = await snapshot(page, fontsNeeded);
              const t1 = Date.now();
              measured = snap;
              assert(
                snap.clocks.length === expected.length && Object.values(snap.fonts).every(Boolean),
                label + ": unstable render",
              );

              const expectedCanvas = expectedBox(vp.width, vp.height, rotation, {
                x: 0,
                y: 0,
                width: canvas.logicalWidth,
                height: canvas.logicalHeight,
              });
              assert(snap.canvas !== null, `${label}: no canvas`);
              let maxDev = deviation(snap.canvas!, expectedCanvas);
              assert(maxDev <= TOL, `${label}: canvas dev ${maxDev.toFixed(2)}px`);

              const byId = new Map(snap.clocks.map((c) => [c.id, c]));
              for (let wi = 0; wi < expected.length; wi++) {
                const exp = expected[wi]!;
                const clock = byId.get(exp.id);
                assert(clock !== undefined, `${label}: missing clock ${exp.id}`);
                const layout = demo.pages[pi]!.widgets[wi]!.layouts[canvas.orientation]!;
                const expBox = expectedBox(vp.width, vp.height, rotation, layout);
                const dev = deviation(clock!.outer, expBox);
                maxDev = Math.max(maxDev, dev);
                assert(
                  dev <= TOL,
                  `${label}: clock ${wi} bounds dev ${dev.toFixed(2)}px exp=${JSON.stringify(expBox)} act=${JSON.stringify(clock!.outer)}`,
                );
                // Visible parts stay inside the outer box, clocks never overlap.
                assert(
                  clock.root && deviation(clock.root, expBox) <= TOL,
                  label + ": inner bounds",
                );
                for (const [key, part] of Object.entries(clock.parts)) {
                  if (
                    (key === "city" && !exp.showCity) ||
                    (key.startsWith("second") && !exp.showSeconds)
                  ) {
                    assert(
                      !part || (part.width === 0 && part.height === 0),
                      label + ": hidden " + key + " occupies space",
                    );
                    continue;
                  }
                  assert(
                    part && part.width > 0 && part.height > 0,
                    label + ": missing visible " + key,
                  );
                  assert(
                    part.x >= clock!.outer.x - TOL &&
                      part.y >= clock!.outer.y - TOL &&
                      part.x + part.width <= clock!.outer.x + clock!.outer.width + TOL &&
                      part.y + part.height <= clock!.outer.y + clock!.outer.height + TOL,
                    `${label}: clock part escapes outer box`,
                  );
                }
                const fits = partsInTime(exp.zone, t0, t1);
                assert(
                  fits.some(
                    (f) =>
                      f.hour === clock.hour &&
                      f.minute === clock.minute &&
                      (!exp.showSeconds || f.second === clock.second) &&
                      f.weekday === clock.weekday.toLowerCase() &&
                      f.date === clock.date.toLowerCase(),
                  ),
                  label + ": inconsistent time/date for " + exp.zone + " " + JSON.stringify(clock),
                );
                assert(clock.secondsHidden === !exp.showSeconds, label + ": seconds visibility");
                if (exp.showCity) {
                  assert(
                    !clock!.cityHidden && clock!.city === exp.cityName,
                    `${label}: city label`,
                  );
                } else {
                  assert(
                    clock!.cityHidden || clock!.city === "",
                    `${label}: unexpected city label`,
                  );
                }
                assert(!clock!.dateHidden && clock!.date !== "", `${label}: date missing`);
                assert(!clock!.weekdayHidden && clock!.weekday !== "", `${label}: weekday missing`);
                {
                  assert(
                    clock!.appearance === exp.appearance,
                    `${label}: appearance ${clock!.appearance}`,
                  );
                  assert(
                    clock!.timeFont.includes(FONT_FAMILY[exp.timeFont] ?? ""),
                    `${label}: time font ${clock!.timeFont}`,
                  );
                  assert(
                    clock!.dateFont.includes(FONT_FAMILY[exp.dateFont] ?? ""),
                    `${label}: date font ${clock!.dateFont}`,
                  );
                }
              }
              for (let a = 0; a < snap.clocks.length; a++) {
                for (let b = a + 1; b < snap.clocks.length; b++) {
                  const A = snap.clocks[a]!.outer;
                  const B = snap.clocks[b]!.outer;
                  const ox = Math.min(A.x + A.width, B.x + B.width) - Math.max(A.x, B.x);
                  const oy = Math.min(A.y + A.height, B.y + B.height) - Math.max(A.y, B.y);
                  assert(!(ox > 1 && oy > 1), `${label}: clocks ${a}/${b} overlap`);
                }
              }
              assert(snap.prePageHidden, `${label}: pre-page visible in ready state`);
              assert(snap.disconnected.hidden, `${label}: disconnected icon`);
              assert(snap.warning.hidden && snap.screenTestHidden, `${label}: service artefacts`);
              assert(
                snap.scrollWidth <= snap.innerWidth + 1 &&
                  snap.scrollHeight <= snap.innerHeight + 1,
                `${label}: scrollbars`,
              );
              assert(snap.cursor === "none", `${label}: cursor ${snap.cursor}`);
              assert(snap.userSelect === "none", `${label}: user-select ${snap.userSelect}`);
              assert(snap.canvasBg === "rgb(0, 0, 0)", `${label}: background ${snap.canvasBg}`);
              cases.push({
                viewport: `${vp.width}x${vp.height}`,
                rotation,
                page: pageNames[pi]!,
                pass: true,
                measured: snap,
                expected: goal,
                maxDeviationPx: Number(maxDev.toFixed(3)),
              });
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              cases.push({
                viewport: `${vp.width}x${vp.height}`,
                rotation,
                page: pageNames[pi]!,
                pass: false,
                expected: goal,
                measured: measured ?? (await snapshot(page, fontsNeeded)),
                detail,
              });
              await page
                .screenshot({
                  path: join(shotsDir, `FAIL-${vp.width}x${vp.height}-r${rotation}-p${pi}.png`),
                })
                .catch(() => undefined);
              console.log(`FAIL case ${label}: ${detail}`);
            }
            await page.screenshot({
              path: join(shotsDir, `${vp.width}x${vp.height}-r${rotation}-p${pi}.png`),
            });
          }
        }
      }
      // One context-menu probe on the real page (matrix case above used DOM checks).
      const prevented = await page.evaluate(() => {
        const el = document.querySelector(".display-app");
        const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        el?.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      assert(prevented, "context menu not prevented");
      assertTrackerClean(tracker, "matrix");
      await ctx.close();
      await stopBackend(backend);
    }

    /* --------------------------- 5.2 scenarios ----------------------------- */
    await scenario("5.2 cold start + second display + visible update", async () => {
      const dir = await freshDataDir(tempDirs);
      const backend = await trackBackend(dir);
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
      const p1 = await ctx.newPage();
      const t1 = attachTracker(p1, backend.origin);
      await p1.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
      const mainId = expectedWidgets[0]![0]!.id;
      await waitSnap(p1, "first clocks", (s) => s.clocks.some((c) => c.id === mainId));
      await stashClock(p1, mainId);

      // Switch to a non-start page, then open the second display: it must get
      // the current page, and the first must not blink/recreate its clocks.
      backend.built.displayStateService.selectPage(pageIds[1]!);
      const worldId = expectedWidgets[1]![0]!.id;
      await waitSnap(p1, "world page", (s) => s.clocks.length === 3);
      await stashClock(p1, worldId);
      const p2 = await ctx.newPage();
      const t2 = attachTracker(p2, backend.origin);
      await p2.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
      await waitSnap(p2, "second display current page", (s) => s.clocks.length === 3);
      assert(await stashAlive(p1), "first display clock recreated when second connected");

      // Headless bringToFront does not prove a hidden transition. G4/G6 cover visibility.
      await p2.bringToFront();
      backend.built.displayStateService.selectPage(pageIds[2]!);
      await waitSnap(p2, "second display update", (s) => s.clocks.length === 4);
      assertTrackerClean(t1, "5.2 second-display p1");
      assertTrackerClean(t2, "5.2 second-display p2");
      await ctx.close();
      await stopBackend(backend);
      return `second display got current page, first DOM preserved, second display updated (visibility covered separately by deterministic tests)`;
    });

    await scenario(
      "5.2 selectPage repeat / inactive change / settings+layout+visibility mutations",
      async () => {
        const dir = await freshDataDir(tempDirs);
        const backend = await trackBackend(dir);
        const ctx = await browser!.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await ctx.newPage();
        const tracker = attachTracker(page, backend.origin);
        await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        const mainId = expectedWidgets[0]![0]!.id;
        await waitSnap(page, "main", (s) => s.clocks.length === 1);
        await stashClock(page, mainId);
        const fileBefore = await readFile(join(dir, "miroli.json"));

        // Repeat selectPage: unchanged, sequence/revision/bytes/DOM all stable.
        const svcBefore = backend.built.displayStateService.getSnapshot();
        assert(
          backend.built.displayStateService.selectPage(pageIds[0]!) === "unchanged",
          "repeat not unchanged",
        );
        const svcAfter = backend.built.displayStateService.getSnapshot();
        assert(svcAfter.sequence === svcBefore.sequence, "repeat bumped sequence");
        assert(
          (await readFile(join(dir, "miroli.json"))).equals(fileBefore),
          "repeat rewrote file",
        );
        assert(await stashAlive(page), "repeat recreated clock");

        // Inactive page change: save raises revision, page/DOM unchanged.
        await saveConfig(backend, "inactive world seconds off", (c) => {
          widgetOf(c, 1, 0).settings.showSeconds = false;
          widgetOf(c, 1, 1).settings.showSeconds = false;
          widgetOf(c, 1, 2).settings.showSeconds = false;
        });
        const rev = backend.built.displayStateService.getSnapshot();
        assert(
          rev.status === "ready" && rev.revision === 2,
          `inactive save revision ${rev.status === "ready" ? rev.revision : "?"}`,
        );
        assert(rev.status === "ready" && rev.page.id === pageIds[0], "inactive save switched page");
        assert(await stashAlive(page), "inactive save recreated main clock");

        assert(
          backend.built.displayStateService.selectPage(pageIds[1]!) === "changed",
          "switch to world",
        );
        await waitSnap(
          page,
          "world mutated",
          (s) => s.clocks.length === 3 && s.clocks.every((c) => c.secondsHidden),
        );
        const world0 = expectedWidgets[1]![0]!.id;
        await stashClock(page, world0);

        // Settings change on one of several clocks: colour + seconds on for one.
        await saveConfig(backend, "one clock settings", (c) => {
          const w = widgetOf(c, 1, 0);
          w.settings.showSeconds = true;
          w.settings.timeColor = "#FF0000";
          w.settings.timeZone = "Asia/Tokyo";
          w.settings.cityName = "Токио";
        });
        await waitSnap(page, "one clock updated", (s) => {
          const c0 = s.clocks.find((c) => c.id === world0);
          return (
            c0 !== undefined &&
            !c0.secondsHidden &&
            c0.city === "Токио" &&
            c0.hourColor === "rgb(255, 0, 0)" &&
            c0.hour === s.clocks[2]?.hour &&
            c0.minute === s.clocks[2]?.minute
          );
        });
        assert(await stashAlive(page), "settings update recreated the instance");

        // Language (device-language inherited -> explicit en-GB on one clock).
        await saveConfig(backend, "one clock language", (c) => {
          const w = widgetOf(c, 1, 0);
          w.settings.useDeviceLanguage = false;
          w.settings.language = "en-GB";
        });
        await waitSnap(page, "language applied", (s) => {
          const c0 = s.clocks.find((c) => c.id === world0);
          return c0 !== undefined && /[A-Za-z]/.test(c0.weekday);
        });

        // Layout + style: move/resize, opacity, border+padding shrink the inner root.
        const beforeStyle = await snapshot(page);
        const beforeRoot = beforeStyle.clocks.find((c) => c.id === world0)!.root!;
        await saveConfig(backend, "layout+style", (c) => {
          const w = widgetOf(c, 1, 0);
          w.layouts.landscape = {
            x: 60,
            y: 300,
            width: 560,
            height: 300,
            zIndex: 0,
            locked: false,
            source: "user",
          };
          w.layouts.portrait = {
            x: 60,
            y: 300,
            width: 560,
            height: 300,
            zIndex: 0,
            locked: false,
            source: "user",
          };
          w.style = {
            ...w.style,
            opacity: 0.5,
            borderWidth: 4,
            padding: 10,
            borderColor: "#FFFFFF",
          };
          w.style.backgroundColor = "transparent";
        });
        const afterStyle = await waitSnap(page, "layout changed", (s) => {
          const c0 = s.clocks.find((c) => c.id === world0);
          return (
            c0 !== undefined && c0.root !== null && Math.abs(c0.root.width - beforeRoot.width) > 20
          );
        });
        const c0After = afterStyle.snap.clocks.find((c) => c.id === world0)!;
        const expOuter = expectedBox(1920, 1080, 0, { x: 60, y: 300, width: 560, height: 300 });
        assert(deviation(c0After.outer, expOuter) <= TOL, "layout bounds after move");
        assert(
          c0After.root &&
            deviation(c0After.root, { x: 74, y: 314, width: 532, height: 272 }) <= TOL,
          "border/padding inner bounds",
        );
        assert(await stashAlive(page), "style/layout change recreated instance");
        const opacity = await page.evaluate((id) => {
          const el = document.querySelector(`[data-instance-id="${id}"]`) as HTMLElement | null;
          return el ? getComputedStyle(el).opacity : "";
        }, world0);
        assert(opacity === "0.5", `opacity ${opacity}`);

        // Visibility/composition: hide, re-show (fresh), add, remove; neighbour stays.
        const neighbourId = expectedWidgets[1]![1]!.id;
        await stashClock(page, neighbourId);
        await page.evaluate((id) => {
          const outer = document.querySelector(`[data-instance-id="${id}"]`);
          let root: Element | null = null;
          if (outer) {
            for (const node of outer.querySelectorAll("*")) {
              if (node.shadowRoot) {
                root = node.shadowRoot.querySelector(".clock-root");
                break;
              }
            }
          }
          const w = window as unknown as Record<string, unknown>;
          w.__g7oldRoot = root;
        }, world0);
        await saveConfig(backend, "hide one", (c) => {
          widgetOf(c, 1, 0).visible = false;
        });
        await waitSnap(
          page,
          "hidden gone",
          (s) => s.clocks.length === 2 && !s.clocks.some((c) => c.id === world0),
        );
        assert(await stashAlive(page), "hide recreated neighbour");
        await saveConfig(backend, "show one", (c) => {
          widgetOf(c, 1, 0).visible = true;
        });
        await waitSnap(page, "shown back", (s) => s.clocks.length === 3);
        const reshownFresh = await page.evaluate((id) => {
          const w = window as unknown as Record<string, unknown>;
          const old = w.__g7oldRoot as Element | null | undefined;
          const outer = document.querySelector(`[data-instance-id="${id}"]`);
          let current: Element | null = null;
          if (outer) {
            for (const node of outer.querySelectorAll("*")) {
              if (node.shadowRoot) {
                current = node.shadowRoot.querySelector(".clock-root");
                break;
              }
            }
          }
          return (
            old !== null &&
            old !== undefined &&
            !old.isConnected &&
            current !== null &&
            current !== old
          );
        }, world0);
        assert(reshownFresh, "re-shown clock should be a fresh DOM node");

        const newId = "20000000-0000-4000-8000-0000000000aa";
        await saveConfig(backend, "add one", (c) => {
          const src = structuredClone(widgetOf(c, 1, 1)) as typeof widgetOf extends never
            ? never
            : ReturnType<typeof widgetOf>;
          src.id = newId;
          src.name = "Добавленные часы";
          src.layouts.landscape = {
            x: 1300,
            y: 700,
            width: 500,
            height: 250,
            zIndex: 0,
            locked: false,
            source: "user",
          };
          c.pages[1]!.widgets.push(src);
        });
        await waitSnap(page, "added", (s) => s.clocks.some((c) => c.id === newId));
        await saveConfig(backend, "remove added", (c) => {
          c.pages[1]!.widgets = c.pages[1]!.widgets.filter((w) => w.id !== newId);
        });
        await waitSnap(page, "removed gone", (s) => !s.clocks.some((c) => c.id === newId));
        assertTrackerClean(tracker, "5.2 mutations");
        await ctx.close();
        await stopBackend(backend);
        return "repeat/inactive/settings/language/layout/style/visibility/add/remove all applied, neighbours preserved";
      },
    );

    await scenario(
      "5.2 unknown type / future version / invalid settings isolated, then fixed",
      async () => {
        const dir = await freshDataDir(tempDirs);
        const backend = await trackBackend(dir);
        const ctx = await browser!.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await ctx.newPage();
        const tracker = attachTracker(page, backend.origin);
        await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        backend.built.displayStateService.selectPage(pageIds[1]!);
        await waitSnap(page, "world", (s) => s.clocks.length === 3);
        const goodId = expectedWidgets[1]![1]!.id;
        const badId = expectedWidgets[1]![0]!.id;
        await stashClock(page, goodId);

        const breakAndCheck = async (label: string, mutate: (c: MiroliConfiguration) => void) => {
          await saveConfig(backend, label, mutate);
          await waitSnap(
            page,
            `${label} isolated`,
            (s) => {
              const bad = s.clocks.find((c) => c.id === badId);
              const good = s.clocks.find((c) => c.id === goodId);
              return (
                good !== undefined && good.root !== null && (bad === undefined || bad.root === null)
              );
            },
            10_000,
            [],
            badId,
          );
          assert(await stashAlive(page), `${label}: neighbour recreated`);
          const snap = await snapshot(page);
          assert(
            snap.warning.hidden && snap.disconnected.hidden,
            `${label}: general indicator raised`,
          );
          const prev = snap.clocks.find((c) => c.id === goodId)!.second;
          await waitSnap(
            page,
            label + " neighbour ticking",
            (s) =>
              s.clocks.some((c) => c.id === goodId && c.second !== prev) &&
              !s.clocks.some((c) => c.id === badId && c.root),
            5000,
            [],
            badId,
          );
          await saveConfig(backend, "repair " + label, (c) => {
            c.pages[1]!.widgets[0] = structuredClone(widgetOf(demo, 1, 0));
          });
          await waitSnap(page, label + " repaired", (s) =>
            s.clocks.some((c) => c.id === badId && !!c.root),
          );
          assert(await stashAlive(page), label + ": repair recreated neighbour");
        };
        await breakAndCheck("unknown type", (c) => {
          widgetOf(c, 1, 0).type = "miroli.unknown";
        });
        await breakAndCheck("future version", (c) => {
          const w = widgetOf(c, 1, 0);
          w.type = "miroli.clock";
          w.settingsVersion = 99;
        });
        await breakAndCheck("invalid settings value", (c) => {
          const w = widgetOf(c, 1, 0);
          w.settingsVersion = 1;
          w.settings = { ...w.settings, showSeconds: "yes" };
        });
        assertTrackerClean(tracker, "5.2 isolation");
        await ctx.close();
        await stopBackend(backend);
        return "unknown/future/invalid isolated to one instance; repair restored only it";
      },
    );

    await scenario("5.2 empty page shows only its background", async () => {
      const dir = await freshDataDir(tempDirs);
      const backend = await trackBackend(dir);
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
      const page = await ctx.newPage();
      const tracker = attachTracker(page, backend.origin);
      await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
      await waitSnap(page, "main", (s) => s.clocks.length === 1);
      const emptyId = "10000000-0000-4000-8000-0000000000ee";
      await saveConfig(backend, "add empty page", (c) => {
        c.pages.push({
          id: emptyId,
          name: "Пустая",
          background: { color: "#112233" },
          autoRotation: { enabled: true, intervalSeconds: null },
          widgets: [],
        });
      });
      assert(backend.built.displayStateService.selectPage(emptyId) === "changed", "select empty");
      await waitSnap(
        page,
        "empty shown",
        (s) => s.clocks.length === 0 && s.canvasBg === "rgb(17, 34, 51)",
      );
      const snap = await snapshot(page);
      assert(snap.prePageHidden && snap.screenTestHidden, "empty page shows service artefacts");
      assert(
        backend.built.displayStateService.selectPage(pageIds[0]!) === "changed",
        "back to main",
      );
      await waitSnap(page, "main back", (s) => s.clocks.length === 1);
      assertTrackerClean(tracker, "5.2 empty");
      await ctx.close();
      await stopBackend(backend);
      return "empty page = background only, return works";
    });

    /* --------------------------- 5.3 scenarios ----------------------------- */
    await scenario(
      "5.3 pre-first-snapshot captions with blocked socket.io, then unblocked without reload",
      async () => {
        const dir = await freshDataDir(tempDirs);
        const backend = await trackBackend(dir);
        const ctx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await ctx.newPage();
        const tracker = attachTracker(page, backend.origin);
        tracker.blockedSocket = true;
        await page.route("**/socket.io/**", (route) => route.abort());
        const navStart = Date.now();
        await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          w.__g7marker = { id: 424242 };
        });
        const untilCaption = async (want: string, minElapsed: number, maxElapsed: number) => {
          const deadline = navStart + maxElapsed;
          while (Date.now() <= deadline) {
            const s = await snapshot(page);
            const joined = s.captions.join("|");
            if (joined === want) {
              const elapsed = Date.now() - navStart;
              assert(elapsed >= minElapsed, `caption "${want}" too early at ${elapsed}ms`);
              return elapsed;
            }
            await sleep(250);
          }
          throw new Error(`caption "${want}" not seen by ${maxElapsed}ms`);
        };
        // Logo only before 10 s (sample a few times), then the two captions.
        for (let i = 0; i < 5; i++) {
          const s = await snapshot(page);
          assert(!s.prePageHidden && s.captions.join("|") === "", "pre-10s should be logo only");
          await sleep(600);
        }
        await page.screenshot({ path: join(shotsDir, "prepage-logo.png") });
        const el10 = await untilCaption("Подключение…", 9_000, 18_000);
        await page.screenshot({ path: join(shotsDir, "prepage-connecting.png") });
        const el30 = await untilCaption("Ожидание подключения к зеркалу", 29_000, 40_000);
        await page.screenshot({ path: join(shotsDir, "prepage-waiting.png") });
        tracker.blockedSocket = false;
        await page.unrouteAll();
        await waitSnap(page, "page after unblock", (s) => s.clocks.length === 1, 20_000);
        const markerOk = await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          return (w.__g7marker as { id?: number } | undefined)?.id === 424242;
        });
        assert(markerOk, "page was reloaded when socket unblocked");
        assertTrackerClean(tracker, "5.3 prepage (after unblock)");
        await ctx.close();
        await stopBackend(backend);
        return `logo<10s, connecting at ${el10}ms, waiting at ${el30}ms, appeared without reload`;
      },
    );

    await scenario(
      "5.3 forced disconnect, backend stop (30s grey icon), restarts, recovery+retry, real panel screen test",
      async () => {
        const dir = await freshDataDir(tempDirs);
        await prepareAccess(dir);
        let backend = await trackBackend(dir);
        const ownerSecret = await redeemOwnerSecret(backend.origin, backend.built);
        const ctx = await browser!.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await ctx.newPage();
        const tracker = attachTracker(page, backend.origin);
        await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        await waitSnap(page, "main", (s) => s.clocks.length === 1);
        const mainId = expectedWidgets[0]![0]!.id;

        // Seconds visible + rotation 90 for the stopped-backend phase.
        await saveConfig(backend, "seconds+rotation90", (c) => {
          widgetOf(c, 0, 0).settings.showSeconds = true;
          c.display.rotation = 90;
        });
        await waitSnap(
          page,
          "seconds on",
          (s) => s.clocks.length === 1 && !s.clocks[0]!.secondsHidden,
        );
        await stashClock(page, mainId);
        await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          w.__g7marker = { id: 777 };
        });

        // Forced disconnect of only this display socket via real io object.
        const socketIdsBefore = [...backend.built.io.sockets.sockets.keys()];
        for (const sock of backend.built.io.sockets.sockets.values()) {
          if (sock.data.clientKind === "display") sock.disconnect(true);
        }
        const reconnectDeadline = Date.now() + 10000;
        while (!backend.built.io.sockets.sockets.size && Date.now() < reconnectDeadline)
          await sleep(50);
        assert(await stashAlive(page), "forced disconnect recreated clocks");
        const reconnected = await waitSnap(
          page,
          "auto-reconnect keeps page",
          (s) => s.clocks.length === 1 && s.disconnected.hidden,
          10_000,
        );
        void reconnected;
        const socketIdsAfter = [...backend.built.io.sockets.sockets.keys()];
        assert(
          socketIdsAfter.some((id) => !socketIdsBefore.includes(id)),
          "no new socket after forced disconnect",
        );

        // Backend stopped: seconds keep ticking, resize applies, grey icon at 30s.
        const port = backend.port;
        const streamBefore = backend.built.displayStateService.getSnapshot().streamId;
        const stopAt = Date.now(); // sync loss is detected shortly after this
        await stopBackend(backend);
        const sec1 = (await snapshot(page)).clocks[0]!.second;
        await sleep(2200);
        const sec2 = (await snapshot(page)).clocks[0]!.second;
        assert(sec1 !== sec2, `seconds froze after backend stop (${sec1} -> ${sec2})`);
        assert(await stashAlive(page), "backend stop recreated clocks");
        await page.setViewportSize({ width: 1080, height: 1920 });
        await sleep(400);
        const resized = await waitSnap(
          page,
          "resize while backend stopped",
          (s) => s.clocks.length === 1 && s.clocks[0]!.outer.width > 10,
          5_000,
        );
        const canvas90 = logicalCanvas(1080, 1920, 90);
        const expMain = expectedBox(
          1080,
          1920,
          90,
          demo.pages[0]!.widgets[0]!.layouts[canvas90.orientation]!,
        );
        assert(
          deviation(resized.snap.clocks[0]!.outer, expMain) <= TOL,
          `resized bounds dev ${deviation(resized.snap.clocks[0]!.outer, expMain)}`,
        );
        let greyAt = 0;
        while (Date.now() - stopAt < 45_000) {
          const s = await snapshot(page);
          if (!s.disconnected.hidden) {
            greyAt = Date.now() - stopAt;
            const expIcon = expectedBox(1080, 1920, 90, {
              x: canvas90.logicalWidth - 48,
              y: canvas90.logicalHeight - 48,
              width: 24,
              height: 24,
            });
            assert(s.disconnected.rect !== null, "grey icon has no rect");
            assert(
              deviation(s.disconnected.rect!, expIcon) <= TOL,
              `grey icon bounds dev ${deviation(s.disconnected.rect!, expIcon)} exp=${JSON.stringify(expIcon)} act=${JSON.stringify(s.disconnected.rect)}`,
            );
            assert(s.warning.hidden, "warning must not show on plain disconnect");
            break;
          }
          await sleep(500);
        }
        // 30s threshold runs from sync loss (detected a little after stopAt);
        // poll granularity and close latency justify the small lower margin.
        assert(greyAt >= 28_000 && greyAt <= 45_000, `grey icon at ${greyAt}ms after stop`);
        await page.screenshot({ path: join(shotsDir, "disconnected-icon-rot90.png") });

        // Restart same port, same document: new stream, icon cleared, DOM kept.
        backend = await trackBackend(dir, port);
        await waitSnap(
          page,
          "restart same doc",
          (s) => s.clocks.length === 1 && s.disconnected.hidden,
          20_000,
        );
        const streamAfter = backend.built.displayStateService.getSnapshot();
        assert(
          streamAfter.streamId !== streamBefore && streamAfter.sequence === 1,
          "stream not renewed",
        );
        assert(await stashAlive(page), "restart recreated clocks (same document)");
        const markerOk = await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          return (w.__g7marker as { id?: number } | undefined)?.id === 777;
        });
        assert(markerOk, "restart reloaded the page");

        // Restart with changed document (fixture edited while stopped, same/lower revision).
        await stopBackend(backend);
        const docOnDisk = JSON.parse(
          await readFile(join(dir, "miroli.json"), "utf8"),
        ) as MiroliConfiguration;
        docOnDisk.pages[0]!.widgets[0]!.settings.timeColor = "#00FF00";
        await writeFile(join(dir, "miroli.json"), JSON.stringify(docOnDisk), "utf8");
        backend = await trackBackend(dir, port);
        const greenSnap = await waitSnap(
          page,
          "restart changed doc colour applied",
          (s) => s.clocks.length === 1 && s.clocks[0]!.hourColor.includes("0, 255, 0"),
          20_000,
        );
        assert(
          greenSnap.snap.clocks[0]!.hourColor.includes("0, 255, 0"),
          `changed colour not applied (${greenSnap.snap.clocks[0]!.hourColor})`,
        );
        assert(await stashAlive(page), "changed-doc restart recreated instance");

        // Recovery with a shown page: corrupt both files while stopped.
        await stopBackend(backend);
        await writeFile(join(dir, "miroli.json"), "broken\n", "utf8");
        await writeFile(join(dir, "miroli.json.bak"), "broken\n", "utf8");
        backend = await trackBackend(dir, port);
        await waitSnap(
          page,
          "recovery warning",
          (s) => !s.warning.hidden && s.clocks.length === 1,
          20_000,
        );
        const recSnap = await snapshot(page);
        assert(recSnap.disconnected.hidden, "grey icon alongside warning in recovery");
        const secR1 = recSnap.clocks[0]!.second;
        await sleep(1600);
        const secR2 = (await snapshot(page)).clocks[0]!.second;
        assert(secR1 !== secR2, "clocks froze in recovery");
        await page.screenshot({ path: join(shotsDir, "recovery-warning.png") });

        // Health vs status in recovery; no leaked fields.
        const health = (await (await fetch(`${backend.origin}/api/v1/health`)).json()) as Record<
          string,
          unknown
        >;
        assert(health.status === "ok", "health not ok in recovery");
        const statusRes = await fetch(`${backend.origin}/api/v1/configuration/status`, {
          headers: { Cookie: `miroli_session=${ownerSecret}` },
        });
        const statusBody = (await statusRes.json()) as Record<string, unknown>;
        assert(
          statusBody.status === "recovery",
          `status not recovery: ${JSON.stringify(statusBody)}`,
        );
        for (const leaked of ["generationId", "configuration", "document", "path"]) {
          assert(!(leaked in statusBody), `status leaks ${leaked}`);
        }

        // Second fresh tab in recovery: recovery screen, no clocks.
        const page2 = await ctx.newPage();
        const tracker2 = attachTracker(page2, backend.origin);
        await page2.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        await waitSnap(
          page2,
          "fresh tab recovery screen",
          (s) => s.clocks.length === 0 && s.captions.join("|").includes("Не удалось загрузить"),
          15_000,
        );
        await page2.screenshot({ path: join(shotsDir, "recovery-fresh-tab.png") });

        // Real control panel screen-test over recovery (also resets no state).
        await ctx.addCookies([{ name: "miroli_session", value: ownerSecret, url: backend.origin }]);
        const panel = await ctx.newPage();
        const panelTracker = attachTracker(panel, backend.origin);
        await panel.goto(`${backend.origin}/`, { waitUntil: "domcontentloaded" });
        await panel.evaluate(() => {
          window.location.hash = "#/settings";
        });
        const seqBeforeTest = backend.built.displayStateService.getSnapshot().sequence;
        const btn = panel.getByRole("button", { name: "Проверить экран" });
        await btn.waitFor({ state: "visible", timeout: 15_000 });
        await panel.waitForFunction(
          () => {
            const b = [...document.querySelectorAll("button")].find((x) =>
              x.textContent?.includes("Проверить экран"),
            );
            return b !== undefined && !(b as HTMLButtonElement).disabled;
          },
          undefined,
          { timeout: 15_000 },
        );
        await btn.click();
        await waitSnap(page, "screen test over recovery", (s) => !s.screenTestHidden, 5_000);
        await page.screenshot({ path: join(shotsDir, "screen-test-recovery.png") });
        await waitSnap(page, "screen test expires", (s) => s.screenTestHidden, 6_000);
        assert(
          backend.built.displayStateService.getSnapshot().sequence === seqBeforeTest,
          "screen test bumped sequence",
        );

        // Yellow priority over a >30s disconnect.
        await stopBackend(backend);
        await sleep(31_500);
        const prio = await snapshot(page);
        assert(
          !prio.warning.hidden && prio.disconnected.hidden,
          "warning lost priority after long disconnect",
        );
        backend = await trackBackend(dir, port);
        // The warning survives a disconnect. Prove BOTH displays receive events on
        // the new server before retry, then require those very sockets to survive.
        const displays = () =>
          [...backend.built.io.sockets.sockets.values()].filter(
            (s) => s.data.clientKind === "display" && s.connected,
          );
        const deadline = Date.now() + 20000;
        while (displays().length !== 2 && Date.now() < deadline) await sleep(100);
        const connected = displays();
        assert(connected.length === 2, "both displays must reconnect before retry");
        const recovery = backend.built.displayStateService.getSnapshot();
        assert(
          recovery.status === "recovery" && recovery.sequence === 1,
          "expected fresh recovery stream",
        );
        await btn.click({ timeout: 15000 });
        for (const tab of [page, page2])
          await waitSnap(tab, "post-reconnect test", (s) => !s.screenTestHidden, 5000);
        for (const tab of [page, page2])
          await waitSnap(tab, "confirmation expired", (s) => s.screenTestHidden, 6000);
        assert(await stashAlive(page), "recovery replaced clock");

        // Retry: fix fixture files, prove no auto-ready, then POST retry.
        await writeFile(join(dir, "miroli.json"), await readFile(DEMO_PATH, "utf8"), "utf8");
        await rm(join(dir, "miroli.json.bak"), { force: true }).catch(() => undefined);
        await sleep(1800);
        const stillRec = await snapshot(page);
        assert(!stillRec.warning.hidden, "display auto-readied before retry");
        assert(
          connected.every((s) => s.connected) &&
            backend.built.displayStateService.getSnapshot().sequence === recovery.sequence,
          "disconnected or changed before retry",
        );
        const streamRec = backend.built.displayStateService.getSnapshot().streamId;
        const retryRes = await fetch(`${backend.origin}/api/v1/configuration/retry`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-miroli-action": "retry",
            Cookie: `miroli_session=${ownerSecret}`,
            Origin: backend.origin,
          },
          body: "{}",
        });
        const retryBody = (await retryRes.json()) as Record<string, unknown>;
        assert(
          retryRes.status === 200 && retryBody.status === "ready",
          `retry -> ${retryRes.status} ${JSON.stringify(retryBody)}`,
        );
        assert(!("generationId" in retryBody), "retry body leaks generationId");
        assert(
          backend.built.displayStateService.getSnapshot().streamId === streamRec,
          "retry restarted the stream",
        );
        await waitSnap(
          page,
          "ready after retry",
          (s) => s.clocks.length === 1 && s.warning.hidden,
          15_000,
        );
        await waitSnap(page2, "fresh tab ready after retry", (s) => s.clocks.length === 1, 15_000);

        const restored = backend.built.displayStateService.getSnapshot();
        assert(
          restored.status === "ready" &&
            restored.sequence === recovery.sequence + 1 &&
            connected.every((s) => s.connected) &&
            displays().length === 2,
          "retry must update both existing sockets once",
        );
        assert(await stashAlive(page), "retry remounted clock");
        // Screen test over the working page via the real panel button, with extension.
        await panel.bringToFront();
        await btn.click();
        await waitSnap(page, "screen test visible", (s) => !s.screenTestHidden, 5_000);
        await sleep(2000);
        await btn.click(); // repeat extends from the new event
        await sleep(1200); // >3s after first click, <3s after second
        const extended = await snapshot(page);
        assert(!extended.screenTestHidden, "repeated screen test did not extend");
        // Page switch during confirmation applies underneath (still <3s from
        // the second click, so poll for the applied frame instead of sleeping).
        backend.built.displayStateService.selectPage(pageIds[1]!);
        await waitSnap(
          page,
          "page switch under confirmation",
          (s) => !s.screenTestHidden && s.clocks.length === 3,
          2500,
        );
        await waitSnap(
          page,
          "screen test gone, switch kept",
          (s) => s.screenTestHidden && s.clocks.length === 3,
          6_000,
        );
        const classified = assertTrackerCleanExceptStoppedSocket(tracker, "5.3 long rig");
        assertTrackerCleanExceptStoppedSocket(tracker2, "5.3 fresh tab");
        assertTrackerCleanExceptStoppedSocket(panelTracker, "5.3 panel");
        await ctx.close();
        await stopBackend(backend);
        return `forced disconnect/reconnect, stop ${greyAt}ms grey icon rot90 bounds ok, restarts kept DOM, recovery+retry same stream, panel screen-test ok, ${classified} expected stopped-socket errors classified`;
      },
    );

    await scenario("npm start smoke (built server entry, fresh temp copy)", async () => {
      const dir = await freshDataDir(tempDirs);
      await prepareAccess(dir);
      const smokeOwnerSecret = await enrolOwnerSecret(dir);
      const port = await new Promise<number>((resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const p = typeof addr === "object" && addr !== null ? addr.port : 0;
          srv.close(() => resolve(p));
        });
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(port),
        MIROLI_DATA_DIR: dir,
      };
      delete env.MIROLI_DEV_DISPLAY_IPS;
      const child: ChildProcess = spawn(process.execPath, [SERVER_INDEX], {
        cwd: REPO_ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
      try {
        const origin = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + 20_000;
        let health: Record<string, unknown> | null = null;
        while (Date.now() < deadline) {
          try {
            const r = await fetch(`${origin}/api/v1/health`);
            if (r.ok) {
              health = (await r.json()) as Record<string, unknown>;
              break;
            }
          } catch {
            /* not up yet */
          }
          await sleep(250);
        }
        assert(
          health !== null && health.status === "ok",
          `no health from npm-start entry: ${out.slice(0, 400)}`,
        );
        assert(
          (await (await fetch(`${origin}/api/v1/configuration/status`)).json()).code ===
            "forbidden",
          "unauthenticated status was not refused by the npm-start entry",
        );
        const status = (await (
          await fetch(`${origin}/api/v1/configuration/status`, {
            headers: { Cookie: `miroli_session=${smokeOwnerSecret}` },
          })
        ).json()) as Record<string, unknown>;
        assert(
          status.status === "ready" && status.revision === 1,
          `status ${JSON.stringify(status)}`,
        );
        const ctx = await browser!.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await ctx.newPage();
        const tracker = attachTracker(page, origin);
        await page.goto(`${origin}/display/`, { waitUntil: "domcontentloaded" });
        await waitSnap(page, "npm start shows main clock", (s) => s.clocks.length === 1);
        assertTrackerClean(tracker, "npm start smoke");
        await ctx.close();
      } finally {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => child.once("exit", r)),
          sleep(8_000).then(() => {
            child.kill("SIGKILL");
          }),
        ]);
      }
      return "node apps/server/dist/index.js (the npm start entry) served health/status/display";
    });

    /* --------------------------- I2 scenarios ------------------------------ */
    await i2Scenario(
      "I2-01 local setup screen, redeem from another context, invite + revoke",
      async () => {
        // Genuine LAN check: bind all interfaces and pin the panel address
        // to this host's real LAN IPv4, so the QR must decode to it and
        // HTTP over that address must work from separate contexts.
        const lan = Object.values(networkInterfaces())
          .flatMap((entries) => entries ?? [])
          .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
        assert(lan !== undefined, "I2-01 unavailable: no LAN IPv4 interface on this host");
        const dir = await freshDataDir(tempDirs);
        await prepareAccess(dir);
        const backend = await trackBackend(dir, 0, { host: "0.0.0.0", panelAddress: lan });
        const expectedPanelUrl = `http://${lan}:${backend.port}/`;
        const displayCtx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
        const displayPage = await displayCtx.newPage();
        const displayTracker = attachTracker(displayPage, backend.origin);
        await displayPage.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });

        const readSetup = (): Promise<{
          pin: string | null;
          url: string | null;
          hidden: boolean;
        }> =>
          displayPage.evaluate(() => {
            const el = document.querySelector<HTMLElement>(".display-access-setup");
            return {
              pin: document.querySelector(".display-access-setup-pin")?.textContent ?? null,
              url: document.querySelector(".display-access-setup-url")?.textContent ?? null,
              hidden: el?.hidden ?? true,
            };
          });
        const waitSetup = async (
          label: string,
          pred: (s: { pin: string | null; url: string | null; hidden: boolean }) => boolean,
        ) => {
          const deadline = Date.now() + 15_000;
          let last = await readSetup();
          while (Date.now() <= deadline) {
            last = await readSetup();
            if (!last.hidden && pred(last)) return last;
            await sleep(150);
          }
          throw new Error(`timeout waiting setup ${label}`);
        };
        const first = await waitSetup(
          "primary PIN",
          (s) => s.pin !== null && /^\d{6}$/.test(s.pin!),
        );
        const primaryPin = first.pin!;
        assert(
          first.url === expectedPanelUrl,
          "panel url shown on the local screen differs from the LAN url",
        );
        // Real decode of the rendered QR pixels with a local decoder.
        const pixels = await displayPage.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>(".display-access-setup-qr");
          if (canvas === null) throw new Error("QR canvas missing");
          const ctx = canvas.getContext("2d");
          if (ctx === null) throw new Error("QR canvas has no 2d context");
          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          return { width: image.width, height: image.height, data: Array.from(image.data) };
        });
        const decoded = jsQR(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height)?.data;
        assert(decoded === expectedPanelUrl, "QR did not decode to the panel URL");
        const panelOrigin = new URL(decoded).origin;

        // A separate browser context redeems the PIN over ordinary HTTP.
        const panelCtx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
        const panelPage = await panelCtx.newPage();
        // Opened by the DECODED QR address itself — HTTP over LAN.
        await panelPage.goto(`${panelOrigin}/`, { waitUntil: "domcontentloaded" });
        const redeem = await panelPage.evaluate(async (pin: string) => {
          const res = await fetch("/api/v1/access/redeem", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Miroli-Action": "access" },
            body: JSON.stringify({ pin, name: "Панель Chromium" }),
          });
          return { status: res.status, body: await res.text() };
        }, primaryPin);
        assert(redeem.status === 200, `redeem -> ${redeem.status} ${redeem.body}`);
        const session = await panelPage.evaluate(async () => {
          const res = await fetch("/api/v1/access/session", { cache: "no-store" });
          return res.json() as Promise<Record<string, unknown>>;
        });
        assert(session.authenticated === true, `session ${JSON.stringify(session)}`);
        const ownerDevice = session.device as { id: string } | null;
        assert(ownerDevice !== null, "no owner device in session");

        // The code hides on the mirror screen after successful redemption.
        const hideDeadline = Date.now() + 15_000;
        let hidden = false;
        while (Date.now() <= hideDeadline) {
          if ((await readSetup()).hidden) {
            hidden = true;
            break;
          }
          await sleep(150);
        }
        assert(hidden, "setup layer still visible after redeem");

        // The authorized panel UI becomes usable in that same context.
        await panelPage.reload({ waitUntil: "domcontentloaded" });
        await panelPage.evaluate(() => {
          window.location.hash = "#/settings";
        });
        await panelPage
          .getByRole("button", { name: "Проверить экран" })
          .waitFor({ state: "visible", timeout: 15_000 });

        // Owner creates a second invite; the screen was already proven
        // hidden above, so a visible code now is a fresh invite cycle.
        const invitePinBefore = primaryPin;
        const created = await panelPage.evaluate(async () => {
          const res = await fetch("/api/v1/access/invites", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Miroli-Action": "access" },
            body: JSON.stringify({ role: "panel" }),
          });
          return { status: res.status, text: await res.text() };
        });
        assert(
          created.status === 200 && !created.text.includes("pin"),
          `invite -> ${created.status} ${created.text}`,
        );
        const second = await waitSetup("second PIN", (s) => s.pin !== null);
        assert(/^\d{6}$/.test(second.pin!), "invalid second PIN format");
        assert(second.url === expectedPanelUrl, "second-cycle panel url differs");
        void invitePinBefore;

        // Redeem in a third context, then revoke it from the owner panel.
        const guestCtx = await browser!.newContext({ viewport: { width: 800, height: 600 } });
        const guestPage = await guestCtx.newPage();
        await guestPage.goto(`${panelOrigin}/`, { waitUntil: "domcontentloaded" });
        const guestRedeem = await guestPage.evaluate(async (pin: string) => {
          const res = await fetch("/api/v1/access/redeem", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Miroli-Action": "access" },
            body: JSON.stringify({ pin, name: "Гость Chromium" }),
          });
          const body = (await res.json().catch(() => ({}))) as { device?: { id: string } };
          return { status: res.status, deviceId: body.device?.id ?? null };
        }, second.pin!);
        assert(
          guestRedeem.status === 200 && guestRedeem.deviceId !== null,
          `guest redeem ${JSON.stringify(guestRedeem)}`,
        );
        const revoked = await panelPage.evaluate(async (deviceId: string) => {
          const res = await fetch(`/api/v1/access/devices/${deviceId}/revoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Miroli-Action": "access" },
            body: "{}",
          });
          return res.status;
        }, guestRedeem.deviceId);
        assert(revoked === 200, `revoke -> ${revoked}`);
        const guestSession = await guestPage.evaluate(async () => {
          const res = await fetch("/api/v1/access/session", { cache: "no-store" });
          return res.json() as Promise<Record<string, unknown>>;
        });
        assert(
          guestSession.authenticated === false,
          `guest session after revoke ${JSON.stringify(guestSession)}`,
        );

        assertTrackerClean(displayTracker, "I2-01 display");
        await guestCtx.close();
        await panelCtx.close();
        await displayCtx.close();
        await stopBackend(backend);
        return "QR really decoded to the LAN panel URL and HTTP over it worked from separate contexts; setup PIN only on the local display, hidden after use, fresh invite cycle shown, revoked guest lost access";
      },
    );

    /* --------------------------- I3 scenarios ------------------------------ */
    interface I3World {
      backend: Backend;
      dir: string;
      lanAddress: string;
      panelOrigin: string;
      displayCtx: Awaited<ReturnType<NonNullable<typeof browser>["newContext"]>>;
      displayPage: Page;
      readPin: (previousPin?: string) => Promise<string>;
      ownerCtx: Awaited<ReturnType<NonNullable<typeof browser>["newContext"]>>;
      ownerPage: Page;
      close: () => Promise<void>;
    }
    async function goPanelSettings(page: Page): Promise<void> {
      await page.evaluate(() => {
        window.location.hash = "#/settings";
      });
    }
    async function redeemViaForm(
      panelOrigin: string,
      pin: string,
      name: string,
      expectDisplay: boolean,
    ): Promise<{ ctx: I3World["ownerCtx"]; page: Page }> {
      const ctx = await browser!.newContext({ viewport: { width: 390, height: 844 } });
      const page = await ctx.newPage();
      await page.goto(`${panelOrigin}/`, { waitUntil: "domcontentloaded" });
      await page
        .locator('[data-testid="access-pin"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      await page.locator('[data-testid="access-pin"]').fill(pin);
      await page.locator('[data-testid="device-name"]').fill(name);
      await page.locator('[data-testid="redeem-submit"]').click();
      if (expectDisplay) {
        await page.waitForURL("**/display/", { timeout: 20_000 });
        await waitSnap(page, "additional display clock", () => true, 20_000);
      } else {
        await goPanelSettings(page);
        await page
          .locator('[data-testid="devices-section"]')
          .waitFor({ state: "visible", timeout: 20_000 });
      }
      return { ctx, page };
    }
    async function assertPinNotExposed(page: Page, pin: string): Promise<void> {
      const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
      assert(!text.includes(pin), "PIN text leaked into the panel page");
      assert(!page.url().includes(pin), "PIN leaked into the panel URL");
    }
    async function createInviteViaUi(
      world: I3World,
      role: "panel" | "display",
      previousPin?: string,
    ): Promise<string> {
      await goPanelSettings(world.ownerPage);
      await world.ownerPage.locator(`input[type="radio"][value="${role}"]`).check();
      await world.ownerPage.locator('[data-testid="invite-create"]').click();
      await world.ownerPage
        .locator('[data-testid="invite-waiting"]')
        .waitFor({ state: "visible", timeout: 20_000 });
      return world.readPin(previousPin);
    }
    async function startI3World(step: (label: string) => void): Promise<I3World> {
      step("lan backend with prepared access store");
      const lan = Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
      assert(lan !== undefined, "I3 unavailable: no LAN IPv4 interface on this host");
      const dir = await freshDataDir(tempDirs);
      await prepareAccess(dir);
      const backend = await trackBackend(dir, 0, { host: "0.0.0.0", panelAddress: lan });
      const panelOrigin = `http://${lan}:${backend.port}`;
      step("open local mirror screen and read its PIN");
      const displayCtx = await browser!.newContext({ viewport: { width: 1280, height: 720 } });
      const displayPage = await displayCtx.newPage();
      attachTracker(displayPage, backend.origin);
      await displayPage.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
      const readSetup = () =>
        displayPage.evaluate(() => {
          const el = document.querySelector<HTMLElement>(".display-access-setup");
          return {
            pin: document.querySelector(".display-access-setup-pin")?.textContent ?? null,
            hidden: el?.hidden ?? true,
          };
        });
      const readPin = async (previousPin?: string): Promise<string> => {
        const deadline = Date.now() + 20_000;
        while (Date.now() <= deadline) {
          const state = await readSetup();
          if (
            !state.hidden &&
            state.pin !== null &&
            /^\d{6}$/.test(state.pin) &&
            state.pin !== previousPin
          ) {
            return state.pin;
          }
          await sleep(150);
        }
        throw new Error("timeout waiting for the mirror setup PIN");
      };
      const firstPin = await readPin();
      step("decode QR and connect the owner through the phone form");
      const pixels = await displayPage.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(".display-access-setup-qr");
        if (canvas === null) throw new Error("QR canvas missing");
        const ctx = canvas.getContext("2d");
        if (ctx === null) throw new Error("QR canvas has no 2d context");
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return { width: image.width, height: image.height, data: Array.from(image.data) };
      });
      const decoded = jsQR(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height)?.data;
      assert(decoded === `${panelOrigin}/`, "QR did not decode to the LAN panel URL");
      assert(!decoded!.includes(firstPin), "QR URL contains the PIN");
      const owner = await redeemViaForm(new URL(decoded).origin, firstPin, "Владелец (I3)", false);
      await assertPinNotExposed(owner.page, firstPin);
      const world: I3World = {
        backend,
        dir,
        lanAddress: lan,
        panelOrigin: new URL(decoded).origin,
        displayCtx,
        displayPage,
        readPin,
        ownerCtx: owner.ctx,
        ownerPage: owner.page,
        close: async () => {
          await owner.ctx.close().catch(() => undefined);
          await displayCtx.close().catch(() => undefined);
          await stopBackend(worldBackend()).catch(() => undefined);
        },
      };
      function worldBackend(): Backend {
        return world.backend;
      }
      return world;
    }

    await i3Scenario(
      "I3-01 first-owner form, reload and backend restart persistence",
      async (step) => {
        const world = await startI3World(step);
        try {
          step("reload the owner panel");
          await world.ownerPage.reload({ waitUntil: "domcontentloaded" });
          await goPanelSettings(world.ownerPage);
          await world.ownerPage
            .locator('[data-testid="devices-section"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          step("restart backend on the same data dir: close pages");
          // Close the pages first (cookies stay in the contexts): the
          // backend close otherwise waits on live Socket.IO clients
          // that keep reconnecting to the dying listener.
          await world.ownerPage.close().catch(() => undefined);
          await world.displayPage.close().catch(() => undefined);
          step("restart backend on the same data dir: stop");
          await stopBackend(world.backend);
          step("restart backend on the same data dir: start");
          const restarted = await trackBackend(world.dir, 0, {
            host: "0.0.0.0",
            panelAddress: world.lanAddress,
          });
          world.backend = restarted;
          world.ownerPage = await world.ownerCtx.newPage();
          await world.ownerPage.goto(`http://${world.lanAddress}:${restarted.port}/`, {
            waitUntil: "domcontentloaded",
          });
          await goPanelSettings(world.ownerPage);
          await world.ownerPage
            .locator('[data-testid="devices-section"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          await world.ownerPage
            .locator('[data-testid="screen-test"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          return "owner connected through the visible form from the decoded QR address, session survived reload and a real backend restart, PIN stayed out of the panel page and URL";
        } finally {
          await world.close();
        }
      },
    );

    await i3Scenario(
      "I3-02 invite cancel+repeat, panel enrolment, list, rename and two tabs",
      async (step) => {
        const world = await startI3World(step);
        let panelCtx: I3World["ownerCtx"] | undefined;
        let secondTab: Page | undefined;
        try {
          step("create then cancel a panel invite in the owner UI");
          await createInviteViaUi(world, "panel");
          await world.ownerPage.locator('[data-testid="invite-cancel"]').click();
          await world.ownerPage
            .locator('[data-testid="invite-waiting"]')
            .waitFor({ state: "hidden", timeout: 20_000 });
          step("create a fresh invite and enrol a panel through its form");
          const pin = await createInviteViaUi(world, "panel");
          await assertPinNotExposed(world.ownerPage, pin);
          panelCtx = (await redeemViaForm(world.panelOrigin, pin, "Панель I3", false)).ctx;
          const panelPage = panelCtx.pages()[0]!;
          await assertPinNotExposed(panelPage, pin);
          step("owner list shows the panel; a second tab is the same device");
          await world.ownerPage
            .locator("article", { hasText: "Панель I3" })
            .waitFor({ state: "visible", timeout: 20_000 });
          secondTab = await panelCtx.newPage();
          await secondTab.goto(`${world.panelOrigin}/`, { waitUntil: "domcontentloaded" });
          await goPanelSettings(secondTab);
          await secondTab
            .locator('[data-testid="devices-section"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const panelCards = secondTab.locator("article").filter({ hasText: "Панель I3" });
          assert((await panelCards.count()) === 1, "two tabs of one profile must be one device");
          step("rename the panel from the second tab and observe it in the first");
          const article = secondTab.locator("article", { hasText: "Панель I3" });
          await article.locator('[data-testid^="rename-input-"]').fill("Панель с телефона");
          await article.locator('[data-testid^="rename-save-"]').click();
          await article
            .locator('[data-testid^="rename-input-"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          await world.ownerPage
            .locator("article", { hasText: "Панель с телефона" })
            .waitFor({ state: "visible", timeout: 20_000 });
          return "invite cancelled and recreated via UI, panel enrolled through the form, one profile = one device across tabs, rename by self propagated to the owner";
        } finally {
          await secondTab?.close().catch(() => undefined);
          await panelCtx?.close().catch(() => undefined);
          await world.close();
        }
      },
    );

    await i3Scenario("I3-03 additional display enrolment opens the screen", async (step) => {
      const world = await startI3World(step);
      let displayEnrolCtx: I3World["ownerCtx"] | undefined;
      try {
        step("invite a display through the owner UI and redeem it");
        const pin = await createInviteViaUi(world, "display");
        const enrolled = await redeemViaForm(world.panelOrigin, pin, "Экран кухни", true);
        displayEnrolCtx = enrolled.ctx;
        step("owner list shows the display role");
        await world.ownerPage
          .locator("article", { hasText: "Экран кухни" })
          .waitFor({ state: "visible", timeout: 20_000 });
        const cardText = await world.ownerPage
          .locator("article", { hasText: "Экран кухни" })
          .innerText();
        assert(cardText.includes("Дополнительный экран"), "display role label missing");
        assert(cardText.includes("Это устройство") === false, "display wrongly marked current");
        return "additional display connected through the form and landed on /display/ with a live clock; owner sees its display role";
      } finally {
        await displayEnrolCtx?.close().catch(() => undefined);
        await world.close();
      }
    });

    await i3Scenario("I3-04 ownership transfer accepted from the panel UI", async (step) => {
      const world = await startI3World(step);
      let panelCtx: I3World["ownerCtx"] | undefined;
      try {
        step("enrol the future owner panel");
        const pin = await createInviteViaUi(world, "panel");
        panelCtx = (await redeemViaForm(world.panelOrigin, pin, "Будущий владелец", false)).ctx;
        const panelPage = panelCtx.pages()[0]!;
        step("owner proposes the transfer");
        await world.ownerPage.locator('[data-testid="transfer-target"]').selectOption({
          label: "Будущий владелец",
        });
        await world.ownerPage.locator('[data-testid="transfer-propose"]').click();
        await world.ownerPage.locator('[data-testid="transfer-propose-confirm"]').click();
        await world.ownerPage
          .locator('[data-testid="transfer-cancel-owner"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        step("panel accepts without reload; roles flip on both pages");
        await panelPage
          .locator('[data-testid="transfer-accept"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        await panelPage.locator('[data-testid="transfer-accept"]').click();
        await panelPage
          .locator('[data-testid="security-section"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        await world.ownerPage
          .locator('[data-testid="security-section"]')
          .waitFor({ state: "hidden", timeout: 20_000 });
        const panelSession = await panelPage.evaluate(async () => {
          const res = await fetch("/api/v1/access/session", { cache: "no-store" });
          return (await res.json()) as { device: { role: string } | null };
        });
        assert(panelSession.device?.role === "owner", "accepted panel is not owner on server");
        return "transfer proposed by owner and accepted by panel through visible UI; both pages updated roles without reload and server confirms the new owner";
      } finally {
        await panelCtx?.close().catch(() => undefined);
        await world.close();
      }
    });

    await i3Scenario(
      "I3-05 revoke online, revoke while disconnected, logout, revoke-others",
      async (step) => {
        const world = await startI3World(step);
        const extraCtxs: I3World["ownerCtx"][] = [];
        try {
          step("enrol a panel and revoke it while it is open");
          let pin = await createInviteViaUi(world, "panel");
          let enrolled = await redeemViaForm(world.panelOrigin, pin, "Панель отзыва", false);
          extraCtxs.push(enrolled.ctx);
          const onlinePage = enrolled.page;
          const card = world.ownerPage.locator("article", { hasText: "Панель отзыва" });
          await card.locator('[data-testid^="revoke-"]').first().click();
          await card.locator('[data-testid^="revoke-confirm-"]').click();
          await onlinePage
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          assert(
            (await onlinePage.locator('[data-testid="devices-section"]').count()) === 0,
            "revoked online panel still shows devices",
          );

          step("enrol a panel, disconnect it, then revoke it");
          pin = await createInviteViaUi(world, "panel");
          enrolled = await redeemViaForm(world.panelOrigin, pin, "Панель вне сети", false);
          extraCtxs.push(enrolled.ctx);
          await enrolled.ctx.close();
          const card2 = world.ownerPage.locator("article", { hasText: "Панель вне сети" });
          await card2.locator('[data-testid^="revoke-"]').first().click();
          await card2.locator('[data-testid^="revoke-confirm-"]').click();
          const reopened = await browser!.newContext({ viewport: { width: 390, height: 844 } });
          extraCtxs.push(reopened);
          const reopenedPage = await reopened.newPage();
          await reopenedPage.goto(`${world.panelOrigin}/`, { waitUntil: "domcontentloaded" });
          await reopenedPage
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });

          step("panel logs itself out through the UI");
          pin = await createInviteViaUi(world, "panel");
          enrolled = await redeemViaForm(world.panelOrigin, pin, "Панель выхода", false);
          extraCtxs.push(enrolled.ctx);
          await enrolled.page.locator('[data-testid="logout"]').click();
          await enrolled.page.locator('[data-testid="logout-confirm"]').click();
          await enrolled.page
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });

          step("revoke-others ends the remaining panel session");
          pin = await createInviteViaUi(world, "panel");
          enrolled = await redeemViaForm(world.panelOrigin, pin, "Панель остальных", false);
          extraCtxs.push(enrolled.ctx);
          await world.ownerPage.locator('[data-testid="revoke-others"]').click();
          await world.ownerPage.locator('[data-testid="revoke-others-confirm"]').click();
          await enrolled.page
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          await world.ownerPage
            .locator("article", { hasText: "Панель остальных" })
            .waitFor({ state: "hidden", timeout: 20_000 });
          return "online revocation cleared the victim immediately, offline revocation was honoured on return, panel self-logout and revoke-others worked through the UI";
        } finally {
          for (const ctx of extraCtxs) await ctx.close().catch(() => undefined);
          await world.close();
        }
      },
    );

    await i3Scenario("I3-06 guest mode off→on through the security UI", async (step) => {
      const world = await startI3World(step);
      let guestCtx: I3World["ownerCtx"] | undefined;
      try {
        step("owner turns protection off with confirmation");
        await world.ownerPage.locator('[data-testid="protection-off"]').click();
        await world.ownerPage.locator('[data-testid="protection-off-confirm"]').click();
        await world.ownerPage
          .locator('[data-testid="protection-on"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        step("a fresh browser gets guest management without devices");
        guestCtx = await browser!.newContext({ viewport: { width: 390, height: 844 } });
        const guestPage = await guestCtx.newPage();
        await guestPage.goto(`${world.panelOrigin}/`, { waitUntil: "domcontentloaded" });
        await guestPage
          .locator('[data-testid="guest-banner"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        assert(
          (await guestPage.locator('[data-testid="devices-section"]').count()) === 0,
          "guest sees the devices section",
        );
        assert(
          (await guestPage.locator('[data-testid="security-section"]').count()) === 0,
          "guest sees the security section",
        );
        step("owner turns protection back on; the guest loses management at once");
        await world.ownerPage.locator('[data-testid="protection-on"]').click();
        await guestPage
          .locator('[data-testid="screen-test"]')
          .waitFor({ state: "hidden", timeout: 20_000 });
        await guestPage
          .locator('[data-testid="check-invite"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        return "guest had ordinary management only while protection was off and lost it immediately when the owner re-enabled protection via UI";
      } finally {
        await guestCtx?.close().catch(() => undefined);
        await world.close();
      }
    });

    await i3rScenario(
      "I3R-01 revoked panel with protection off degrades to guest only, then loses guest on protection-on",
      async (step) => {
        const world = await startI3World(step);
        let panelCtx: I3World["ownerCtx"] | undefined;
        try {
          step("owner turns protection off");
          await world.ownerPage.locator('[data-testid="protection-off"]').click();
          await world.ownerPage.locator('[data-testid="protection-off-confirm"]').click();
          await world.ownerPage
            .locator('[data-testid="protection-on"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          step("enrol a trusted panel while protection is off");
          const pin = await createInviteViaUi(world, "panel");
          panelCtx = (await redeemViaForm(world.panelOrigin, pin, "Панель R1", false)).ctx;
          const panelPage = panelCtx.pages()[0]!;
          await world.ownerPage
            .locator("article", { hasText: "Панель R1" })
            .waitFor({ state: "visible", timeout: 20_000 });

          step("owner revokes the panel; its browser keeps the stale cookie");
          const card = world.ownerPage.locator("article", { hasText: "Панель R1" });
          await card.locator('[data-testid^="revoke-"]').first().click();
          await card.locator('[data-testid^="revoke-confirm-"]').click();

          step("revoked panel becomes a plain guest: banner, no devices, working screen test");
          await panelPage
            .locator('[data-testid="guest-banner"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          await panelPage.waitForFunction(
            () => {
              const btn = document.querySelector<HTMLButtonElement>('[data-testid="screen-test"]');
              return btn !== null && !btn.disabled;
            },
            undefined,
            { timeout: 20_000 },
          );
          assert(
            (await panelPage.locator('[data-testid="devices-section"]').count()) === 0,
            "guest view still shows the devices section",
          );
          await panelPage.locator('[data-testid="screen-test"]').click();
          await panelPage
            .locator("text=Запрос отправлен, проверьте Display.")
            .waitFor({ state: "visible", timeout: 20_000 });
          const consistency = await panelPage.evaluate(async () => {
            const sessionRes = await fetch("/api/v1/access/session", { cache: "no-store" });
            const session = (await sessionRes.json()) as {
              authenticated: boolean;
              protectionEnabled: boolean;
              device: unknown;
            };
            const statusRes = await fetch("/api/v1/configuration/status", {
              cache: "no-store",
            });
            const devicesRes = await fetch("/api/v1/access/devices", { cache: "no-store" });
            return {
              authenticated: session.authenticated,
              protectionEnabled: session.protectionEnabled,
              device: session.device,
              statusCode: statusRes.status,
              devicesCode: devicesRes.status,
            };
          });
          assert(
            consistency.authenticated === false &&
              consistency.device === null &&
              consistency.protectionEnabled === false &&
              consistency.statusCode === 200 &&
              consistency.devicesCode === 403,
            `HTTP guest consistency broken: ${JSON.stringify(consistency)}`,
          );

          step("guest rights survive a page reload with the stale cookie");
          await panelPage.reload({ waitUntil: "domcontentloaded" });
          await panelPage
            .locator('[data-testid="guest-banner"]')
            .waitFor({ state: "visible", timeout: 20_000 });

          step("owner re-enables protection; guest management stops at once");
          await world.ownerPage.locator('[data-testid="protection-on"]').click();
          await panelPage
            .locator('[data-testid="guest-banner"]')
            .waitFor({ state: "hidden", timeout: 20_000 });
          await panelPage
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          assert(
            (await panelPage.locator('[data-testid="screen-test"]').count()) === 0,
            "guest screen test still present after protection-on",
          );
          await panelPage.reload({ waitUntil: "domcontentloaded" });
          await panelPage
            .locator('[data-testid="check-invite"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          return "with protection off the revoked panel degraded to ordinary guest management over HTTP and Socket.IO (screen test worked, devices stayed 403/absent, reload kept guest rights only); re-enabling protection removed guest rights immediately";
        } finally {
          await panelCtx?.close().catch(() => undefined);
          await world.close();
        }
      },
    );

    /* --------------------------- MC-004B scenarios ------------------------------ */
    await bScenario(
      "MC004B-01 pages CRUD reorder start delete preview touch persistence",
      async (step) => {
        const world = await startI3World(step);
        const page = world.ownerPage;
        try {
          const initialCount = await page.evaluate(async () => {
            const r = await fetch("/api/v1/configuration", { cache: "no-store" });
            const b = (await r.json()) as { configuration: { pages: unknown[] } };
            return b.configuration.pages.length;
          });
          step("arrows shown only with several pages; preview opens and closes");
          await page.evaluate(() => {
            window.location.hash = "#/";
          });
          await page
            .locator('[data-testid="mirror-thumb"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const expectedArrows = initialCount > 1 ? 1 : 0;
          assert(
            (await page.locator('[data-testid="page-next"]').count()) === expectedArrows,
            "next arrow presence does not match page count",
          );
          assert(
            (await page.locator('[data-testid="page-prev"]').count()) === expectedArrows,
            "prev arrow presence does not match page count",
          );
          await page.locator('[data-testid="preview-open"]').click();
          await page
            .locator('[data-testid="preview-close"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          await page.locator('[data-testid="preview-close"]').click();
          step("create a page through the sheet");
          await page.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await page.locator('[data-testid="page-add"]').click();
          await page.locator("#new-page-name").fill("Утро B");
          await page.locator('[data-testid="page-add-save"]').click();
          await page
            .locator('[data-testid^="page-open-"]')
            .nth(initialCount)
            .waitFor({ state: "visible", timeout: 20_000 });
          step("tap the new card selects it on the mirror without a config write");
          const before = await page.evaluate(async () => {
            const r = await fetch("/api/v1/configuration", { cache: "no-store" });
            return ((await r.json()) as { revision: number }).revision;
          });
          await page.locator('[data-testid^="page-open-"]').nth(initialCount).click();
          await page
            .locator('[data-testid="page-on-mirror"]')
            .first()
            .waitFor({ state: "visible", timeout: 20_000 });
          const after = await page.evaluate(async () => {
            const r = await fetch("/api/v1/configuration", { cache: "no-store" });
            return ((await r.json()) as { revision: number }).revision;
          });
          assert(before === after, "page switch wrote the configuration");
          step("duplicate the first page from its menu");
          await page.locator('[data-testid^="page-menu-"]').first().click();
          await page.locator('[data-testid="page-duplicate"]').click();
          await page
            .locator('[data-testid^="page-open-"]')
            .nth(initialCount + 1)
            .waitFor({ state: "visible", timeout: 20_000 });
          step("set the duplicated page as startup and move the new page up");
          const firstPageId = await page.evaluate(async () => {
            const r = await fetch("/api/v1/configuration", { cache: "no-store" });
            const b = (await r.json()) as { configuration: { pages: Array<{ id: string }> } };
            return b.configuration.pages[b.configuration.pages.length - 1]!.id;
          });
          await page.locator('[data-testid^="page-menu-"]').last().click();
          await page.locator('[data-testid="page-set-start"]').click();
          await page.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
          const activeAfter = await page.evaluate(async () => {
            const r = await fetch("/api/v1/configuration", { cache: "no-store" });
            return ((await r.json()) as { configuration: { activePageId: string } }).configuration
              .activePageId;
          });
          assert(activeAfter === firstPageId, "set-start did not persist");
          const namesBefore = await page
            .locator(".page-name")
            .allInnerTexts()
            .then((xs) => xs.map((x) => x.trim()));
          await page.locator('[data-testid^="page-menu-"]').nth(initialCount).click();
          await page.locator('[data-testid="page-move-up"]').click();
          await page.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
          const namesAfter = await page
            .locator(".page-name")
            .allInnerTexts()
            .then((xs) => xs.map((x) => x.trim()));
          assert(
            namesAfter[initialCount - 1] === "Утро B" && namesBefore[initialCount] === "Утро B",
            `move-up did not reorder: ${JSON.stringify(namesBefore)} -> ${JSON.stringify(namesAfter)}`,
          );
          step("delete the current (duplicated) page; current falls back to startup");
          await page
            .locator('[data-testid^="page-open-"]')
            .nth(initialCount + 1)
            .click();
          await page
            .locator('[data-testid="page-on-mirror"]')
            .first()
            .waitFor({ state: "visible", timeout: 20_000 });
          await page
            .locator('[data-testid^="page-menu-"]')
            .nth(initialCount + 1)
            .click();
          await page.locator('[data-testid="page-delete"]').click();
          await page.locator('[data-testid="page-delete-confirm"]').click();
          {
            const deadline = Date.now() + 20_000;
            let count: number | undefined;
            while (Date.now() <= deadline && count !== initialCount + 1) {
              count = await page.evaluate(async () => {
                const r = await fetch("/api/v1/configuration", { cache: "no-store" });
                const b = (await r.json().catch(() => null)) as {
                  configuration?: { pages?: unknown[] };
                } | null;
                return b?.configuration?.pages?.length;
              });
              if (count !== initialCount + 1) await sleep(250);
            }
            assert(
              count === initialCount + 1,
              `delete did not remove the page (count=${count}, initial=${initialCount})`,
            );
          }
          const afterDelete = await page.evaluate(async () => {
            const c = (await (
              await fetch("/api/v1/configuration", { cache: "no-store" })
            ).json()) as {
              configuration: { activePageId: string; pages: unknown[] };
            };
            const cur = (await (
              await fetch("/api/v1/pages/current", { cache: "no-store" })
            ).json()) as {
              currentPageId: string;
            };
            return {
              pages: c.configuration.pages.length,
              active: c.configuration.activePageId,
              current: cur.currentPageId,
            };
          });
          assert(afterDelete.pages === initialCount + 1, "delete did not remove the page");
          assert(
            afterDelete.current === afterDelete.active,
            "deleted current did not fall back to startup",
          );
          step("reload persists every remaining page");
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await page.waitForFunction(
            (expected) =>
              document.querySelectorAll('[data-testid^="page-open-"]').length === expected,
            initialCount + 1,
            { timeout: 20_000 },
          );
          step("touch tap opens preview; one swipe sends exactly one step");
          await page.setViewportSize({ width: 390, height: 844 });
          await page.evaluate(() => {
            window.location.hash = "#/";
          });
          await page
            .locator('[data-testid="mirror-thumb-button"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const thumbBox = await page.locator('[data-testid="mirror-thumb-button"]').boundingBox();
          assert(thumbBox !== null, "thumbnail button has no box");
          const cdp = await page.context().newCDPSession(page);
          const tapAt = async (x: number, y: number) => {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x, y, id: 1 }],
            });
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          };
          await tapAt(thumbBox!.x + thumbBox!.width / 2, thumbBox!.y + thumbBox!.height / 2);
          await page
            .locator('[data-testid="preview-close"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const closeBox = await page.locator('[data-testid="preview-close"]').boundingBox();
          assert(closeBox !== null, "preview close button has no box");
          await tapAt(closeBox!.x + closeBox!.width / 2, closeBox!.y + closeBox!.height / 2);
          await cdp.detach().catch(() => undefined);
          await page
            .locator('[data-testid="preview-close"]')
            .waitFor({ state: "hidden", timeout: 20_000 });
          const swipeIds = await page.evaluate(async () => {
            const cur = (await (
              await fetch("/api/v1/pages/current", { cache: "no-store" })
            ).json()) as {
              currentPageId: string;
              pages: Array<{ id: string }>;
            };
            return { current: cur.currentPageId, ids: cur.pages.map((p) => p.id) };
          });
          await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('[data-testid="mirror-thumb"]')!;
            const opts = (x: number, y: number) => ({
              bubbles: true,
              clientX: x,
              clientY: y,
              pointerId: 7,
            });
            el.dispatchEvent(new PointerEvent("pointerdown", opts(300, 400)));
            el.dispatchEvent(new PointerEvent("pointerup", opts(170, 405)));
          });
          {
            const expectedNextId =
              swipeIds.ids[(swipeIds.ids.indexOf(swipeIds.current) + 1) % swipeIds.ids.length];
            const deadline = Date.now() + 20_000;
            let seen: string | undefined;
            while (Date.now() <= deadline && seen !== expectedNextId) {
              seen = await page.evaluate(async () => {
                const r = await fetch("/api/v1/pages/current", { cache: "no-store" });
                return ((await r.json().catch(() => null)) as { currentPageId?: string } | null)
                  ?.currentPageId;
              });
              if (seen !== expectedNextId) await sleep(250);
            }
            assert(seen === expectedNextId, "swipe did not step exactly once (poll timeout)");
          }
          const swipeAfter = await page.evaluate(async () => {
            const cur = (await (
              await fetch("/api/v1/pages/current", { cache: "no-store" })
            ).json()) as {
              currentPageId: string;
            };
            return cur.currentPageId;
          });
          const fromIdx = swipeIds.ids.indexOf(swipeIds.current);
          const expectedNext = swipeIds.ids[(fromIdx + 1) % swipeIds.ids.length];
          assert(
            swipeAfter === expectedNext,
            `one swipe did not step exactly once: ${swipeIds.current} -> ${swipeAfter}, expected ${expectedNext}`,
          );
          step("delete down to the last page; its delete action disappears");
          await page.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await page
            .locator('[data-testid^="page-open-"]')
            .first()
            .waitFor({ state: "visible", timeout: 20_000 });
          for (let guard = 0; guard < 10; guard++) {
            const count = await page.evaluate(
              () => document.querySelectorAll('[data-testid^="page-open-"]').length,
            );
            if (count <= 1) break;
            await page.locator('[data-testid^="page-menu-"]').first().click();
            await page.locator('[data-testid="page-delete"]').click();
            await page.locator('[data-testid="page-delete-confirm"]').click();
            await page.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
            await page.waitForFunction(
              (prev) => document.querySelectorAll('[data-testid^="page-open-"]').length < prev,
              count,
              { timeout: 20_000 },
            );
          }
          await page.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await page.locator('[data-testid^="page-menu-"]').first().click();
          assert(
            (await page.locator('[data-testid="page-delete"]').count()) === 0,
            "last page still offers deletion",
          );
          await page.keyboard.press("Escape");
          step("landscape phone viewport has no horizontal overflow");
          await page.setViewportSize({ width: 844, height: 390 });
          await page.evaluate(() => {
            window.location.hash = "#/";
          });
          await page
            .locator('[data-testid="mirror-thumb"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const landscapeOverflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert(landscapeOverflow <= 1, `horizontal overflow at 844x390: ${landscapeOverflow}px`);
          await page.screenshot({ path: join(shotsDir, "mc004b-mirror-landscape.png") });
          step("320px viewport has no horizontal page scroll");
          await page.setViewportSize({ width: 320, height: 700 });
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert(overflow <= 1, `horizontal overflow at 320px: ${overflow}px`);
          await page.screenshot({ path: join(shotsDir, "mc004b-pages-320.png") });
          await page.setViewportSize({ width: 390, height: 844 });
          await page.screenshot({ path: join(shotsDir, "mc004b-pages-390.png") });
          return "create+duplicate+set-start+reorder persisted, tap-select without revision change, deleted current fell back to startup, last page undeletable, touch tap preview + single-step swipe, 320px and landscape no h-scroll";
        } finally {
          await world.close();
        }
      },
    );

    await bScenario("MC004B-02 two-panel conflict and guest without document", async (step) => {
      const world = await startI3World(step);
      let panelCtx: I3World["ownerCtx"] | undefined;
      let guestCtx: I3World["ownerCtx"] | undefined;
      try {
        const pin = await createInviteViaUi(world, "panel");
        panelCtx = (await redeemViaForm(world.panelOrigin, pin, "Панель B", false)).ctx;
        const panelPage = panelCtx.pages()[0]!;
        const toPages = async (p: Page) => {
          await p.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await p
            .locator('[data-testid^="page-open-"]')
            .first()
            .waitFor({ state: "visible", timeout: 20_000 });
        };
        step("both panels open the rename form; the second save wins");
        await toPages(world.ownerPage);
        await toPages(panelPage);
        await world.ownerPage.locator('[data-testid^="page-menu-"]').first().click();
        await world.ownerPage.locator("#rename-page").fill("Правка владельца");
        await panelPage.locator('[data-testid^="page-menu-"]').first().click();
        await panelPage.locator("#rename-page").fill("Правка панели");
        await panelPage.locator('[data-testid="page-rename-save"]').click();
        await panelPage.waitForFunction(
          () => document.body.innerText.includes("Правка панели"),
          undefined,
          { timeout: 20_000 },
        );
        step("the stale owner save conflicts and keeps the typed form");
        await world.ownerPage.locator('[data-testid="page-rename-save"]').click();
        await world.ownerPage
          .locator("text=изменилась на другом устройстве")
          .waitFor({ state: "visible", timeout: 20_000 });
        const kept = await world.ownerPage.locator("#rename-page").inputValue();
        assert(kept === "Правка владельца", "conflict lost the local form");
        step("explicit reread shows the merge; confirming saves ours on fresh data");
        await world.ownerPage.locator('[data-testid="page-menu-reread"]').click();
        await world.ownerPage
          .locator('[data-testid="page-conflict-panel"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        const keptAfterReread = await world.ownerPage.locator("#rename-page").inputValue();
        assert(keptAfterReread === "Правка владельца", "reread discarded the local input");
        await world.ownerPage.locator('[data-testid="page-conflict-apply"]').click();
        await world.ownerPage.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
        const mergedName = await world.ownerPage.evaluate(async () => {
          const r = await fetch("/api/v1/configuration", { cache: "no-store" });
          const b = (await r.json()) as {
            configuration: { pages: Array<{ name: string }> };
          };
          return b.configuration.pages.map((p) => p.name);
        });
        assert(
          mergedName.includes("Правка владельца"),
          `confirmed save after merge did not persist: ${JSON.stringify(mergedName)}`,
        );
        step("guest never requests the full document");
        // Leaving the open conflicted form asks before discarding (F3).
        world.ownerPage.on("dialog", (dialog) => dialog.accept().catch(() => undefined));
        await goPanelSettings(world.ownerPage);
        await world.ownerPage.locator('[data-testid="protection-off"]').click();
        await world.ownerPage.locator('[data-testid="protection-off-confirm"]').click();
        await world.ownerPage
          .locator('[data-testid="protection-on"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        guestCtx = await browser!.newContext({ viewport: { width: 390, height: 844 } });
        const guestPage = await guestCtx.newPage();
        const docGets: string[] = [];
        guestPage.on("request", (r) => {
          if (r.method() === "GET" && r.url().endsWith("/api/v1/configuration"))
            docGets.push(r.url());
        });
        await guestPage.goto(`${world.panelOrigin}/`, { waitUntil: "domcontentloaded" });
        await guestPage
          .locator('[data-testid="guest-banner"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        await guestPage.evaluate(() => {
          window.location.hash = "#/pages";
        });
        await guestPage
          .locator('[data-testid^="guest-page-"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        assert(docGets.length === 0, `guest requested the full document ${docGets.length}x`);
        await goPanelSettings(world.ownerPage);
        await world.ownerPage.locator('[data-testid="protection-on"]').click();
        return "second panel save won, stale save got 409 conflict with form preserved, guest saw names only and never GET the configuration document";
      } finally {
        await guestCtx?.close().catch(() => undefined);
        await panelCtx?.close().catch(() => undefined);
        await world.close();
      }
    });

    await bScenario("MC004B-03 rotation settings, EN panel, device rename", async (step) => {
      const world = await startI3World(step);
      const page = world.ownerPage;
      try {
        step("exclude all pages but the first from the cycle, then enable rotation at 5s");
        await page.evaluate(() => {
          window.location.hash = "#/pages";
        });
        await page
          .locator('[data-testid^="page-open-"]')
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
        const { pageCount, initialDeviceLanguage } = await page.evaluate(async () => {
          const r = await fetch("/api/v1/configuration", { cache: "no-store" });
          const b = (await r.json()) as {
            configuration: { pages: unknown[]; device: { language: string } };
          };
          return {
            pageCount: b.configuration.pages.length,
            initialDeviceLanguage: b.configuration.device.language,
          };
        });
        for (let i = pageCount - 1; i >= 1; i--) {
          await page.locator('[data-testid^="page-menu-"]').nth(i).click();
          await page.locator("#page-auto").uncheck();
          await page.locator('[data-testid="page-rotation-save"]').click();
          await page.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
        }
        await page
          .locator('[data-testid="rotation-enabled"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        await page.locator('[data-testid="rotation-enabled"]').check();
        await page.locator('[data-testid="rotation-seconds"]').fill("5");
        await page.locator('[data-testid="rotation-save"]').click();
        await page.waitForFunction(
          () => document.body.innerText.includes("минимум две участвующие"),
          undefined,
          { timeout: 20_000 },
        );
        step("re-include the second page; the backend timer actually switches pages");
        const currentBefore = await page.evaluate(async () => {
          const r = await fetch("/api/v1/pages/current", { cache: "no-store" });
          return ((await r.json()) as { currentPageId: string }).currentPageId;
        });
        await page.locator('[data-testid^="page-menu-"]').nth(1).click();
        await page.locator("#page-auto").check();
        await page.locator('[data-testid="page-rotation-save"]').click();
        await page.locator("#rename-page").waitFor({ state: "hidden", timeout: 20_000 });
        {
          const deadline = Date.now() + 30_000;
          let switched = false;
          while (Date.now() <= deadline && !switched) {
            const now = await page.evaluate(async () => {
              const r = await fetch("/api/v1/pages/current", { cache: "no-store" });
              return ((await r.json().catch(() => null)) as { currentPageId?: string } | null)
                ?.currentPageId;
            });
            switched = now !== undefined && now !== currentBefore;
            if (!switched) await sleep(300);
          }
          assert(switched, "backend rotation timer did not switch the page");
        }
        step("switch panel language to English without touching device language");
        await goPanelSettings(page);
        await page.locator('[data-testid="panel-locale"]').selectOption("en");
        await page
          .locator('[data-testid="nav-pages"]')
          .getByText("Pages")
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .getByRole("heading", { name: "Devices" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .getByRole("heading", { name: "Security" })
          .waitFor({ state: "visible", timeout: 20_000 });
        await page
          .getByRole("heading", { name: "Diagnostics" })
          .waitFor({ state: "visible", timeout: 20_000 });
        step("owner renames the mirror device; device.language is unchanged");
        await page.locator('[data-testid="device-settings-name"]').fill("Зеркало B");
        await page.locator('[data-testid="device-settings-save"]').click();
        {
          const deadline = Date.now() + 20_000;
          let savedName: string | undefined;
          while (Date.now() <= deadline && savedName !== "Зеркало B") {
            savedName = await page.evaluate(async () => {
              const r = await fetch("/api/v1/configuration", { cache: "no-store" });
              const b = (await r.json().catch(() => null)) as {
                configuration?: { device?: { name?: string } };
              } | null;
              return b?.configuration?.device?.name;
            });
            if (savedName !== "Зеркало B") await sleep(300);
          }
          assert(savedName === "Зеркало B", `device rename did not persist (last=${savedName})`);
        }
        const device = await page.evaluate(async () => {
          const r = await fetch("/api/v1/configuration", { cache: "no-store" });
          const b = (await r.json()) as {
            configuration: { device: { name: string; language: string } };
          };
          return b.configuration.device;
        });
        assert(device.name === "Зеркало B", `device name not saved: ${device.name}`);
        assert(
          device.language === initialDeviceLanguage,
          `panel EN rewrote device language: ${device.language}`,
        );
        await page.evaluate(() => {
          window.location.hash = "#/";
        });
        await page
          .locator('[data-testid="mirror-thumb"]')
          .waitFor({ state: "visible", timeout: 20_000 });
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.screenshot({ path: join(shotsDir, "mc004b-mirror-wide-en.png") });
        return "rotation at 5s bound explained <2 participants, then actually switched pages on the backend timer, panel EN covered Devices/Security/Diagnostics and stayed independent from device language, device rename persisted";
      } finally {
        await world.close();
      }
    });

    await bScenario(
      "MC004B-04 pinned mirror edit target and live second-panel update",
      async (step) => {
        const world = await startI3World(step);
        const page = world.ownerPage;
        let panelCtx: I3World["ownerCtx"] | undefined;
        try {
          const pin = await createInviteViaUi(world, "panel");
          panelCtx = (await redeemViaForm(world.panelOrigin, pin, "Панель F1", false)).ctx;
          const panelPage = panelCtx.pages()[0]!;
          step("owner opens the edit sheet for page A and types a new name");
          await page.evaluate(() => {
            window.location.hash = "#/";
          });
          await page
            .locator('[data-testid="edit-current-page"]')
            .waitFor({ state: "visible", timeout: 20_000 });
          const pageA = await page.evaluate(async () => {
            const r = await fetch("/api/v1/pages/current", { cache: "no-store" });
            return (await r.json()) as {
              currentPageId: string;
              pages: Array<{ id: string; name: string }>;
            };
          });
          await page.locator('[data-testid="edit-current-page"]').click();
          await page.locator("#current-page-name").fill("A переименована R1");
          step("the second panel switches the mirror to another page meanwhile");
          await panelPage.evaluate(() => {
            window.location.hash = "#/pages";
          });
          await panelPage
            .locator('[data-testid^="page-open-"]')
            .nth(1)
            .waitFor({ state: "visible", timeout: 20_000 });
          await panelPage.locator('[data-testid^="page-open-"]').nth(1).click();
          {
            const deadline = Date.now() + 20_000;
            let moved = false;
            while (Date.now() <= deadline && !moved) {
              const now = await panelPage.evaluate(async () => {
                const r = await fetch("/api/v1/pages/current", { cache: "no-store" });
                return ((await r.json().catch(() => null)) as { currentPageId?: string } | null)
                  ?.currentPageId;
              });
              moved = now !== undefined && now !== pageA.currentPageId;
              if (!moved) await sleep(250);
            }
            assert(moved, "second panel switch did not move the mirror");
          }
          step("owner save still renames A and does not pull the mirror back");
          await page.locator('[data-testid="current-page-rename-save"]').click();
          await page.locator("#current-page-name").waitFor({ state: "hidden", timeout: 20_000 });
          const renamed = await page.evaluate(async (id) => {
            const doc = (await (
              await fetch("/api/v1/configuration", { cache: "no-store" })
            ).json()) as {
              configuration: { pages: Array<{ id: string; name: string }> };
            };
            const cur = (await (
              await fetch("/api/v1/pages/current", { cache: "no-store" })
            ).json()) as {
              currentPageId: string;
            };
            return {
              name: doc.configuration.pages.find((p) => p.id === id)?.name,
              current: cur.currentPageId,
            };
          }, pageA.currentPageId);
          assert(renamed.name === "A переименована R1", `pinned rename missed A: ${renamed.name}`);
          assert(renamed.current !== pageA.currentPageId, "mirror was pulled back to A");
          step("owner device rename reaches the second panel without reload");
          await goPanelSettings(page);
          await page.locator('[data-testid="device-settings-name"]').fill("Зеркало R1live");
          await page.locator('[data-testid="device-settings-save"]').click();
          await panelPage.evaluate(() => {
            window.location.hash = "#/";
          });
          await panelPage.waitForFunction(
            () => document.body.innerText.includes("Зеркало R1live"),
            undefined,
            { timeout: 20_000 },
          );
          return "edit sheet stayed pinned to A across a current-page switch (rename hit A, mirror stayed on B), device rename propagated to the second panel live";
        } finally {
          await panelCtx?.close().catch(() => undefined);
          await world.close();
        }
      },
    );

    /* --------------------------- H5 scenarios ------------------------------ */
    {
      const rig: H5Rig = {
        browser: browser!,
        repoRoot: REPO_ROOT,
        tempDirs,
        pageIds,
        worldWidgetIds: expectedWidgets[1]!.map((w) => w.id),
        scenario: h5Scenario,
        freshDataDir: () => freshDataDir(tempDirs),
        trackBackend,
        stopBackend,
        attachTracker,
        assertTrackerClean,
        assert,
        sleep,
        snapshot: (page) => snapshot(page),
        waitSnap: (page, label, pred, timeoutMs) =>
          waitSnap(page, label, pred as (s: PageSnap) => boolean, timeoutMs),
      };
      await runH5Group(rig);
    }
  } catch (err) {
    exitCode = 1;
    console.error(`FATAL: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    scenarios.push({
      name: "fatal",
      pass: false,
      durationMs: 0,
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    for (const b of [...backends]) {
      await b.built.close().catch(() => undefined);
    }
    backends.clear();
    if (browser) await browser.close().catch(() => undefined);
    const demoAfter = createHash("sha256")
      .update(await readFile(DEMO_PATH))
      .digest("hex");
    const demoIntact = demoAfter === demoBefore;
    if (!demoIntact) exitCode = 1;
    for (const d of tempDirs.splice(0)) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined);
    }
    const failedCases = cases.filter((c) => !c.pass);
    const failedScenarios = scenarios.filter((s) => !s.pass);
    const failedH5 = h5Scenarios.filter((s) => !s.pass);
    const failedI2 = i2Scenarios.filter((s) => !s.pass);
    const i2Ids = i2Scenarios.map((s) => s.name.split(" ")[0]);
    const i2Exact =
      i2Scenarios.length === 1 && new Set(i2Ids).size === 1 && i2Ids.includes("I2-01");
    const failedI3 = i3Scenarios.filter((s) => !s.pass);
    const i3Ids = i3Scenarios.map((s) => s.name.split(" ")[0]);
    const i3Exact =
      i3Scenarios.length === 6 &&
      new Set(i3Ids).size === 6 &&
      ["I3-01", "I3-02", "I3-03", "I3-04", "I3-05", "I3-06"].every((id) => i3Ids.includes(id));
    const failedI3r = i3rScenarios.filter((s) => !s.pass);
    const i3rIds = i3rScenarios.map((s) => s.name.split(" ")[0]);
    const i3rExact =
      i3rScenarios.length === 1 && new Set(i3rIds).size === 1 && i3rIds.includes("I3R-01");
    const failedB004 = b004Scenarios.filter((s) => !s.pass);
    const b004Ids = b004Scenarios.map((s) => s.name.split(" ")[0]);
    const b004Exact =
      b004Scenarios.length === 4 &&
      new Set(b004Ids).size === 4 &&
      ["MC004B-01", "MC004B-02", "MC004B-03", "MC004B-04"].every((id) => b004Ids.includes(id));
    const h5Ids = h5Scenarios.map((s) => s.name.split(" ")[0]);
    const h5Exact =
      h5Scenarios.length === 6 &&
      new Set(h5Ids).size === 6 &&
      ["H5-01", "H5-02", "H5-03", "H5-04", "H5-05", "H5-06"].every((id) => h5Ids.includes(id));
    const report = {
      tool: "tools/display/run.ts via npm run test:chromium",
      node: process.version,
      chromium: browser?.version() ?? null,
      demoSha256Before: demoBefore,
      demoSha256After: demoAfter,
      demoIntact,
      tolerancePx: TOL,
      matrix: { total: cases.length, passed: cases.length - failedCases.length, cases },
      scenarios,
      h5: {
        total: h5Scenarios.length,
        passed: h5Scenarios.length - failedH5.length,
        exactSet: h5Exact,
        scenarios: h5Scenarios,
      },
      i2: {
        total: i2Scenarios.length,
        passed: i2Scenarios.length - failedI2.length,
        exactSet: i2Exact,
        scenarios: i2Scenarios,
      },
      i3: {
        total: i3Scenarios.length,
        passed: i3Scenarios.length - failedI3.length,
        exactSet: i3Exact,
        scenarios: i3Scenarios,
      },
      i3r: {
        total: i3rScenarios.length,
        passed: i3rScenarios.length - failedI3r.length,
        exactSet: i3rExact,
        scenarios: i3rScenarios,
      },
      mc004b: {
        total: b004Scenarios.length,
        passed: b004Scenarios.length - failedB004.length,
        exactSet: b004Exact,
        scenarios: b004Scenarios,
      },
      pass:
        failedCases.length === 0 &&
        failedScenarios.length === 0 &&
        failedH5.length === 0 &&
        failedI2.length === 0 &&
        failedI3.length === 0 &&
        failedI3r.length === 0 &&
        failedB004.length === 0 &&
        h5Exact &&
        b004Exact &&
        i2Exact &&
        i3Exact &&
        i3rExact &&
        cases.length === 72 &&
        scenarios.length === 7 &&
        demoIntact,
    };
    await writeFile(join(reportDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
    const summary = [
      `G7+H5 Chromium report (outside git): ${reportDir}`,
      `matrix: ${report.matrix.passed}/72 passed`,
      `G7 scenarios: ${scenarios.length - failedScenarios.length}/7 passed`,
      ...scenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `H5 scenarios: ${report.h5.passed}/6 passed (exact set: ${h5Exact})`,
      ...h5Scenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `I2 scenarios: ${report.i2.passed}/1 passed (exact set: ${i2Exact})`,
      ...i2Scenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `I3 scenarios: ${report.i3.passed}/6 passed (exact set: ${i3Exact})`,
      ...i3Scenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `I3R scenarios: ${report.i3r.passed}/1 passed (exact set: ${i3rExact})`,
      ...i3rScenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `MC-004B scenarios: ${report.mc004b.passed}/4 passed (exact set: ${b004Exact})`,
      ...b004Scenarios.map(
        (s) => `${s.pass ? "PASS" : "FAIL"} ${s.name} (${s.durationMs}ms) ${s.detail}`,
      ),
      `demo intact: ${demoIntact}`,
      `overall: ${report.pass ? "PASS" : "FAIL"}`,
    ].join("\n");
    await writeFile(join(reportDir, "summary.txt"), summary + "\n", "utf8");
    console.log(summary);
    console.log(`report: ${join(reportDir, "report.json")}`);
    if (!report.pass) exitCode = 1;
  }
  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
