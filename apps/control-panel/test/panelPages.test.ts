import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  duplicatePage,
  joinSeconds,
  movePage,
  newPage,
  referenceViewport,
  removePage,
  splitSeconds,
  validInterval,
} from "../src/lib/pageOps";
import { randomUuid } from "../src/lib/uuid";
import { clockPreviewText, resolveClockSettings } from "../src/lib/clockPreview";
import { threeWayMerge } from "../src/lib/merge";
import { editAllowed } from "../src/lib/guard";
import { createApp } from "vue";
import PageThumbnail from "../src/components/PageThumbnail.vue";
import { createPanelI18n } from "../src/i18n";
import { loadPanelLocale, storePanelLocale } from "../src/i18n";
import { usePanelStore, type ConfirmedDoc } from "../src/stores/panel";
import type { MiroliConfiguration, PageConfiguration } from "@miroli/shared";

function uuidSeq() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}

function sampleConfig(): MiroliConfiguration {
  return {
    schemaVersion: 2,
    revision: 1,
    device: {
      name: "Кухня",
      language: "ru-RU",
      timeZone: "Europe/Moscow",
      hourFormat: "24",
      dateFormat: "inherit",
    },
    display: { rotation: 0 },
    editor: {
      showGrid: false,
      snapToGrid: false,
      gridSize: 8,
      snapToCenter: true,
      snapToWidgets: true,
      showGuides: true,
    },
    pageRotation: { enabled: false, intervalSeconds: 30 },
    activePageId: "p1",
    pages: [
      {
        id: "p1",
        name: "Главная",
        background: { color: "#000000" },
        autoRotation: { enabled: true, intervalSeconds: null },
        widgets: [
          {
            id: "w1",
            type: "miroli.clock",
            settingsVersion: 1,
            name: "Часы",
            visible: true,
            layouts: {
              landscape: {
                x: 0,
                y: 0,
                width: 800,
                height: 300,
                zIndex: 1,
                locked: false,
                source: "user",
              },
            },
            style: {
              opacity: 1,
              backgroundColor: "transparent",
              borderRadius: 0,
              borderWidth: 0,
              borderColor: "#FFFFFF",
              padding: 0,
              rotation: 0,
            },
            settings: { futureKey: "keep-me", nested: { arr: [1, 2] } },
          },
        ],
      },
    ],
  };
}

describe("pageOps (MC-004B)", () => {
  it("duplicate creates fresh UUIDs and preserves settings/layouts/source/styles verbatim", () => {
    const page = sampleConfig().pages[0]!;
    const copy = duplicatePage(page, "Главная (копия)", uuidSeq());
    expect(copy.id).not.toBe(page.id);
    expect(copy.widgets[0]!.id).not.toBe(page.widgets[0]!.id);
    expect(copy.widgets[0]!.settings).toEqual(page.widgets[0]!.settings);
    expect(copy.widgets[0]!.layouts).toEqual(page.widgets[0]!.layouts);
    expect(copy.widgets[0]!.style).toEqual(page.widgets[0]!.style);
    expect(copy.autoRotation).toEqual(page.autoRotation);
    copy.widgets[0]!.settings.futureKey = "changed";
    expect(page.widgets[0]!.settings.futureKey).toBe("keep-me");
  });

  it("new page is empty with default black background", () => {
    const p = newPage("Новая", uuidSeq());
    expect(p.widgets).toEqual([]);
    expect(p.background.color).toBe("#000000");
    expect(p.autoRotation).toEqual({ enabled: true, intervalSeconds: null });
  });

  it("move and remove guard the last page", () => {
    const pages = sampleConfig().pages;
    expect(removePage(pages, "p1")).toBeNull();
    const seq = uuidSeq();
    const three = [...pages, newPage("B", seq), newPage("C", seq)];
    expect(movePage(three, 0, 2).map((p) => p.name)).toEqual(["B", "C", "Главная"]);
    expect(removePage(three, three[1]!.id)?.length).toBe(2);
  });

  it("interval split/join and 5..86400 bounds", () => {
    expect(splitSeconds(3661)).toEqual({ h: 1, m: 1, s: 1 });
    expect(joinSeconds(1, 1, 1)).toBe(3661);
    expect(joinSeconds(0, 60, 0)).toBeNull();
    expect(validInterval(5)).toBe(true);
    expect(validInterval(86400)).toBe(true);
    expect(validInterval(4)).toBe(false);
    expect(validInterval(86401)).toBe(false);
    expect(validInterval(30.5)).toBe(false);
  });

  it("reference viewport swaps at 90/270 only", () => {
    expect(referenceViewport(0)).toEqual({ width: 1920, height: 1080 });
    expect(referenceViewport(180)).toEqual({ width: 1920, height: 1080 });
    expect(referenceViewport(90)).toEqual({ width: 1080, height: 1920 });
    expect(referenceViewport(270)).toEqual({ width: 1080, height: 1920 });
  });
});

describe("randomUuid without crypto.randomUUID", () => {
  it("returns v4 UUIDs from getRandomValues and never repeats in a sample", () => {
    const original = globalThis.crypto;
    const stub = {
      ...original,
      randomUUID: undefined,
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
        return arr;
      },
    } as unknown as Crypto;
    Object.defineProperty(globalThis, "crypto", { value: stub, configurable: true });
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const id = randomUuid();
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        seen.add(id);
      }
      expect(seen.size).toBe(200);
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: original, configurable: true });
    }
  });
});

describe("clock preview formatting", () => {
  it("uses device language/timezone by default and instance overrides", () => {
    const ms = Date.UTC(2027, 0, 2, 6, 41, 0); // 09:41 Moscow
    const a = clockPreviewText(ms, {}, "ru-RU", "Europe/Moscow");
    expect(a.time).toBe("09:41");
    expect(a.error).toBe(false);
    const b = clockPreviewText(
      ms,
      { useDeviceTimeZone: false, timeZone: "Europe/London" },
      "ru-RU",
      "Europe/Moscow",
    );
    expect(b.time).toBe("06:41");
    const bad = clockPreviewText(
      ms,
      { useDeviceTimeZone: false, timeZone: "No/Such_Zone" },
      "ru-RU",
      "Europe/Moscow",
    );
    expect(bad.error).toBe(true);
  });

  it("invalid stored enum/color values fall back to defaults safely", () => {
    const resolved = resolveClockSettings({
      hourFormat: "banana",
      appearance: "weird",
      timeColor: "url(evil)",
      dateFormat: 42,
    });
    expect(resolved.hourFormat).toBe("24");
    expect(resolved.appearance).toBe("classic");
    expect(resolved.timeColor).toBe("#FFFFFF");
    expect(resolved.dateFormat).toBe("long");
  });
});

describe("PageThumbnail fidelity (F6)", () => {
  async function mountThumb(page: PageConfiguration, config = sampleConfig()) {
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp(PageThumbnail, { page, config, nowMs: Date.UTC(2027, 0, 2, 6, 41) });
    app.use(createPanelI18n("ru"));
    app.mount(root);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return { app, root };
  }
  beforeEach(() => {
    class FakeRO {
      constructor(private cb: (e: Array<{ contentRect: { width: number } }>) => void) {}
      observe() {
        this.cb([{ contentRect: { width: 800 } }]);
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeRO);
  });

  it("missing required-orientation layout is skipped with a warning outside the mirror", async () => {
    const cfg = sampleConfig();
    const page = cfg.pages[0]!;
    // Only portrait layout exists; device rotation 0 needs landscape.
    const layout = page.widgets[0]!.layouts.landscape!;
    page.widgets[0]!.layouts = { portrait: layout };
    const { app, root } = await mountThumb(page, cfg);
    expect(root.querySelector('[data-testid="thumbnail-incomplete"]')).not.toBeNull();
    expect(root.textContent).not.toContain("09:41");
    app.unmount();
    root.remove();
  });

  it("future clock settingsVersion renders as unsupported, neighbours still render", async () => {
    const cfg = sampleConfig();
    const page = cfg.pages[0]!;
    const good = page.widgets[0]!;
    const future = JSON.parse(JSON.stringify(good)) as typeof good;
    future.id = "w2";
    future.settingsVersion = 99;
    future.layouts.landscape = { ...good.layouts.landscape!, x: 900 };
    page.widgets = [good, future];
    const { app, root } = await mountThumb(page, cfg);
    expect(root.textContent).toContain("09:41");
    expect(root.querySelector('[data-testid="thumbnail-incomplete"]')).not.toBeNull();
    app.unmount();
    root.remove();
  });

  it("healthy clock page has no incomplete warning", async () => {
    const cfg = sampleConfig();
    const { app, root } = await mountThumb(cfg.pages[0]!, cfg);
    expect(root.textContent).toContain("09:41");
    expect(root.querySelector('[data-testid="thumbnail-incomplete"]')).toBeNull();
    app.unmount();
    root.remove();
  });
});

describe("panel locale storage", () => {
  it("defaults to ru, stores en, and survives throwing storage in memory mode", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => mem.set(k, v),
    } as unknown as Storage;
    expect(loadPanelLocale(storage)).toBe("ru");
    mem.set("miroli-panel-locale", "en");
    expect(loadPanelLocale(storage)).toBe("en");
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(loadPanelLocale(throwing)).toBe("ru");
    expect(() => storePanelLocale("en")).not.toThrow();
  });
});

describe("panel store save/switch semantics", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function doc(): ConfirmedDoc {
    return { generationId: "g1", revision: 1, configuration: sampleConfig() };
  }
  const json = (body: unknown, status = 200): Response =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

  it("a pages GET must not invalidate an independent document GET", async () => {
    const store = usePanelStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = store.loadDoc(
      async () => {
        await gate;
        return json(doc());
      },
      () => true,
    );
    await store.loadPages(
      async () => json(view("p1")),
      () => true,
    );
    release();
    await pending;
    expect(store.doc?.revision).toBe(1);
    expect(store.currentPageId).toBe("p1");
  });

  function view(id: string) {
    return {
      currentPageId: id,
      startPageId: "p1",
      pages: ["p1", "p2", "p3"].map((key) => ({ id: key, name: key })),
      pageRotation: { enabled: false, intervalSeconds: 30 },
    };
  }

  it("a delayed POST cannot roll back a later page event", async () => {
    const store = usePanelStore();
    store.pageView = view("p1");
    let posts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = store.switchPage(
      async (url) => {
        if (url.endsWith("/pages/current")) return json(view("p3"));
        posts += 1;
        await gate;
        return json({ changed: true, currentPageId: "p2" });
      },
      "next",
      undefined,
      () => true,
    );
    store.applyPageChanged(view("p2"));
    store.applyPageChanged(view("p3"));
    release();
    await pending;
    expect(store.currentPageId).toBe("p3");
    expect(posts).toBe(1);
  });

  it("a pre-save document GET cannot roll back the committed revision", async () => {
    const store = usePanelStore();
    store.doc = doc();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = store.loadDoc(
      async () => {
        await gate;
        return json(doc());
      },
      () => true,
    );
    const committed = doc();
    committed.revision = 2;
    committed.configuration.revision = 2;
    committed.configuration.pages[0]!.name = "Updated";
    await store.save(
      async () => json({ ...committed, status: "saved" }),
      (draft) => {
        draft.pages[0]!.name = "Updated";
      },
      () => true,
    );
    release();
    await pending;
    expect(store.doc?.revision).toBe(2);
    expect(store.doc?.configuration.pages[0]!.name).toBe("Updated");
  });

  it("a pages GET started before an event cannot replace that event", async () => {
    const store = usePanelStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const pending = store.loadPages(
      async () => {
        if (++reads > 1) return json(view("p3"));
        await gate;
        return json(view("p1"));
      },
      () => true,
    );
    store.applyPageChanged(view("p3"));
    release();
    await pending;
    expect(store.currentPageId).toBe("p3");
  });

  it("a delayed PUT response cannot replace a newer confirmed GET", async () => {
    const store = usePanelStore();
    store.doc = doc();
    const committed = doc();
    committed.revision = 2;
    committed.configuration.revision = 2;
    committed.configuration.pages[0]!.name = "Edited";
    const newer = doc();
    newer.revision = 3;
    newer.configuration.revision = 3;
    newer.configuration.pages[0]!.name = "Another edit";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = store.save(
      async (url, init) => {
        if (init?.method !== "PUT") {
          return url.endsWith("/pages/current") ? json(view("p1")) : json(newer);
        }
        await gate;
        return json({ ...committed, status: "saved" });
      },
      (draft) => {
        draft.pages[0]!.name = "Edited";
      },
      () => true,
    );
    await store.loadDoc(
      async () => json(newer),
      () => true,
    );
    release();
    await pending;
    expect(store.doc?.revision).toBe(3);
  });

  it("a cleared session must not start a follow-up configuration read", async () => {
    const store = usePanelStore();
    store.doc = doc();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    let current = true;
    const pending = store.resync(
      async (url) => {
        calls.push(url);
        await gate;
        return json(view("p1"));
      },
      () => current,
      { doc: true },
    );
    current = false;
    store.clearAll();
    const before = calls.length;
    release();
    await pending;
    expect(calls.length).toBe(before);
    expect(store.doc).toBeNull();
  });

  it("saves with the loaded generation/revision pair and adopts the server reply", async () => {
    const store = usePanelStore();
    store.doc = doc();
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("/api/v1/configuration");
      expect(init?.method).toBe("PUT");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.generationId).toBe("g1");
      expect(body.revision).toBe(1);
      const cfg = body.configuration as MiroliConfiguration;
      return json({
        status: "saved",
        generationId: "g1",
        revision: 2,
        configuration: { ...cfg, revision: 2 },
      });
    }) as never;
    const outcome = await store.save(
      fetchFn,
      (d) => {
        d.pages[0]!.name = "Новое";
      },
      () => true,
    );
    expect(outcome).toBe("saved");
    expect(store.doc?.revision).toBe(2);
    expect(store.doc?.configuration.pages[0]!.name).toBe("Новое");
    // Confirmed object was not the edited draft reference.
    expect(store.doc?.configuration.pages[0]!.name).toBe("Новое");
  });

  it("409 conflict does not adopt the draft and marks stale", async () => {
    const store = usePanelStore();
    store.doc = doc();
    const fetchFn = (async () =>
      json({ code: "conflict", generationId: "g1", revision: 9 }, 409)) as never;
    const outcome = await store.save(
      fetchFn,
      (d) => {
        d.pages[0]!.name = "Чужое";
      },
      () => true,
    );
    expect(outcome).toBe("conflict");
    expect(store.doc?.configuration.pages[0]!.name).toBe("Главная");
    expect(store.doc?.revision).toBe(1);
    expect(store.stale).toBe(true);
  });

  it("uncertain PUT re-reads once and never repeats the PUT", async () => {
    const store = usePanelStore();
    store.doc = doc();
    let puts = 0;
    const fetchFn = (async (url: string) => {
      if (url.includes("configuration") && !url.endsWith("/current")) {
        puts += 1;
        if (puts === 1) throw new Error("connection dropped");
        return json(doc());
      }
      return json({});
    }) as never;
    const outcome = await store.save(
      fetchFn,
      (d) => {
        d.pages[0]!.name = "X";
      },
      () => true,
    );
    expect(outcome).toBe("uncertain");
    expect(puts).toBe(2); // one failed PUT + one GET re-read, no second PUT
  });

  it("switch applies server currentPageId; network failure re-reads without repeating POST", async () => {
    const store = usePanelStore();
    store.doc = doc();
    store.pageView = {
      currentPageId: "p1",
      startPageId: "p1",
      pages: [{ id: "p1", name: "Главная" }],
      pageRotation: { enabled: false, intervalSeconds: 30 },
    };
    let posts = 0;
    const okFetch = (async (url: string) => {
      if (url.includes("/pages/next")) {
        posts += 1;
        return json({ changed: true, currentPageId: "p2" });
      }
      return json({});
    }) as never;
    expect(await store.switchPage(okFetch, "next", undefined, () => true)).toBe("saved");
    expect(store.currentPageId).toBe("p2");
    expect(posts).toBe(1);

    posts = 0;
    const failFetch = (async (url: string) => {
      if (url.endsWith("/pages/next")) {
        posts += 1;
        throw new Error("down");
      }
      return json({
        currentPageId: "p2",
        startPageId: "p1",
        pages: [],
        pageRotation: { enabled: false, intervalSeconds: 30 },
      });
    }) as never;
    expect(await store.switchPage(failFetch, "next", undefined, () => true)).toBe("uncertain");
    expect(posts).toBe(1);
  });

  it("stale load responses are discarded via the isCurrent guard", async () => {
    const store = usePanelStore();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const fetchFn = (async () => {
      await gate;
      return json(doc());
    }) as never;
    const pending = store.loadDoc(fetchFn, () => false);
    release!();
    expect(await pending).toBe(false);
    expect(store.doc).toBeNull();
  });

  it("pinned form version mismatch returns conflict without any PUT", async () => {
    const store = usePanelStore();
    store.doc = doc();
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return json({});
    }) as never;
    const outcome = await store.save(
      fetchFn,
      (d) => {
        d.device.name = "Старая форма";
      },
      () => true,
      { generationId: "g1", revision: 99 },
    );
    expect(outcome).toBe("conflict");
    expect(calls).toBe(0);
    expect(store.docStale).toBe(true);
    expect(store.pagesStale).toBe(false);
  });

  it("distinguishes not-committed and write-blocked without repeating PUT", async () => {
    const store = usePanelStore();
    store.doc = doc();
    let calls = 0;
    const nc = (async () => {
      calls += 1;
      return json({ code: "not-committed" }, 503);
    }) as never;
    expect(
      await store.save(
        nc,
        () => undefined,
        () => true,
      ),
    ).toBe("not-committed");
    expect(calls).toBe(1);
    const wb = (async () => json({ code: "write-blocked" }, 409)) as never;
    expect(
      await store.save(
        wb,
        () => undefined,
        () => true,
      ),
    ).toBe("write-blocked");
    const ro = (async () => json({ code: "revision-overflow" }, 409)) as never;
    expect(
      await store.save(
        ro,
        () => undefined,
        () => true,
      ),
    ).toBe("revision-overflow");
  });

  it("page event during a save is kept and doc/pages staleness stay separate", async () => {
    const store = usePanelStore();
    store.doc = doc();
    store.pageView = view("p1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchFn = (async (url: string) => {
      if (url.endsWith("/api/v1/configuration")) {
        await gate;
        const committed = doc();
        committed.revision = 2;
        committed.configuration.revision = 2;
        return json({ ...committed, status: "saved" });
      }
      return json(view("p2"));
    }) as never;
    const pending = store.save(
      fetchFn,
      (d) => {
        d.pages = d.pages.filter((p) => p.id !== "p1");
      },
      () => true,
    );
    store.applyPageChanged(view("p2"));
    store.noteConfigurationChanged("g1", 5);
    expect(store.pagesStale).toBe(false);
    expect(store.docStale).toBe(true);
    release();
    await pending;
    expect(store.currentPageId).toBe("p2");
    expect(store.doc?.revision).toBe(2);
  });

  it("new generation is adopted and never compared by old revision scale", async () => {
    const store = usePanelStore();
    store.doc = { ...doc(), revision: 42 };
    store.noteConfigurationChanged("g2", 1);
    expect(store.docStale).toBe(true);
    const incoming = doc();
    incoming.generationId = "g2";
    incoming.revision = 1;
    const ok = await store.loadDoc((async () => json(incoming)) as never, () => true);
    expect(ok).toBe(true);
    expect(store.doc?.generationId).toBe("g2");
    expect(store.doc?.revision).toBe(1);
    expect(store.docStale).toBe(false);
  });

  it("three-way merge keeps their other-field change and reports same-field conflicts", () => {
    const base = { name: "Старое", timeZone: "Europe/Moscow" };
    const theirs = { name: "Чужое", timeZone: "Europe/London" };
    const oursNameOnly = { name: "Моё", timeZone: "Europe/Moscow" };
    const m1 = threeWayMerge(base, theirs, oursNameOnly);
    expect(m1.merged).toEqual({ name: "Моё", timeZone: "Europe/London" });
    expect(m1.conflicts.map((c) => c.path)).toEqual(["name"]);
    const oursBoth = { name: "Моё", timeZone: "UTC" };
    const m2 = threeWayMerge(base, theirs, oursBoth);
    expect(m2.conflicts.map((c) => c.path).sort()).toEqual(["name", "timeZone"]);
    expect(m2.conflicts.find((c) => c.path === "timeZone")?.theirs).toBe("Europe/London");
  });

  it("edit guard requires role, connection, settled access, idle and writable state", () => {
    const ok = {
      canEditRole: true,
      connected: true,
      accessPending: false,
      saving: false,
      writeBlocked: false,
    };
    expect(editAllowed(ok)).toBe(true);
    expect(editAllowed({ ...ok, connected: false })).toBe(false);
    expect(editAllowed({ ...ok, accessPending: true })).toBe(false);
    expect(editAllowed({ ...ok, saving: true })).toBe(false);
    expect(editAllowed({ ...ok, writeBlocked: true })).toBe(false);
    expect(editAllowed({ ...ok, canEditRole: false })).toBe(false);
  });

  it("failed document re-read does not clear docStale", async () => {
    const store = usePanelStore();
    store.doc = doc();
    store.docStale = true;
    const ok = await store.loadDoc((async () => json({ code: "x" }, 503)) as never, () => true);
    expect(ok).toBe(false);
    expect(store.docStale).toBe(true);
    expect(store.doc?.revision).toBe(1);
  });

  it("generation change during a delayed PUT keeps the newer generation document", async () => {
    const store = usePanelStore();
    store.doc = doc();
    const gen2 = doc();
    gen2.generationId = "g2";
    gen2.revision = 1;
    gen2.configuration.revision = 1;
    gen2.configuration.pages[0]!.name = "Новое поколение";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const committed = doc();
    committed.revision = 2;
    committed.configuration.revision = 2;
    const pending = store.save(
      async (url, init) => {
        if (init?.method !== "PUT") {
          return url.endsWith("/pages/current") ? json(view("p1")) : json(gen2);
        }
        await gate;
        return json({ ...committed, status: "saved" });
      },
      () => undefined,
      () => true,
    );
    await store.loadDoc((async () => json(gen2)) as never, () => true);
    release();
    await pending;
    expect(store.doc?.generationId).toBe("g2");
    expect(store.doc?.configuration.pages[0]!.name).toBe("Новое поколение");
  });

  it("reverse order: POST result applied, then a later page event wins", async () => {
    const store = usePanelStore();
    store.pageView = view("p1");
    const fetchFn = (async (url: string) => {
      if (url.endsWith("/pages/next")) return json({ changed: true, currentPageId: "p2" });
      return json(view("p2"));
    }) as never;
    expect(await store.switchPage(fetchFn, "next", undefined, () => true)).toBe("saved");
    expect(store.currentPageId).toBe("p2");
    store.applyPageChanged(view("p3"));
    expect(store.currentPageId).toBe("p3");
  });
});
