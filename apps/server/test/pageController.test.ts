import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MiroliConfiguration } from "@miroli/shared";
import {
  ConfigurationManager,
  ConfigurationStorage,
  createDefaultConfiguration,
  PRIMARY_FILE_NAME,
} from "../src/configuration/index.js";
import {
  createDisplayStateService,
  createPageController,
  type PageController,
} from "../src/display/index.js";

/** Deterministic timer wheel: callbacks fire only when tick() reaches them. */
class FakeClock {
  now = 0;
  readonly #timers = new Map<number, { due: number; cb: () => void; cancelled: boolean }>();
  #nextId = 1;

  setTimer = (cb: () => void, delayMs: number): unknown => {
    const id = this.#nextId++;
    this.#timers.set(id, { due: this.now + delayMs, cb, cancelled: false });
    return id;
  };

  clearTimer = (handle: unknown): void => {
    const timer = this.#timers.get(handle as number);
    if (timer) timer.cancelled = true;
  };

  pendingCallbacks(): Array<() => void> {
    return [...this.#timers.values()].filter((t) => !t.cancelled).map((t) => t.cb);
  }

  tick(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      let earliest: { id: number; due: number; cb: () => void } | undefined;
      for (const [id, timer] of this.#timers) {
        if (timer.cancelled || timer.due > until) continue;
        if (earliest === undefined || timer.due < earliest.due) {
          earliest = { id, due: timer.due, cb: timer.cb };
        }
      }
      if (earliest === undefined) break;
      this.now = earliest.due;
      this.#timers.delete(earliest.id);
      earliest.cb();
    }
    this.now = until;
  }
}

const PAGE_A = "10000000-0000-4000-8000-000000000001";
const PAGE_B = "10000000-0000-4000-8000-000000000002";
const PAGE_C = "10000000-0000-4000-8000-000000000003";

function threePageConfig(): MiroliConfiguration {
  const config = createDefaultConfiguration({
    timeZone: "UTC",
    uuid: (() => {
      const ids = [PAGE_A, "90000000-0000-4000-8000-000000000099"];
      let i = 0;
      return () => ids[i++]!;
    })(),
  });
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

interface Harness {
  manager: ConfigurationManager;
  controller: PageController;
  clock: FakeClock;
  config: MiroliConfiguration;
  save: (mutate: (doc: MiroliConfiguration) => void) => Promise<void>;
  dispose: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function harness(mutate?: (doc: MiroliConfiguration) => void): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-mc004a-pages-"));
  const config = threePageConfig();
  mutate?.(config);
  await writeFile(join(dir, PRIMARY_FILE_NAME), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const manager = new ConfigurationManager(new ConfigurationStorage(dir));
  await manager.load({ allowInitialization: false });
  const display = createDisplayStateService(manager);
  const clock = new FakeClock();
  const controller = createPageController(manager, display, {
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const dispose = async (): Promise<void> => {
    controller.destroy();
    display.destroy();
    await rm(dir, { recursive: true, force: true });
  };
  cleanups.push(dispose);
  const save = async (mutateDoc: (doc: MiroliConfiguration) => void): Promise<void> => {
    const snapshot = manager.getSnapshot();
    if (snapshot.status !== "ready") throw new Error("expected ready");
    const candidate = structuredClone(snapshot.configuration);
    mutateDoc(candidate);
    const result = await manager.save({ expected: { ...snapshot.version }, candidate });
    if (result.status !== "saved" && result.status !== "unchanged") {
      throw new Error(`save failed: ${result.status}`);
    }
  };
  return { manager, controller, clock, config, save, dispose };
}

describe("PageController switching (MC-004A)", () => {
  it("next/previous cycle through pages in array order; select is idempotent-safe", async () => {
    const { controller, manager } = await harness();
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    expect(controller.next()).toBe("changed");
    expect(controller.getView()?.currentPageId).toBe(PAGE_B);
    expect(controller.next()).toBe("changed");
    expect(controller.getView()?.currentPageId).toBe(PAGE_C);
    expect(controller.next()).toBe("changed");
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    expect(controller.previous()).toBe("changed");
    expect(controller.getView()?.currentPageId).toBe(PAGE_C);
    expect(controller.select(PAGE_C)).toBe("unchanged");
    expect(controller.select("99999999-9999-4999-8999-999999999999")).toBe("not-found");
    expect(controller.getView()?.currentPageId).toBe(PAGE_C);
    // Switching never writes configuration or bumps revision.
    expect(manager.getSnapshot()).toMatchObject({
      status: "ready",
      configuration: { revision: 1 },
    });
  });

  it("a single page reports unchanged without new display sequences", async () => {
    const { controller } = await harness((doc) => {
      doc.pages = [doc.pages[0]!];
    });
    expect(controller.next()).toBe("unchanged");
    expect(controller.previous()).toBe("unchanged");
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
  });

  it("config deletion of the current page falls back to the start page; start change alone does not switch", async () => {
    const { controller, save } = await harness();
    controller.select(PAGE_B);
    await save((doc) => {
      doc.pages = doc.pages.filter((p) => p.id !== PAGE_B);
    });
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    await save((doc) => {
      doc.activePageId = PAGE_C;
    });
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    expect(controller.getView()?.startPageId).toBe(PAGE_C);
  });

  it("notifies subscribers only on actual minimal-view changes", async () => {
    const { controller } = await harness();
    const seen: string[] = [];
    const unsubscribe = controller.subscribe((view) => seen.push(view.currentPageId));
    controller.select(PAGE_A); // unchanged -> no notification
    controller.next();
    controller.select(PAGE_B); // unchanged -> no notification
    unsubscribe();
    controller.next();
    expect(seen).toEqual([PAGE_B]);
  });
});

describe("PageController auto-rotation timer (MC-004A)", () => {
  const enabled = (doc: MiroliConfiguration): void => {
    doc.pageRotation = { enabled: true, intervalSeconds: 5 };
  };

  it("is off by default and cycles with the global interval when enabled", async () => {
    const off = await harness();
    off.clock.tick(60_000);
    expect(off.controller.getView()?.currentPageId).toBe(PAGE_A);

    const on = await harness(enabled);
    on.clock.tick(4_999);
    expect(on.controller.getView()?.currentPageId).toBe(PAGE_A);
    on.clock.tick(1);
    expect(on.controller.getView()?.currentPageId).toBe(PAGE_B);
    on.clock.tick(5_000);
    expect(on.controller.getView()?.currentPageId).toBe(PAGE_C);
    on.clock.tick(5_000);
    expect(on.controller.getView()?.currentPageId).toBe(PAGE_A);
  });

  it("honors per-page intervals and skips excluded pages", async () => {
    const { controller, clock } = await harness((doc) => {
      enabled(doc);
      doc.pages[0]!.autoRotation = { enabled: true, intervalSeconds: 7 };
      doc.pages[1]!.autoRotation = { enabled: false, intervalSeconds: null };
    });
    clock.tick(5_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    clock.tick(2_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_C); // B excluded
  });

  it("manually selected excluded page leaves after the global interval to the next participating page", async () => {
    const { controller, clock } = await harness((doc) => {
      enabled(doc);
      doc.pages[1]!.autoRotation = { enabled: false, intervalSeconds: null };
    });
    expect(controller.select(PAGE_B)).toBe("changed");
    clock.tick(4_999);
    expect(controller.getView()?.currentPageId).toBe(PAGE_B);
    clock.tick(1);
    expect(controller.getView()?.currentPageId).toBe(PAGE_C);
  });

  it("does not run with fewer than two participating pages", async () => {
    const { controller, clock } = await harness((doc) => {
      enabled(doc);
      doc.pages[1]!.autoRotation.enabled = false;
      doc.pages[2]!.autoRotation.enabled = false;
    });
    clock.tick(120_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    expect(clock.pendingCallbacks()).toHaveLength(0);
  });

  it("manual switching restarts the countdown", async () => {
    const { controller, clock } = await harness(enabled);
    clock.tick(4_000);
    controller.next();
    expect(controller.getView()?.currentPageId).toBe(PAGE_B);
    clock.tick(4_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_B);
    clock.tick(1_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_C);
  });

  it("recomputes predictably when configuration changes mid-countdown", async () => {
    const { controller, clock, save } = await harness(enabled);
    clock.tick(4_000);
    await save((doc) => {
      doc.pageRotation.intervalSeconds = 9;
    });
    clock.tick(5_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    clock.tick(4_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_B);
  });

  it("suspend/resume and stale callbacks after destroy are inert", async () => {
    const { controller, clock } = await harness(enabled);
    controller.suspendAutoRotation();
    clock.tick(60_000);
    expect(controller.getView()?.currentPageId).toBe(PAGE_A);
    controller.resumeAutoRotation();
    const stale = clock.pendingCallbacks();
    expect(stale).toHaveLength(1);
    controller.destroy();
    for (const cb of stale) cb();
    clock.tick(60_000);
    // Destroyed controller exposes no view; the display must not have moved.
    expect(controller.getView()).toBeUndefined();
    expect(clock.pendingCallbacks()).toHaveLength(0);
  });
});
