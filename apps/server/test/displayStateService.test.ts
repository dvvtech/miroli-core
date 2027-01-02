import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseDisplayState,
  type DisplayState,
  type MiroliConfiguration,
  type PageConfiguration,
} from "@miroli/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ConfigurationManager,
  ConfigurationStorage,
  createDefaultConfiguration,
  DEFAULT_WIDGET_STYLE,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
  type ReadySnapshot,
} from "../src/configuration/index.js";
import { createDisplayStateService, type DisplayStateService } from "../src/display/index.js";

const PAGE_A = "83bf1634-35fe-4fd7-9523-65b0617d0186";
const PAGE_B = "83bf1634-35fe-4fd7-9523-65b0617d0187";
const W1 = "c07ad522-7a8a-4043-829d-e40c4e6d2234";

let dir: string, primary: string, backup: string;
let storage: ConfigurationStorage, manager: ConfigurationManager;
let services: DisplayStateService[] = [];

function pageA(): PageConfiguration {
  return {
    id: PAGE_A,
    name: "A",
    background: { color: "#000000" },

    autoRotation: { enabled: true, intervalSeconds: null },

    widgets: [
      {
        id: W1,
        type: "miroli.clock",
        settingsVersion: 1,
        name: "Clock",
        visible: true,
        layouts: {
          landscape: {
            x: 0,
            y: 0,
            width: 400,
            height: 150,
            zIndex: 0,
            locked: false,
            source: "user",
          },
        },
        style: { ...DEFAULT_WIDGET_STYLE },
        settings: { showSeconds: true, cityName: "Москва" },
      },
    ],
  };
}

function pageB(): PageConfiguration {
  return {
    id: PAGE_B,
    name: "B",
    background: { color: "#111111" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets: [],
  };
}

function baseConfig(revision = 8): MiroliConfiguration {
  const config = createDefaultConfiguration({ timeZone: "Europe/Moscow", uuid: () => PAGE_A });
  config.revision = revision;
  config.device.language = "ru-RU";
  config.activePageId = PAGE_A;
  config.pages = [pageA(), pageB()];
  return config;
}

async function writeConfig(config: MiroliConfiguration): Promise<void> {
  await writeFile(primary, JSON.stringify(config));
}

function ready(snapshot = manager.getSnapshot()): ReadySnapshot {
  if (snapshot.status !== "ready") throw new Error("expected ready manager snapshot");
  return snapshot;
}

async function start(config = baseConfig()): Promise<ReadySnapshot> {
  await writeConfig(config);
  storage = new ConfigurationStorage(dir);
  manager = new ConfigurationManager(storage);
  return ready(await manager.load());
}

function makeService(): DisplayStateService {
  const service = createDisplayStateService(manager);
  services.push(service);
  return service;
}

function edit(mutator: (config: MiroliConfiguration) => void) {
  const snapshot = ready();
  const candidate = structuredClone(snapshot.configuration);
  mutator(candidate);
  return { expected: { ...snapshot.version }, candidate };
}

function assertValid(state: DisplayState): void {
  const parsed = parseDisplayState(state);
  expect(parsed.success).toBe(true);
  if (parsed.success) expect(parsed.value).toEqual(state);
}

async function filePair(): Promise<[Buffer, Buffer | undefined, string[]]> {
  const read = async (path: string) =>
    readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  return [
    await read(primary).then((b) => b ?? Buffer.alloc(0)),
    await read(backup),
    await readdir(dir),
  ];
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "miroli-display-"));
  primary = join(dir, PRIMARY_FILE_NAME);
  backup = join(dir, BACKUP_FILE_NAME);
  services = [];
});

afterEach(async () => {
  for (const service of services) service.destroy();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("rejects creation before the first load and starts distinct streams", async () => {
  storage = new ConfigurationStorage(dir);
  manager = new ConfigurationManager(storage);
  expect(() => createDisplayStateService(manager)).toThrowError(/first load/);
  expect(manager.getSnapshot()).toEqual({ status: "uninitialized" });
  expect(await readdir(dir)).toEqual([]);

  const empty = createDefaultConfiguration({ timeZone: "UTC", uuid: () => PAGE_A });
  empty.pages[0]!.widgets = [];
  await start(empty);
  const first = makeService();
  const second = makeService();
  const a = first.getSnapshot();
  const b = second.getSnapshot();
  expect(a.status).toBe("ready");
  if (a.status === "ready") expect(a.page.widgets).toEqual([]);
  expect(a.sequence).toBe(1);
  expect(b.sequence).toBe(1);
  if (a.status === "ready" && b.status === "ready") {
    expect(a.streamId).not.toBe(b.streamId);
  }
  assertValid(a);
  assertValid(b);
});

it("starts in recovery, then recovers through an explicit load", async () => {
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  storage = new ConfigurationStorage(dir);
  manager = new ConfigurationManager(storage);
  await manager.load();
  const service = makeService();
  const initial = service.getSnapshot();
  expect(initial).toEqual({ status: "recovery", streamId: initial.streamId, sequence: 1 });
  expect(Object.keys(initial).sort()).toEqual(["sequence", "status", "streamId"]);
  assertValid(initial);

  const events: DisplayState[] = [];
  service.subscribe((s) => events.push(s));
  await writeConfig(baseConfig());
  await manager.load();
  expect(events).toHaveLength(1);
  const next = events[0] as DisplayState;
  expect(next).toMatchObject({ status: "ready", sequence: 2, revision: 8 });
  if (next.status === "ready") expect(next.page.id).toBe(PAGE_A);
});

it("follows the control sequence exactly once per change", async () => {
  await start(baseConfig(8));
  const service = makeService();
  const initial = service.getSnapshot();
  expect(initial).toMatchObject({ status: "ready", sequence: 1, revision: 8 });
  if (initial.status === "ready") expect(initial.page.id).toBe(PAGE_A);

  const events: DisplayState[] = [];
  const versions: number[] = [];
  const cachedDuringDelivery: DisplayState[] = [];
  service.subscribe((s) => {
    events.push(s);
    // The new state must already be visible inside the handler.
    cachedDuringDelivery.push(service.getSnapshot());
  });
  manager.subscribe((v) => versions.push(v.revision));

  const beforeFiles = await filePair();
  const beforeVersion = ready().version;
  expect(service.selectPage(PAGE_B)).toBe("changed");
  expect(service.selectPage(PAGE_B)).toBe("unchanged");
  expect(service.selectPage("83bf1634-35fe-4fd7-9523-65b0617d0188")).toBe("not-found");
  expect(service.getSnapshot()).toMatchObject({ sequence: 2, revision: 8 });
  if (service.getSnapshot().status === "ready") {
    expect(service.getSnapshot()).toMatchObject({ page: { id: PAGE_B } });
  }
  expect(events).toHaveLength(1);
  expect(await filePair()).toEqual(beforeFiles);
  expect(ready().version).toEqual(beforeVersion);

  expect(service.selectPage(PAGE_A)).toBe("changed");
  expect(service.selectPage(PAGE_B)).toBe("changed");

  // Saving an edit of inactive A while B is shown: one event, revision 9.
  const saved = await manager.save(
    edit((c) => {
      const a = c.pages.find((p) => p.id === PAGE_A);
      if (!a) throw new Error("page A missing");
      a.background.color = "#222222";
    }),
  );
  expect(saved.status).toBe("saved");
  expect(versions).toEqual([9]);
  const afterSave = service.getSnapshot();
  expect(afterSave).toMatchObject({ status: "ready", sequence: 5, revision: 9 });
  if (afterSave.status === "ready") expect(afterSave.page.id).toBe(PAGE_B);
  const eventsAfterSave = events.length;

  // Reloading the same document changes generationId only: no event.
  const generationBefore = ready().version.generationId;
  await manager.load();
  expect(ready().version.generationId).not.toBe(generationBefore);
  expect(events).toHaveLength(eventsAfterSave);
  expect(service.getSnapshot().sequence).toBe(5);

  // ready -> recovery -> recovery (no duplicate) -> ready with lower revision.
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  await manager.load();
  expect(service.getSnapshot()).toMatchObject({ status: "recovery", sequence: 6 });
  expect(events).toHaveLength(eventsAfterSave + 1);
  await manager.load();
  expect(service.getSnapshot().sequence).toBe(6);
  expect(events).toHaveLength(eventsAfterSave + 1);
  await writeConfig(baseConfig(8));
  await manager.load();
  const restored = service.getSnapshot();
  expect(restored).toMatchObject({ status: "ready", sequence: 7, revision: 8 });
  if (restored.status === "ready") expect(restored.page.id).toBe(PAGE_B);
  expect(restored.sequence).toBe((initial.sequence as number) + 6);
  expect(cachedDuringDelivery).toEqual(events);
  for (const event of events) assertValid(event);
});

it("keeps the shown page across reorder, start-page change and deletion", async () => {
  await start();
  const service = makeService();
  expect(service.selectPage(PAGE_B)).toBe("changed");
  const result = await manager.save(
    edit((c) => {
      c.pages.reverse();
      c.activePageId = PAGE_A;
      const a = c.pages.find((p) => p.id === PAGE_A);
      if (!a) throw new Error("page A missing");
      a.background.color = "#333333";
    }),
  );
  expect(result.status).toBe("saved");
  let state = service.getSnapshot();
  if (state.status === "ready") expect(state.page.id).toBe(PAGE_B);
  else throw new Error("expected ready");

  expect(service.selectPage(PAGE_A)).toBe("changed");
  state = service.getSnapshot();
  if (state.status === "ready") expect(state.page.background.color).toBe("#333333");
  else throw new Error("expected ready");

  // Delete the shown page: fall back to the document start page.
  expect(service.selectPage(PAGE_B)).toBe("changed");
  const deleted = await manager.save(
    edit((c) => {
      c.pages = c.pages.filter((p) => p.id !== PAGE_B);
      c.activePageId = PAGE_A;
    }),
  );
  expect(deleted.status).toBe("saved");
  state = service.getSnapshot();
  if (state.status === "ready") expect(state.page.id).toBe(PAGE_A);
  else throw new Error("expected ready");

  // Re-adding B must not jump back.
  const readded = await manager.save(
    edit((c) => {
      c.pages.push(pageB());
    }),
  );
  expect(readded.status).toBe("saved");
  state = service.getSnapshot();
  if (state.status === "ready") expect(state.page.id).toBe(PAGE_A);
  else throw new Error("expected ready");
});

it("publishes nothing for unchanged, conflict, invalid, busy and not-committed saves", async () => {
  await start();
  const service = makeService();
  const events: DisplayState[] = [];
  service.subscribe((s) => events.push(s));
  const versionEvents: number[] = [];
  manager.subscribe((v) => versions_push(v.revision));
  function versions_push(revision: number) {
    versionEvents.push(revision);
  }

  const snapshot = ready();
  expect(
    (
      await manager.save({
        expected: { ...snapshot.version },
        candidate: structuredClone(snapshot.configuration),
      })
    ).status,
  ).toBe("unchanged");
  expect(
    (
      await manager.save({
        expected: { ...snapshot.version, generationId: "stale" },
        candidate: {
          ...structuredClone(snapshot.configuration),
          revision: snapshot.configuration.revision,
        },
      })
    ).status,
  ).toBe("conflict");
  expect(
    (
      await manager.save(
        edit((c) => {
          (c as unknown as Record<string, unknown>).bogus = "SECRET";
        }),
      )
    ).status,
  ).toBe("invalid");

  vi.spyOn(storage, "replace").mockResolvedValueOnce({ status: "busy" });
  expect(
    (
      await manager.save(
        edit((c) => {
          c.device.name = "Busy";
        }),
      )
    ).status,
  ).toBe("busy");
  vi.spyOn(storage, "replace").mockResolvedValueOnce({
    status: "not-committed",
    stage: "publish-backup",
    role: "backup",
    message: "SECRET",
  });
  const notCommitted = await manager.save(
    edit((c) => {
      c.device.name = "NC";
    }),
  );
  expect(notCommitted.status).toBe("not-committed");
  expect(JSON.stringify(notCommitted)).not.toContain("SECRET");

  expect(events).toEqual([]);
  expect(versionEvents).toEqual([]);
  expect(service.getSnapshot().sequence).toBe(1);
  expect(
    (
      await manager.save(
        edit((c) => {
          c.device.name = "Saved";
        }),
      )
    ).status,
  ).toBe("saved");
  expect(events).toHaveLength(1);
  expect(versionEvents).toEqual([9]);
});

it.each([
  ["replace-threw", "throw"],
  ["commit-uncertain result", "result"],
] as const)("publishes recovery before diagnostic reads (%s)", async (_name, mode) => {
  await start();
  const service = makeService();
  const events: DisplayState[] = [];
  let openRecovery!: () => void;
  const recoverySeen = new Promise<void>((resolve) => {
    openRecovery = resolve;
  });
  service.subscribe((s) => {
    events.push(s);
    if (s.status === "recovery") openRecovery();
  });

  let openRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    openRead = resolve;
  });
  const originalRead = storage.readPrimary.bind(storage);
  vi.spyOn(storage, "readPrimary").mockImplementationOnce(async () => {
    await readGate;
    return originalRead();
  });
  if (mode === "throw") {
    vi.spyOn(storage, "replace").mockRejectedValueOnce(new Error("SECRET"));
  } else {
    vi.spyOn(storage, "replace").mockResolvedValueOnce({
      status: "commit-uncertain",
      stage: "publish-primary",
      role: "primary",
      message: "SECRET",
    });
  }

  const pending = manager.save(
    edit((c) => {
      c.device.name = "Uncertain";
    }),
  );
  await recoverySeen;
  // Recovery is visible and published while diagnostics are still gated.
  expect(service.getSnapshot()).toMatchObject({ status: "recovery", sequence: 2 });
  expect(events).toHaveLength(1);
  expect(JSON.stringify(service.getSnapshot())).not.toContain("SECRET");
  expect(service.selectPage(PAGE_B)).toBe("not-ready");
  expect(service.getSnapshot().sequence).toBe(2);

  openRead();
  const result = await pending;
  expect(result.status).toBe("commit-uncertain");
  expect(events).toHaveLength(1);
  expect(service.getSnapshot().sequence).toBe(2);

  await manager.load();
  expect(service.getSnapshot()).toMatchObject({ status: "ready", sequence: 3 });
  expect(events).toHaveLength(2);
});

it("uses the retained page after recovery only while it exists", async () => {
  await start();
  const service = makeService();
  expect(service.selectPage(PAGE_B)).toBe("changed");
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  await manager.load();
  expect(service.getSnapshot().status).toBe("recovery");

  // Restored document without B: the start page wins.
  const withoutB = baseConfig(3);
  withoutB.pages = [pageA()];
  withoutB.activePageId = PAGE_A;
  await writeConfig(withoutB);
  await manager.load();
  const state = service.getSnapshot();
  expect(state).toMatchObject({ status: "ready", revision: 3 });
  if (state.status === "ready") expect(state.page.id).toBe(PAGE_A);
});

it("does not spend a sequence on recovery with a different internal code", async () => {
  await start();
  const service = makeService();
  const events: DisplayState[] = [];
  service.subscribe((s) => events.push(s));
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  await manager.load();
  expect(service.getSnapshot()).toMatchObject({ status: "recovery", sequence: 2 });
  await rm(primary);
  await rm(backup);
  await manager.load();
  expect(manager.getSnapshot()).toMatchObject({ code: "initialization-not-allowed" });
  expect(service.getSnapshot().sequence).toBe(2);
  expect(events).toHaveLength(1);
});

it("isolates listeners: mutation, throws, rejected promises, reentry, unsubscribe", async () => {
  await start();
  const service = makeService();
  const seenBySecond: DisplayState[] = [];
  const reentrantSelections: string[] = [];
  service.subscribe((s) => {
    // Mutating the received copy must not leak anywhere.
    if (s.status === "ready") {
      s.page.id = PAGE_A;
      s.sequence = 999;
    }
    throw new Error("listener failure");
  });
  service.subscribe(async () => {
    throw new Error("async listener failure");
  });
  const unsubscribeSecond = service.subscribe((s) => {
    seenBySecond.push(s);
    if (s.sequence === 2 && s.status === "ready" && s.page.id === PAGE_B) {
      reentrantSelections.push(service.selectPage(PAGE_A));
    }
  });

  // The throwing listeners do not block the operation or other listeners.
  expect(service.selectPage(PAGE_B)).toBe("changed");
  expect(reentrantSelections).toEqual(["changed"]);
  expect(seenBySecond.map((s) => s.sequence)).toEqual([2, 3]);
  const pages = seenBySecond.map((s) => (s.status === "ready" ? s.page.id : s.status));
  expect(pages).toEqual([PAGE_B, PAGE_A]);
  // Cache is untouched by the mutating first listener.
  expect(service.getSnapshot()).toMatchObject({ sequence: 3 });
  if (service.getSnapshot().status === "ready") {
    expect(service.getSnapshot()).toMatchObject({ page: { id: PAGE_A } });
  }

  unsubscribeSecond();
  unsubscribeSecond();
  expect(
    (
      await manager.save(
        edit((c) => {
          c.device.name = "After";
        }),
      )
    ).status,
  ).toBe("saved");
  expect(seenBySecond).toHaveLength(2);
  // Let the rejected-promise listener settle; the harness fails on
  // unhandled rejections, so reaching the end proves isolation.
  await Promise.resolve();
  await Promise.resolve();
});

it("only delivers newer changes to a listener joining while events are queued", async () => {
  await start();
  const service = makeService();
  const existing: number[] = [];
  const joined: number[] = [];
  service.subscribe((state) => {
    existing.push(state.sequence);
    if (state.sequence !== 2) return;
    service.selectPage(PAGE_A);
    service.selectPage(PAGE_B);
    // The initial snapshot already includes both queued changes.
    service.subscribe((next) => joined.push(next.sequence));
    joined.push(service.getSnapshot().sequence);
    // A later change in the same drain must still be delivered.
    service.selectPage(PAGE_A);
  });

  service.selectPage(PAGE_B);
  expect(existing).toEqual([2, 3, 4, 5]);
  expect(joined).toEqual([4, 5]);
});

it("does not deliver an in-flight event to a replacement subscription", async () => {
  await start();
  const service = makeService();
  const seen: number[] = [];
  const listener = (state: DisplayState) => seen.push(state.sequence);
  service.subscribe((state) => {
    if (state.sequence !== 2) return;
    unsubscribe();
    service.subscribe(listener);
  });
  const unsubscribe = service.subscribe(listener);

  service.selectPage(PAGE_B);
  unsubscribe();
  service.selectPage(PAGE_A);
  expect(seen).toEqual([3]);
});

it("selects and projects a page from one manager snapshot", async () => {
  await start();
  const service = makeService();
  const read = vi.spyOn(manager, "getSnapshot");
  expect(service.selectPage(PAGE_B)).toBe("changed");
  expect(read).toHaveBeenCalledTimes(1);
  expect(service.getSnapshot()).toMatchObject({ sequence: 2, page: { id: PAGE_B } });
});

it("returns independent cached copies without re-reading the manager", async () => {
  await start();
  const service = makeService();
  const spy = vi.spyOn(manager, "getSnapshot");
  const a = service.getSnapshot();
  const b = service.getSnapshot();
  expect(spy).not.toHaveBeenCalled();
  expect(a).toEqual(b);
  expect(a).not.toBe(b);
  if (a.status === "ready") a.page.background.color = "#FF0000";
  const c = service.getSnapshot();
  if (c.status === "ready") expect(c.page.background.color).toBe("#000000");
});

it("destroy is idempotent, stops events and selection, but not the manager", async () => {
  await start();
  const service = makeService();
  const events: DisplayState[] = [];
  service.subscribe((s) => events.push(s));
  expect(service.selectPage(PAGE_B)).toBe("changed");
  expect(events).toHaveLength(1);

  service.destroy();
  service.destroy();
  expect(service.selectPage(PAGE_A)).toBe("not-ready");
  const late: DisplayState[] = [];
  const unsubscribeLate = service.subscribe((s) => late.push(s));
  unsubscribeLate();

  expect(
    (
      await manager.save(
        edit((c) => {
          c.device.name = "Later";
        }),
      )
    ).status,
  ).toBe("saved");
  await manager.load();
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  await manager.load();
  expect(manager.getSnapshot().status).toBe("recovery");
  expect(events).toHaveLength(1);
  expect(late).toEqual([]);
  // Last cached snapshot remains readable, unchanged since destroy.
  expect(service.getSnapshot()).toMatchObject({ sequence: 2 });
});
