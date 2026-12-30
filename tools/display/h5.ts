/**
 * MC-003H5 Chromium scenarios (test-only tool, not shipped).
 *
 * H5-01 runs on the unchanged production Display bundle. H5-02…H5-06 run
 * on a test entry (tools/display/h5/browser.ts) built by Vite into a temp
 * directory and served through a Playwright route on the test page only;
 * it uses the real mountDisplay/Placement/Runtime/sync client and replaces
 * only the widget definition behind the existing getLoader seam. Commands
 * are issued exclusively through the in-process BuiltApp interfaces
 * (displayCommands / displayDiagnostics / displayStateService); no new
 * network surface is added anywhere.
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import type { BuiltApp } from "../../apps/server/dist/app.js";

type Backend = { built: BuiltApp; origin: string; port: number; dataDir: string };
type DiagSnapshot = ReturnType<BuiltApp["displayDiagnostics"]["getSnapshot"]>;
type DiagConnection = DiagSnapshot["connections"][number];
type DiagRecord = DiagConnection["widgets"][number];

interface H5Tracker {
  external: string[];
  failed: string[];
  pageErrors: string[];
  consoleErrors: string[];
  blockedSocket: boolean;
}
interface ClockPageSnap {
  clocks: { id: string; second: string; root: unknown }[];
}
interface H5Gen {
  gen: number;
  ticks: number;
  destroyed: boolean;
  signalAbortedAtDestroy: boolean | null;
}
interface H5Instance {
  mountAttempts: number;
  mounts: number;
  destroys: number;
  failRemaining: number;
  hasHealth: boolean;
  gens: H5Gen[];
}
interface H5State {
  offers: number;
  resyncs: number;
  loadCalls: number;
  recoveryDelays: number[];
  droppedChangedSequences: number[];
  seenChangedSequences: number[];
  heldSnapshots: number;
  heldConfirms: number;
  instances: Record<string, H5Instance>;
}
interface H5Control {
  setFail(instanceId: string, n: number): void;
  holdLoad(): void;
  releaseLoad(ok: boolean): void;
  setHealth(instanceId: string, level: "ok" | "warning" | "error", code?: string): boolean;
  setAccelerate(mode: "off" | "step" | "full"): void;
  armDropNextChanged(): void;
  armHoldNextSnapshot(): void;
  releaseSnapshots(): number;
  armHoldConfirm(): void;
  releaseConfirms(): number;
  clearIntercepts(): void;
  state(): H5State;
}

export interface H5Rig {
  browser: Browser;
  repoRoot: string;
  tempDirs: string[];
  pageIds: string[];
  worldWidgetIds: string[];
  scenario(name: string, fn: () => Promise<string>): Promise<void>;
  freshDataDir(): Promise<string>;
  trackBackend(dir: string): Promise<Backend>;
  stopBackend(b: Backend): Promise<void>;
  attachTracker(page: Page, origin: string): H5Tracker;
  assertTrackerClean(t: H5Tracker, label: string): void;
  assert(cond: unknown, message: string): asserts cond;
  sleep(ms: number): Promise<void>;
  snapshot(page: Page): Promise<ClockPageSnap>;
  waitSnap(
    page: Page,
    label: string,
    pred: (s: ClockPageSnap) => boolean,
    timeoutMs?: number,
  ): Promise<{ snap: ClockPageSnap }>;
}

/* ------------------------------- helpers ---------------------------------- */

function diagConnections(backend: Backend): readonly DiagConnection[] {
  return backend.built.displayDiagnostics.getSnapshot().connections;
}
function diagRecord(backend: Backend, key: string, instanceId: string): DiagRecord | undefined {
  return diagConnections(backend)
    .find((c) => c.key === key)
    ?.widgets.find((w) => w.instanceId === instanceId);
}
interface RecordCollector {
  records: DiagRecord[];
  stop: () => void;
}
function collectRecords(backend: Backend, key: string, instanceId: string): RecordCollector {
  const records: DiagRecord[] = [];
  const stop = backend.built.displayDiagnostics.subscribe((n) => {
    if (n.type !== "changed" || n.connectionKey !== key) return;
    const rec = n.widgets.find((w) => w.instanceId === instanceId);
    if (rec !== undefined) records.push(rec);
  });
  return { records, stop };
}
async function waitFor(
  rig: H5Rig,
  label: string,
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await pred()) return;
    await rig.sleep(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}
async function waitDiag(
  rig: H5Rig,
  backend: Backend,
  label: string,
  pred: (conns: readonly DiagConnection[]) => boolean,
  timeoutMs = 20_000,
): Promise<void> {
  // Subscribe before the caller acts (callers install collectors too); the
  // predicate is re-read from the authoritative snapshot publisher.
  const stop = backend.built.displayDiagnostics.subscribe(() => undefined);
  try {
    await waitFor(rig, label, () => pred(diagConnections(backend)), timeoutMs);
  } finally {
    stop();
  }
}
interface RestartTarget {
  connectionKey: string;
  streamId: string;
  displaySequence: number;
  instanceId: string;
}
function currentTarget(backend: Backend, key: string, instanceId: string): RestartTarget {
  const target = backend.built.displayCommands.getTarget(key, instanceId);
  rigAssertTarget(target, key, instanceId);
  return {
    connectionKey: key,
    streamId: target!.pair!.streamId,
    displaySequence: target!.pair!.displaySequence,
    instanceId,
  };
}
function rigAssertTarget(
  target: ReturnType<BuiltApp["displayCommands"]["getTarget"]>,
  key: string,
  instanceId: string,
): asserts target is NonNullable<typeof target> {
  if (target === undefined || target.pair === undefined)
    throw new Error(`no restart target for ${key}/${instanceId}`);
}
async function h5State(page: Page): Promise<H5State> {
  return page.evaluate(() => (globalThis as unknown as { __h5: H5Control }).__h5.state());
}
async function ctlCall<T>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([m, a]) => {
      const control = (
        globalThis as unknown as { __h5: Record<string, (...v: unknown[]) => unknown> }
      ).__h5;
      return control[m]!(...a) as T;
    },
    [method, args] as const,
  );
}
async function waitH5(
  rig: H5Rig,
  page: Page,
  label: string,
  pred: (s: H5State) => boolean,
  timeoutMs = 15_000,
): Promise<H5State> {
  let last: H5State | undefined;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    last = await h5State(page);
    if (pred(last)) return last;
    await rig.sleep(80);
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 600)}`);
}
function instOf(state: H5State, id: string): H5Instance {
  const rec = state.instances[id];
  if (rec === undefined) throw new Error(`no h5 instance ${id} in state`);
  return rec;
}
async function restartCurrent(backend: Backend, key: string, instanceId: string) {
  return backend.built.displayCommands.restartWidget(currentTarget(backend, key, instanceId));
}
function retryDelayMs(rec: DiagRecord): number {
  if (rec.retryAt === null) return -1;
  return Date.parse(rec.retryAt) - Date.parse(rec.stateChangedAt);
}

/* --------------------------- test bundle ---------------------------------- */

interface H5Bundle {
  dir: string;
  entryJs: string;
  entryCss: string;
}
async function buildTestBundle(rig: H5Rig): Promise<H5Bundle> {
  const sourceDir = join(rig.repoRoot, "tools", "display", "h5");
  const outDir = await mkdtemp(join(tmpdir(), "miroli-h5-build-"));
  rig.tempDirs.push(outDir);
  const { build } = await import("vite");
  await build({
    configFile: false,
    root: sourceDir,
    base: "/display/",
    logLevel: "warn",
    publicDir: join(rig.repoRoot, "apps", "display", "public"),
    resolve: {
      alias: [
        {
          find: "@miroli/shared",
          replacement: join(rig.repoRoot, "packages", "shared", "src", "index.ts"),
        },
        {
          find: "@miroli/display/fonts",
          replacement: join(rig.repoRoot, "apps", "display", "src", "fonts", "fonts.ts"),
        },
      ],
    },
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { input: join(sourceDir, "index.html") },
    },
  });
  const indexHtml = await readFile(join(outDir, "index.html"), "utf8");
  const entryJs = indexHtml.match(/assets\/[^"]+\.js/)?.[0];
  const entryCss = indexHtml.match(/assets\/[^"]+\.css/)?.[0];
  if (entryJs === undefined || entryCss === undefined)
    throw new Error("H5 test bundle index.html has no entry assets");
  return { dir: outDir, entryJs, entryCss };
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
};
async function serveTestBundle(page: Page, bundle: H5Bundle): Promise<void> {
  // The real backend document is served untouched; only the entry script /
  // style (and lazy chunks, by basename) come from the temp test build.
  // Serving the document itself from the backend also keeps Chromium's
  // local-network classification identical to the stock page.
  await page.route(/\/display\//, async (route) => {
    const url = new URL(route.request().url());
    const rel = url.pathname.replace(/^\/display\//, "") || "index.html";
    if (rel === "index.html") {
      await route.continue();
      return;
    }
    try {
      const body = await readFile(join(bundle.dir, rel));
      await route.fulfill({
        status: 200,
        contentType: CONTENT_TYPES[extname(rel)] ?? "application/octet-stream",
        body,
      });
      return;
    } catch {
      /* fall through to the entry asset */
    }
    const fallback = rel.endsWith(".js")
      ? bundle.entryJs
      : rel.endsWith(".css")
        ? bundle.entryCss
        : undefined;
    if (fallback !== undefined) {
      const body = await readFile(join(bundle.dir, fallback));
      await route.fulfill({
        status: 200,
        contentType: CONTENT_TYPES[extname(rel)] ?? "application/octet-stream",
        body,
      });
      return;
    }
    await route.abort();
  });
}

interface TestPage {
  ctx: BrowserContext;
  page: Page;
  tracker: H5Tracker;
  key: string;
}
async function openTestPage(rig: H5Rig, backend: Backend, bundle: H5Bundle): Promise<TestPage> {
  backend.built.displayStateService.selectPage(rig.pageIds[1]!);
  const ctx = await rig.browser.newContext({ viewport: { width: 1280, height: 720 } });
  try {
    const page = await ctx.newPage();
    const tracker = rig.attachTracker(page, backend.origin);
    await serveTestBundle(page, bundle);
    await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => (globalThis as unknown as { __h5?: unknown }).__h5 !== undefined,
      undefined,
      { timeout: 15_000 },
    );
    await waitDiag(
      rig,
      backend,
      "h5 test page diagnostics ready/active",
      (conns) =>
        conns.length === 1 &&
        conns[0]!.status === "ready" &&
        conns[0]!.widgets.length === 3 &&
        conns[0]!.widgets.every((w) => w.state === "active"),
    );
    const key = diagConnections(backend)[0]!.key;
    return { ctx, page, tracker, key };
  } catch (err) {
    await ctx.close().catch(() => undefined);
    throw err;
  }
}

/* ------------------------------ scenarios --------------------------------- */

async function h501(rig: H5Rig): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const [targetId, neighbourId] = [rig.worldWidgetIds[0]!, rig.worldWidgetIds[1]!];
  const ctx = await rig.browser.newContext({ viewport: { width: 1280, height: 720 } });
  try {
    backend.built.displayStateService.selectPage(rig.pageIds[1]!);
    const trackers: H5Tracker[] = [];
    try {
      const openStock = async () => {
        const page = await ctx.newPage();
        trackers.push(rig.attachTracker(page, backend.origin));
        await page.goto(`${backend.origin}/display/`, { waitUntil: "domcontentloaded" });
        await rig.waitSnap(page, "stock world clocks", (s) => s.clocks.length === 3);
        return page;
      };
      const pageA = await openStock();
      await waitDiag(rig, backend, "A diagnostics", (c) => c.length >= 1);
      const keyA = diagConnections(backend)[0]!.key;
      const pageB = await openStock();
      await waitDiag(
        rig,
        backend,
        "B diagnostics ready",
        (c) =>
          c.length === 2 &&
          c.every(
            (x) =>
              x.status === "ready" &&
              x.widgets.length === 3 &&
              x.widgets.every((w) => w.state === "active"),
          ),
      );
      const keyB = diagConnections(backend).find((c) => c.key !== keyA)!.key;
      rig.assert(
        diagRecord(backend, keyB, targetId)?.state === "active",
        "H5-01: B target not active by its own key",
      );

      const stash = async (page: Page, slot: string, id: string) => {
        const ok = await page.evaluate(
          ([s, wid]) => {
            const outer = document.querySelector(`[data-instance-id="${wid}"]`);
            const host = outer?.firstElementChild;
            const node = host?.firstElementChild ?? null;
            const w = window as unknown as Record<string, unknown>;
            const store = (w.__h5nodes ??= {}) as Record<string, unknown>;
            store[s] = node;
            return node !== null;
          },
          [slot, id] as const,
        );
        rig.assert(ok, `H5-01: no runtime node for ${id}`);
      };
      const nodeState = (page: Page, slot: string, id: string) =>
        page.evaluate(
          ([s, wid]) => {
            const w = window as unknown as Record<string, unknown>;
            const store = w.__h5nodes as Record<string, Element | null> | undefined;
            const stored = store?.[s] ?? null;
            const outer = document.querySelector(`[data-instance-id="${wid}"]`);
            const current = outer?.firstElementChild?.firstElementChild ?? null;
            return {
              storedConnected: stored?.isConnected ?? false,
              sameAsCurrent: stored !== null && stored === current,
              hasCurrent: current !== null,
            };
          },
          [slot, id] as const,
        );
      await stash(pageA, "target", targetId);
      await stash(pageA, "neighbour", neighbourId);
      await stash(pageB, "targetB", targetId);
      await pageA.evaluate(() => {
        (window as unknown as Record<string, unknown>).__h5doc = "doc-A-token";
      });
      const outcome = await restartCurrent(backend, keyA, targetId);
      rig.assert(outcome.status === "started", `H5-01: restart -> ${JSON.stringify(outcome)}`);

      await waitFor(
        rig,
        "H5-01 target replaced only on A",
        async () => {
          const t = await nodeState(pageA, "target", targetId);
          return !t.storedConnected && t.hasCurrent && !t.sameAsCurrent;
        },
        10_000,
      );
      const nb = await nodeState(pageA, "neighbour", neighbourId);
      rig.assert(nb.storedConnected && nb.sameAsCurrent, "H5-01: neighbour on A changed");
      const bState = await nodeState(pageB, "targetB", targetId);
      rig.assert(bState.storedConnected && bState.sameAsCurrent, "H5-01: same UUID on B changed");
      const docOk = await pageA.evaluate(
        () => (window as unknown as Record<string, unknown>).__h5doc === "doc-A-token",
      );
      rig.assert(docOk, "H5-01: document A reloaded");
      // The new clock instance ticks (world page shows seconds).
      const seconds = async () =>
        (await rig.snapshot(pageA)).clocks.find((c) => c.id === targetId)?.second;
      const first = await seconds();
      rig.assert(!!first, "H5-01: no seconds on replacement clock");
      await waitFor(
        rig,
        "H5-01 replacement clock ticks",
        async () => {
          const next = await seconds();
          return !!next && next !== first;
        },
        5000,
      );
      await waitDiag(
        rig,
        backend,
        "H5-01 both displays active after restart",
        (conns) =>
          conns.length === 2 &&
          conns.some((c) => c.key === keyA) &&
          conns.some((c) => c.key === keyB) &&
          conns.every(
            (c) =>
              c.status === "ready" &&
              c.widgets.find((w) => w.instanceId === targetId)?.state === "active",
          ),
      );
      return "stock build: targeted restart replaced only the A target node; neighbour and B preserved, no reload, seconds advance, both diagnostics active";
    } finally {
      for (const tracker of trackers) rig.assertTrackerClean(tracker, "H5-01");
    }
  } finally {
    await ctx.close().catch(() => undefined);
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

async function exhaustion(
  rig: H5Rig,
  backend: Backend,
  page: Page,
  key: string,
  targetId: string,
  collector: RecordCollector,
): Promise<{ attemptsBefore: number; delaysIndex: number; acceptedAt: number }> {
  const before = await h5State(page);
  const attemptsBefore = instOf(before, targetId).mountAttempts;
  const delaysIndex = before.recoveryDelays.length;
  const acceptedAt = performance.now();
  const outcome = await restartCurrent(backend, key, targetId);
  rig.assert(outcome.status === "started", `exhaustion trigger -> ${JSON.stringify(outcome)}`);
  await waitFor(
    rig,
    "budget exhausted after 4 starts",
    async () => {
      const rec = diagRecord(backend, key, targetId);
      const st = await h5State(page);
      return (
        rec?.state === "error" &&
        rec.retryAttempt === null &&
        rec.retryAt === null &&
        instOf(st, targetId).mountAttempts === attemptsBefore + 4
      );
    },
    30_000,
  );
  const seenAttempts = [...new Set(collector.records.map((r) => r.retryAttempt))].filter(
    (v): v is number => v !== null,
  );
  for (const n of [1, 2, 3])
    rig.assert(seenAttempts.includes(n), `exhaustion: retryAttempt ${n} never observed`);
  const errRecords = collector.records.filter(
    (r) => r.state === "error" && r.retryAttempt !== null,
  );
  for (const [attempt, expected] of [
    [1, 5_000],
    [2, 30_000],
    [3, 120_000],
  ] as const) {
    const rec = errRecords.find((r) => r.retryAttempt === attempt);
    rig.assert(rec !== undefined, `exhaustion: no error record for attempt ${attempt}`);
    const delay = retryDelayMs(rec!);
    rig.assert(
      Math.abs(delay - expected) <= Math.max(2_000, expected * 0.15),
      `exhaustion: attempt ${attempt} retryAt delay ${delay}ms, expected ~${expected}ms`,
    );
  }
  return { attemptsBefore, delaysIndex, acceptedAt };
}

async function h502(rig: H5Rig, bundle: H5Bundle): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const [targetId, neighbourId] = [rig.worldWidgetIds[0]!, rig.worldWidgetIds[1]!];
  let opened: TestPage | undefined;
  const collectorStop: (() => void)[] = [];
  try {
    opened = await openTestPage(rig, backend, bundle);
    const { page, key } = opened;
    const collector = collectRecords(backend, key, targetId);
    collectorStop.push(collector.stop);

    // Phase A: one controlled mount failure, real 5 s automatic retry.
    await ctlCall(page, "setFail", targetId, 1);
    const outcome = await restartCurrent(backend, key, targetId);
    rig.assert(outcome.status === "started", `H5-02A restart -> ${JSON.stringify(outcome)}`);
    await waitDiag(
      rig,
      backend,
      "H5-02A error record",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return (
          rec?.state === "error" &&
          rec.health === null &&
          rec.code === "widget-mount-failed" &&
          rec.retryAttempt === 1 &&
          rec.retryAt !== null
        );
      },
      10_000,
    );
    const errRec = diagRecord(backend, key, targetId)!;
    const delayA = retryDelayMs(errRec);
    rig.assert(delayA >= 4_000 && delayA <= 6_500, `H5-02A retry delay ${delayA}ms`);
    const errSeenAt = performance.now();
    await waitDiag(
      rig,
      backend,
      "H5-02A active after automatic retry",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return rec?.state === "active" && rec.retryAttempt === null && rec.retryAt === null;
      },
      15_000,
    );
    const elapsed = performance.now() - errSeenAt;
    rig.assert(elapsed >= 4_000, `H5-02A automatic retry fired after only ${elapsed}ms`);
    let st = await h5State(page);
    rig.assert(instOf(st, neighbourId).mounts === 1, "H5-02A neighbour remounted");
    rig.assert(
      instOf(st, targetId).mounts === 2 && instOf(st, targetId).mountAttempts === 3,
      `H5-02A unexpected target counters ${JSON.stringify(instOf(st, targetId))}`,
    );
    collector.records.length = 0;
    rig.assert(
      st.recoveryDelays.includes(5_000),
      "H5-02A product 5000ms recovery delay was not recorded",
    );

    // Phase B: persistent failure exhausts the budget (4 starts total).
    await ctlCall(page, "setAccelerate", "step");
    await ctlCall(page, "setFail", targetId, -1);
    const { attemptsBefore, delaysIndex } = await exhaustion(
      rig,
      backend,
      page,
      key,
      targetId,
      collector,
    );
    st = await h5State(page);
    const recorded = st.recoveryDelays.slice(delaysIndex);
    rig.assert(
      recorded.join(",") === "5000,30000,120000",
      `H5-02B recorded product delays ${recorded.join(",")}`,
    );
    await rig.sleep(1_500);
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === attemptsBefore + 4,
      "H5-02B: a further attempt started after budget exhaustion",
    );
    rig.assert(instOf(st, neighbourId).mounts === 1, "H5-02B neighbour remounted");
    rig.assertTrackerClean(opened.tracker, "H5-02");
    return `one mount failure -> error/widget-mount-failed retry 1 at +${delayA}ms, real automatic retry only after ${Math.round(elapsed)}ms; persistent failure: 4 starts, product delays 5/30/120s (30/120s timer fired early under targeted control), attempts 1-3 then null, no 5th start`;
  } finally {
    collectorStop.forEach((s) => s());
    if (opened) await opened.ctx.close().catch(() => undefined);
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

async function h503(rig: H5Rig, bundle: H5Bundle): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const [targetId, neighbourId] = [rig.worldWidgetIds[0]!, rig.worldWidgetIds[1]!];
  let opened: TestPage | undefined;
  const collectorStop: (() => void)[] = [];
  try {
    opened = await openTestPage(rig, backend, bundle);
    const { page, key } = opened;
    const collector = collectRecords(backend, key, targetId);
    collectorStop.push(collector.stop);
    await ctlCall(page, "setAccelerate", "full");
    await ctlCall(page, "setFail", targetId, -1);
    const { attemptsBefore, acceptedAt } = await exhaustion(
      rig,
      backend,
      page,
      key,
      targetId,
      collector,
    );
    rig.assert(attemptsBefore >= 1, "H5-03: exhaustion setup did not run");

    // Manual restart of the exhausted instance with the load held. The
    // exhaustion trigger spent the 3 s command interval, so wait it out.
    const waitInterval = 3_100 - (performance.now() - acceptedAt);
    if (waitInterval > 0) await rig.sleep(waitInterval);
    await ctlCall(page, "setFail", targetId, 0);
    await ctlCall(page, "holdLoad");
    const st0 = await h5State(page);
    const target0 = currentTarget(backend, key, targetId);
    const firstCommandAt = performance.now();
    const p1 = backend.built.displayCommands.restartWidget(target0);
    // Captured synchronously while p1 is in flight: this must read `busy`,
    // not whatever state the connection reaches after p1 settles.
    const pConcurrent = backend.built.displayCommands.restartWidget(target0);
    const concurrent = await pConcurrent;
    rig.assert(
      concurrent.status === "busy",
      `H5-03 concurrent restart during in-flight command -> ${JSON.stringify(concurrent)}`,
    );
    const outcome1 = await p1;
    rig.assert(outcome1.status === "started", `H5-03 restart -> ${JSON.stringify(outcome1)}`);
    await waitFor(
      rig,
      "H5-03 exactly one held load started",
      async () => (await h5State(page)).loadCalls === st0.loadCalls + 1,
      10_000,
    );
    let st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === attemptsBefore + 4,
      "H5-03: mount completed while load was held",
    );
    // Loading-state restart must not create another generation either.
    await waitDiag(
      rig,
      backend,
      "H5-03 held load visible on Backend",
      () => diagRecord(backend, key, targetId)?.state === "loading",
    );
    const loadingOutcome = await backend.built.displayCommands.restartWidget(
      currentTarget(backend, key, targetId),
    );
    rig.assert(
      loadingOutcome.status === "rejected" && loadingOutcome.reason === "unsupported-state",
      `H5-03 restart while loading -> ${JSON.stringify(loadingOutcome)}`,
    );
    rig.assert((await h5State(page)).loadCalls === st0.loadCalls + 1, "H5-03: extra load started");

    // A scheduled timeout keeps its original delay. Disable acceleration BEFORE failure.
    await ctlCall(page, "setAccelerate", "off");
    await ctlCall(page, "releaseLoad", false);
    await waitDiag(
      rig,
      backend,
      "H5-03 first retry of new cycle",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return (
          rec?.state === "error" &&
          rec.code === "widget-load-failed" &&
          rec.retryAttempt === 1 &&
          rec.retryAt !== null
        );
      },
      10_000,
    );
    const errRec = diagRecord(backend, key, targetId)!;
    const delay = retryDelayMs(errRec);
    rig.assert(delay >= 4_000 && delay <= 6_500, `H5-03 new-cycle delay ${delay}ms`);
    const observedErrorAt = performance.now();

    // Manual restart while the automatic retry is pending (respecting the
    // real 3 s command interval), then let the old deadline pass.
    const waitRate = 3_100 - (performance.now() - firstCommandAt);
    if (waitRate > 0) await rig.sleep(waitRate);
    const mountsBeforeSuccess = instOf(await h5State(page), targetId).mountAttempts;
    const pending = diagRecord(backend, key, targetId);
    rig.assert(
      mountsBeforeSuccess === attemptsBefore + 4 &&
        pending?.state === "error" &&
        pending.retryAttempt === 1 &&
        pending.retryAt === errRec.retryAt &&
        Date.now() < Date.parse(errRec.retryAt!),
      "H5-03: first retry was not pending immediately before the manual restart",
    );
    const outcome2 = await restartCurrent(backend, key, targetId);
    rig.assert(
      outcome2.status === "started",
      `H5-03 second restart -> ${JSON.stringify(outcome2)}`,
    );
    await waitDiag(
      rig,
      backend,
      "H5-03 active after manual restart during pending retry",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return rec?.state === "active" && rec.retryAttempt === null && rec.retryAt === null;
      },
      10_000,
    );
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeSuccess + 1,
      "H5-03: success mount count mismatch",
    );
    const untilOldDeadline = 6200 - (performance.now() - observedErrorAt);
    if (untilOldDeadline > 0) await rig.sleep(untilOldDeadline);
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeSuccess + 1,
      "H5-03: stale automatic retry timer fired after manual restart",
    );
    rig.assert(instOf(st, neighbourId).mounts === 1, "H5-03 neighbour remounted");
    rig.assertTrackerClean(opened.tracker, "H5-03");
    return `exhausted instance: held manual restart started exactly one load (concurrent call busy, loading restart refused), load failure opened a new cycle at retry 1/+${delay}ms, manual restart during the wait reached active and the old timer never fired`;
  } finally {
    collectorStop.forEach((s) => s());
    if (opened) await opened.ctx.close().catch(() => undefined);
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

async function h504(rig: H5Rig, bundle: H5Bundle): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const targetId = rig.worldWidgetIds[0]!;
  let opened: TestPage | undefined;
  try {
    opened = await openTestPage(rig, backend, bundle);
    const { page, key } = opened;
    const baseline = await h5State(page);
    await ctlCall(page, "armDropNextChanged");
    const ok1 = await ctlCall<boolean>(page, "setHealth", targetId, "warning", "data-stale");
    rig.assert(ok1, "H5-04: widget health API unavailable (warning)");
    const st1 = await waitH5(
      rig,
      page,
      "exactly one diagnostics change dropped",
      (s) => s.droppedChangedSequences.length === 1,
    );
    const droppedSeq = st1.droppedChangedSequences[0]!;
    await ctlCall(page, "armHoldNextSnapshot");
    const ok2 = await ctlCall<boolean>(page, "setHealth", targetId, "error", "data-unavailable");
    rig.assert(ok2, "H5-04: widget health API unavailable (error)");
    await waitDiag(
      rig,
      backend,
      "H5-04 backend unknown after sequence gap, snapshot held",
      (conns) => conns.find((c) => c.key === key)?.status === "unknown",
      15_000,
    );
    const stHeld = await waitH5(
      rig,
      page,
      "H5-04 resync response intercepted",
      (s) => s.heldSnapshots === 1,
    );
    rig.assert(stHeld.heldSnapshots === 1, "H5-04: resync snapshot is not being held");
    rig.assert(
      stHeld.seenChangedSequences.includes(droppedSeq + 1),
      `H5-04: next diagnostics sequence ${droppedSeq + 1} was not delivered`,
    );
    const before = await h5State(page);
    const rejected = await restartCurrent(backend, key, targetId);
    rig.assert(
      rejected.status === "rejected" && rejected.reason === "diagnostics-not-ready",
      `H5-04 restart while unknown -> ${JSON.stringify(rejected)}`,
    );
    const afterRejected = await h5State(page);
    rig.assert(
      afterRejected.loadCalls === before.loadCalls &&
        instOf(afterRejected, targetId).mountAttempts === instOf(before, targetId).mountAttempts,
      "H5-04: refused restart had a side effect",
    );
    const released = await ctlCall<number>(page, "releaseSnapshots");
    rig.assert(released === 1, "H5-04: held snapshot release count mismatch");
    await waitDiag(
      rig,
      backend,
      "H5-04 ready again with correct health",
      (conns) => {
        const conn = conns.find((c) => c.key === key);
        const rec = conn?.widgets.find((w) => w.instanceId === targetId);
        return (
          conn?.status === "ready" &&
          rec?.state === "active" &&
          rec.health === "error" &&
          rec.code === "data-unavailable"
        );
      },
      15_000,
    );
    const recovered = await h5State(page);
    const original = instOf(baseline, targetId);
    rig.assert(
      recovered.loadCalls === baseline.loadCalls &&
        instOf(recovered, targetId).mountAttempts === original.mountAttempts &&
        recovered.offers === baseline.offers &&
        recovered.resyncs === baseline.resyncs + 1,
      "H5-04: unexpected restart, offer or resync count during recovery",
    );
    const outcome = await restartCurrent(backend, key, targetId);
    rig.assert(
      outcome.status === "started",
      `H5-04 restart after resync -> ${JSON.stringify(outcome)}`,
    );
    await waitDiag(
      rig,
      backend,
      "H5-04 active after post-resync restart",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return rec?.state === "active" && rec.health === "ok";
      },
      10_000,
    );
    const restarted = await h5State(page);
    rig.assert(
      instOf(restarted, targetId).mounts === original.mounts + 1 &&
        restarted.offers === baseline.offers + 1,
      "H5-04: missing or repeated post-resync restart",
    );
    rig.assertTrackerClean(opened.tracker, "H5-04");
    return `dropped diagnostics seq ${droppedSeq}, next seq ${droppedSeq + 1} delivered and exposed the gap; addressed resync restored ready + error/data-unavailable, restart while unknown rejected diagnostics-not-ready with no side effects, restart works again after resync`;
  } finally {
    if (opened) {
      await ctlCall(opened.page, "clearIntercepts").catch(() => undefined);
      await opened.ctx.close().catch(() => undefined);
    }
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

async function h505(rig: H5Rig, bundle: H5Bundle): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const targetId = rig.worldWidgetIds[0]!;
  let opened: TestPage | undefined;
  try {
    opened = await openTestPage(rig, backend, bundle);
    const { page } = opened;
    let key = opened.key;

    // Part 1: confirm held across a page switch must never start anything.
    const pairBefore = currentTarget(backend, key, targetId);
    const mountsBeforeSwitch = instOf(await h5State(page), targetId).mountAttempts;
    await ctlCall(page, "armHoldConfirm");
    const firstCommandAt = performance.now();
    const p1 = backend.built.displayCommands.restartWidget(pairBefore);
    await waitH5(rig, page, "H5-05 confirm held", (s) => s.heldConfirms === 1);
    const switched = backend.built.displayStateService.selectPage(rig.pageIds[0]!);
    rig.assert(switched === "changed", `H5-05 selectPage -> ${switched}`);
    await waitFor(
      rig,
      "H5-05 main page applied and old pair stale",
      async () => {
        const target = backend.built.displayCommands.getTarget(key, targetId);
        return (
          target?.status === "ready" &&
          target.pair !== undefined &&
          target.pair.displaySequence !== pairBefore.displaySequence &&
          !instOf(await h5State(page), targetId).hasHealth
        );
      },
      10_000,
    );
    rig.assert(
      (await ctlCall<number>(page, "releaseConfirms")) === 1,
      "H5-05: missing held confirm",
    );
    const outcome1 = await p1;
    rig.assert(
      outcome1.status === "rejected" && outcome1.reason === "stale-state",
      `H5-05: unexpected result after page switch: ${JSON.stringify(outcome1)}`,
    );
    let st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeSwitch,
      "H5-05: target mounted from the stale command while on another page",
    );
    backend.built.displayStateService.selectPage(rig.pageIds[1]!);
    await waitDiag(
      rig,
      backend,
      "H5-05 world page active again",
      (conns) => {
        const rec = conns
          .find((c) => c.key === key)
          ?.widgets.find((w) => w.instanceId === targetId);
        return rec?.state === "active";
      },
      15_000,
    );
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeSwitch + 1,
      "H5-05: return to the page mounted more than the ordinary fresh instance",
    );
    const staleReplay = await backend.built.displayCommands.restartWidget(pairBefore);
    rig.assert(
      staleReplay.status === "rejected" && staleReplay.reason === "stale-state",
      `H5-05 old pair replay -> ${JSON.stringify(staleReplay)}`,
    );

    // Part 2: transport torn down between offer and decision. The first
    // command spent the 3 s interval; wait it out before the second.
    const waitInterval = 3_100 - (performance.now() - firstCommandAt);
    if (waitInterval > 0) await rig.sleep(waitInterval);
    const pairBeforeDrop = currentTarget(backend, key, targetId);
    const mountsBeforeDrop = instOf(await h5State(page), targetId).mountAttempts;
    await ctlCall(page, "armHoldConfirm");
    const p2 = backend.built.displayCommands.restartWidget(pairBeforeDrop);
    await waitH5(rig, page, "H5-05 second confirm held", (s) => s.heldConfirms === 1, 10_000);
    for (const sock of backend.built.io.sockets.sockets.values()) {
      if (sock.data.clientKind === "display") sock.disconnect(true);
    }
    const outcome2 = await p2;
    rig.assert(
      outcome2.status === "disconnected",
      `H5-05 torn-down command -> ${JSON.stringify(outcome2)}`,
    );
    await waitDiag(
      rig,
      backend,
      "H5-05 new connection with full snapshot",
      (conns) =>
        conns.length === 1 &&
        conns[0]!.key !== key &&
        conns[0]!.status === "ready" &&
        conns[0]!.widgets.length === 3 &&
        conns[0]!.widgets.every((w) => w.state === "active"),
      25_000,
    );
    const newKey = diagConnections(backend)[0]!.key;
    rig.assert(diagRecord(backend, key, targetId) === undefined, "H5-05: old key still present");
    const oldKeyOutcome = await backend.built.displayCommands.restartWidget({
      connectionKey: key,
      streamId: pairBeforeDrop.streamId,
      displaySequence: pairBeforeDrop.displaySequence,
      instanceId: targetId,
    });
    rig.assert(
      oldKeyOutcome.status === "disconnected",
      `H5-05 old key on new socket -> ${JSON.stringify(oldKeyOutcome)}`,
    );
    await ctlCall(page, "releaseConfirms").catch(() => undefined);
    await rig.sleep(800);
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeDrop,
      "H5-05: pending command was carried over to the new connection",
    );
    await ctlCall(page, "clearIntercepts").catch(() => undefined);
    const outcome3 = await restartCurrent(backend, newKey, targetId);
    rig.assert(
      outcome3.status === "started",
      `H5-05 new-pair command -> ${JSON.stringify(outcome3)}`,
    );
    await waitDiag(
      rig,
      backend,
      "H5-05 new-pair restart active",
      (conns) => {
        const rec = conns
          .find((c) => c.key === newKey)
          ?.widgets.find((w) => w.instanceId === targetId);
        return rec?.state === "active";
      },
      10_000,
    );
    st = await h5State(page);
    rig.assert(
      instOf(st, targetId).mountAttempts === mountsBeforeDrop + 1,
      "H5-05: new command did not mount exactly once",
    );
    key = newKey;
    rig.assertTrackerClean(opened.tracker, "H5-05");
    return `confirm held across selectPage settled ${outcome1.status} with no start and the old pair stays stale-state after return (ordinary return mount only); transport torn down mid-command settled disconnected, old key gone and useless on the new socket, new pair restart mounted exactly once`;
  } finally {
    if (opened) {
      await ctlCall(opened.page, "clearIntercepts").catch(() => undefined);
      await opened.ctx.close().catch(() => undefined);
    }
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

async function h506(rig: H5Rig, bundle: H5Bundle): Promise<string> {
  const dir = await rig.freshDataDir();
  const backend = await rig.trackBackend(dir);
  const [targetId, neighbourId] = [rig.worldWidgetIds[0]!, rig.worldWidgetIds[1]!];
  let opened: TestPage | undefined;
  try {
    opened = await openTestPage(rig, backend, bundle);
    const { page, key } = opened;
    const initial = await h5State(page);
    rig.assert(
      instOf(initial, targetId).mounts === 1 && instOf(initial, neighbourId).mounts === 1,
      "H5-06: unexpected initial counters",
    );
    let lastCommandAt = 0;
    for (let i = 1; i <= 3; i++) {
      const waitRate = 3_100 - (performance.now() - lastCommandAt);
      if (i > 1 && waitRate > 0) await rig.sleep(waitRate);
      const outcome = await restartCurrent(backend, key, targetId);
      lastCommandAt = performance.now();
      rig.assert(outcome.status === "started", `H5-06 restart ${i} -> ${JSON.stringify(outcome)}`);
      await waitFor(
        rig,
        `H5-06 generation ${i + 1} active in page`,
        async () => {
          const rec = instOf(await h5State(page), targetId);
          return rec.mounts === i + 1 && rec.destroys === i;
        },
        10_000,
      );
      await waitDiag(
        rig,
        backend,
        `H5-06 diagnostics active generation ${i + 1}`,
        (conns) => {
          const rec = conns
            .find((c) => c.key === key)
            ?.widgets.find((w) => w.instanceId === targetId);
          return rec?.state === "active";
        },
        10_000,
      );
      const st = await h5State(page);
      const rec = instOf(st, targetId);
      rig.assert(
        rec.gens.length === i + 1 &&
          rec.gens.slice(0, i).every((g) => g.destroyed && g.signalAbortedAtDestroy === true) &&
          rec.gens[i]!.destroyed === false,
        `H5-06 restart ${i}: previous generations not cleanly destroyed/signalled`,
      );
      // DOM: exactly one runtime wrapper/node for the target instance.
      const dom = await page.evaluate((wid) => {
        const outer = document.querySelector(`[data-instance-id="${wid}"]`);
        const host = outer?.firstElementChild;
        const wrapper = host?.firstElementChild;
        return {
          wrappers: host?.childElementCount ?? -1,
          nodes: document.querySelectorAll(`[data-instance-id="${wid}"]`).length,
          markers:
            wrapper?.shadowRoot?.querySelectorAll(`[data-h5-instance="${wid}"]`).length ?? -1,
        };
      }, targetId);
      rig.assert(
        dom.wrappers === 1 && dom.nodes === 1 && dom.markers === 1,
        `H5-06 restart ${i}: DOM accumulation ${JSON.stringify(dom)}`,
      );
      // Old generation timers are dead: its tick counter must not move.
      // Compare only after teardown: a tick before delivery is legitimate.
      const st2 = await waitH5(
        rig,
        page,
        "H5-06 live generation ticks",
        (s) => instOf(s, targetId).gens[i]!.ticks >= rec.gens[i]!.ticks + 2,
        5000,
      );
      rig.assert(
        rec.gens
          .slice(0, i)
          .every((gen, index) => instOf(st2, targetId).gens[index]!.ticks === gen.ticks),
        `H5-06 restart ${i}: stale generation timer fired`,
      );
      rig.assert(
        instOf(st2, neighbourId).mounts === 1 &&
          instOf(st2, neighbourId).destroys === 0 &&
          instOf(st2, neighbourId).gens[0]!.destroyed === false,
        `H5-06 restart ${i}: neighbour touched`,
      );
    }
    // Leaving the page destroys the last generation; closing the page
    // removes the connection from backend diagnostics entirely.
    backend.built.displayStateService.selectPage(rig.pageIds[0]!);
    await waitFor(
      rig,
      "H5-06 last generation destroyed on page leave",
      async () => {
        const rec = instOf(await h5State(page), targetId);
        return rec.destroys === rec.mounts && rec.gens.every((g) => g.destroyed);
      },
      10_000,
    );
    rig.assertTrackerClean(opened.tracker, "H5-06");
    await opened.ctx.close();
    opened = undefined;
    await waitDiag(
      rig,
      backend,
      "H5-06 connection removed after close",
      (conns) => conns.length === 0,
      15_000,
    );
    return "3 consecutive targeted restarts: mount/destroy counts exact, signals aborted, one DOM node at all times, stale timers frozen, neighbour untouched; page leave destroyed the last generation and closing removed the connection from diagnostics";
  } finally {
    if (opened) await opened.ctx.close().catch(() => undefined);
    await rig.stopBackend(backend).catch(() => undefined);
  }
}

export async function runH5Group(rig: H5Rig): Promise<void> {
  let bundle: H5Bundle | undefined;
  let buildError: string | undefined;
  try {
    bundle = await buildTestBundle(rig);
  } catch (err) {
    buildError = err instanceof Error ? err.message : String(err);
  }
  const managed =
    (name: string, fn: (bundle: H5Bundle) => Promise<string>) => async (): Promise<string> => {
      if (bundle === undefined) throw new Error(`H5 test bundle build failed: ${buildError}`);
      return fn(bundle);
    };
  await rig.scenario("H5-01 targeted restart of healthy stock clocks", () => h501(rig));
  await rig.scenario(
    "H5-02 automatic recovery and budget exhaustion",
    managed("H5-02", (dir) => h502(rig, dir)),
  );
  await rig.scenario(
    "H5-03 manual restart of an exhausted instance",
    managed("H5-03", (dir) => h503(rig, dir)),
  );
  await rig.scenario(
    "H5-04 diagnostics recovery after a dropped message",
    managed("H5-04", (dir) => h504(rig, dir)),
  );
  await rig.scenario(
    "H5-05 page switch and reconnect during a restart command",
    managed("H5-05", (dir) => h505(rig, dir)),
  );
  await rig.scenario(
    "H5-06 cleanup after repeated restarts",
    managed("H5-06", (dir) => h506(rig, dir)),
  );
}
