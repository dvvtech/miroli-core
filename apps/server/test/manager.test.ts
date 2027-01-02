import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ConfigurationManager,
  ConfigurationStorage,
  createDefaultConfiguration,
  defaultConfigurationFileSystem as fs,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
  DEFAULT_WIDGET_STYLE,
  type ConfigurationSnapshot,
  type ReadySnapshot,
  type ConfigurationFileSystem,
} from "../src/configuration/index.js";

let dir: string,
  primary: string,
  backup: string,
  storage: ConfigurationStorage,
  manager: ConfigurationManager;
function setup(overrides: Partial<ConfigurationFileSystem> = {}) {
  storage = new ConfigurationStorage(dir, { fileSystem: { ...fs, ...overrides } });
  manager = new ConfigurationManager(storage);
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "miroli-manager-"));
  primary = join(dir, PRIMARY_FILE_NAME);
  backup = join(dir, BACKUP_FILE_NAME);
  setup();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ready(snapshot: ConfigurationSnapshot): ReadySnapshot {
  if (snapshot.status !== "ready") throw Error("expected ready");
  return snapshot;
}
async function start() {
  return ready(await manager.load({ allowInitialization: true }));
}
function edit(snapshot: ReadySnapshot, name = "Updated") {
  const candidate = structuredClone(snapshot.configuration);
  candidate.device.name = name;
  return { expected: { ...snapshot.version }, candidate };
}
function pair() {
  return Promise.all([readFile(primary), readFile(backup)]);
}
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

it("does no implicit initialization and renews generations across restarts", async () => {
  expect(manager.getSnapshot()).toEqual({ status: "uninitialized" });
  expect(
    (
      await manager.save({
        expected: { generationId: "x", revision: 1 },
        candidate: createDefaultConfiguration(),
      })
    ).status,
  ).toBe("not-ready");
  expect(await readdir(dir)).toEqual([]);
  const first = await start();
  setup();
  const second = ready(await manager.load());
  expect(second.configuration).toEqual(first.configuration);
  expect(second.version.generationId).not.toBe(first.version.generationId);
  await start();
  await rm(primary);
  expect(await manager.load()).toMatchObject({
    status: "recovery",
    code: "initialization-not-allowed",
  });
  expect(await readdir(dir)).toEqual([]);
});

it("initializes with a clock widget, and a deleted clock stays deleted after save and reload", async () => {
  const first = await start();
  expect(first.configuration.pages[0]?.widgets).toHaveLength(1);
  expect(first.configuration.pages[0]?.widgets[0]?.type).toBe("miroli.clock");

  // Simulate the user deleting the clock: save the page without any widget.
  const candidate = structuredClone(first.configuration);
  candidate.pages[0]!.widgets = [];
  expect(await manager.save({ expected: { ...first.version }, candidate })).toMatchObject({
    status: "saved",
  });

  setup();
  const reloaded = ready(await manager.load());
  expect(reloaded.configuration.pages[0]?.widgets).toEqual([]);
  expect(reloaded.configuration.revision).toBe(first.configuration.revision + 1);
});

it("invalidates old snapshots on failed reload and permits explicit repair", async () => {
  const first = await start();
  await writeFile(primary, "broken");
  await writeFile(backup, "bad");
  expect((await manager.load()).status).toBe("recovery");
  expect(manager.getSnapshot()).not.toHaveProperty("configuration");
  expect((await manager.save(edit(first))).status).toBe("not-ready");
  expect((await pair()).map((b) => b.toString())).toEqual(["broken", "bad"]);
  await writeFile(primary, JSON.stringify(first.configuration));
  const repaired = ready(await manager.load());
  expect(repaired.lastLoad.warnings[0]?.code).toBe("backup-damaged");
  repaired.lastLoad.warnings.length = 0;
  expect(ready(manager.getSnapshot()).lastLoad.warnings).toHaveLength(1);
  expect((await manager.save(edit(first))).status).toBe("conflict");
  expect((await manager.save(edit(repaired))).status).toBe("saved");
});

it("keeps future backups intact and obstacles latched until reload", async () => {
  await start();
  await writeFile(backup, '{"schemaVersion":99}');
  const before = await pair();
  const loaded = ready(await manager.load());
  loaded.lastLoad.writeObstacles.length = 0;
  const replace = vi.spyOn(storage, "replace");
  expect((await manager.save(edit(loaded))).status).toBe("write-blocked");
  expect(await pair()).toEqual(before);
  await rm(backup);
  expect((await manager.save(edit(loaded))).status).toBe("write-blocked");
  expect(replace).not.toHaveBeenCalled();
  expect((await manager.save(edit(ready(await manager.load())))).status).toBe("saved");
});

it("serializes edits, captures input before waiting and isolates all outputs", async () => {
  const entered = gate(),
    release = gate();
  const initial = await start();
  const old = await readFile(primary);
  const original = storage.replace.bind(storage);
  const replace = vi.spyOn(storage, "replace").mockImplementationOnce(async (candidate) => {
    entered.open();
    await release.wait;
    return original(candidate);
  });
  const events = vi.fn();
  manager.subscribe((v) => {
    v.revision = 999;
    throw Error("observer");
  });
  manager.subscribe(async () => {
    throw Error("async observer");
  });
  const unsubscribe = manager.subscribe(events);
  const request = edit(initial);
  const page = request.candidate.pages[0]!;
  const layout = {
    x: 1,
    y: 2,
    width: 100,
    height: 90,
    zIndex: 0,
    locked: false,
    source: "user" as const,
  };
  const settings = { ["__proto__"]: { list: [1, 2] }, extra: true };
  page.widgets.push({
    id: randomUUID(),
    type: "unknown",
    settingsVersion: 1,
    name: "W",
    visible: true,
    style: { ...DEFAULT_WIDGET_STYLE },
    layouts: { portrait: layout, landscape: { ...layout, x: 2 } },
    settings,
  });
  const id = randomUUID();
  request.candidate.pages.push({ ...page, id, name: "B", widgets: [] });
  request.candidate.activePageId = id;
  const expected = structuredClone(request.candidate);
  expected.revision++;
  const first = manager.save(request);
  request.expected.revision = 9;
  settings.__proto__.list.reverse();
  await entered.wait;
  const second = manager.save(edit(initial, "Other"));
  expect(manager.getSnapshot()).toEqual(initial);
  expect(events).not.toHaveBeenCalled();
  release.open();
  const result = await first;
  if (result.status !== "saved") throw Error("save failed");
  expect(result.snapshot.configuration).toEqual(expected);
  expect(await second).toEqual({ status: "conflict", current: result.snapshot.version });
  expect(events).toHaveBeenCalledExactlyOnceWith({ ...initial.version, revision: 2 });
  expect(replace).toHaveBeenCalledTimes(1);
  expect(await readFile(backup)).toEqual(old);
  expect(JSON.parse(await readFile(primary, "utf8"))).toEqual(expected);
  result.snapshot.configuration.pages[0]!.widgets[0]!.settings.extra = false;
  result.snapshot.version.revision = 0;
  const current = ready(manager.getSnapshot());
  current.configuration.device.name = "changed";
  expect(ready(manager.getSnapshot()).configuration).toEqual(expected);
  expect(
    ready(await new ConfigurationManager(new ConfigurationStorage(dir)).load()).configuration,
  ).toEqual(expected);
  unsubscribe();
  expect((await manager.save(edit(ready(manager.getSnapshot()), "Next"))).status).toBe("saved");
  expect(events).toHaveBeenCalledTimes(1);
});

it("orders reloads on either side of saves", async () => {
  const first = await start();
  const [saved, reload] = await Promise.all([manager.save(edit(first)), manager.load()]);
  expect(saved.status).toBe("saved");
  const previous = ready(reload);
  expect(previous.version.revision).toBe(2);
  const [fresh, stale] = await Promise.all([manager.load(), manager.save(edit(previous, "Next"))]);
  expect(stale).toEqual({ status: "conflict", current: ready(fresh).version });
});

it("rejects G1/8 after recovery from 7 and another edit to 8", async () => {
  await writeFile(primary, JSON.stringify({ ...createDefaultConfiguration(), revision: 7 }));
  await manager.save(edit(ready(await manager.load())));
  const old = ready(manager.getSnapshot());
  await writeFile(primary, "broken");
  const restored = ready(await manager.load());
  expect(restored.lastLoad.source).toBe("recovery");
  expect(restored.version.revision).toBe(7);
  await manager.save(edit(restored, "New"));
  const before = await pair();
  expect(ready(manager.getSnapshot()).version.revision).toBe(8);
  expect((await manager.save(edit(old))).status).toBe("conflict");
  expect(await pair()).toEqual(before);
});

it("validates before writing, compares normalized documents and rejects stale no-ops", async () => {
  const s = await start(),
    event = vi.fn();
  manager.subscribe(event);
  const replace = vi.spyOn(storage, "replace");
  const expected = s.version,
    c = s.configuration;
  for (const candidate of [
    { ...c, schemaVersion: 99 },
    { ...c, revision: 2 },
    { ...c, revision: JSON.parse("1e400") },
    {
      get schemaVersion() {
        throw Error("SECRET");
      },
    },
  ]) {
    const result = await manager.save({ expected, candidate });
    expect(result.status).toBe("invalid");
    expect(JSON.stringify(result)).not.toContain("SECRET");
  }
  for (const revision of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    expect(
      (
        await manager.save({
          expected: { ...expected, revision: revision as number },
          candidate: c,
        })
      ).status,
    ).toBe("invalid");
  }
  expect(
    (await manager.save({ expected: { ...expected, generationId: " " }, candidate: c })).status,
  ).toBe("invalid");
  expect(
    (await manager.save({ expected, candidate: Object.fromEntries(Object.entries(c).reverse()) }))
      .status,
  ).toBe("unchanged");
  expect(
    (await manager.save({ expected: { ...expected, generationId: "old" }, candidate: c })).status,
  ).toBe("conflict");
  expect(replace).not.toHaveBeenCalled();
  expect(event).not.toHaveBeenCalled();
  expect((await manager.save(edit(s))).status).toBe("saved");
  await writeFile(primary, JSON.stringify({ ...c, revision: Number.MAX_SAFE_INTEGER }));
  expect((await manager.save(edit(ready(await manager.load())))).status).toBe("revision-overflow");
  expect(replace).toHaveBeenCalledTimes(1);
  expect(event).toHaveBeenCalledTimes(1);
});

it.each(["busy", "not-committed"] as const)("continues after %s", async (status) => {
  const first = await start(),
    event = vi.fn();
  manager.subscribe(event);
  const replace = vi
    .spyOn(storage, "replace")
    .mockResolvedValueOnce(
      status === "busy"
        ? { status }
        : { status, stage: "publish-backup", role: "backup", message: "SECRET" },
    );
  const result = await manager.save(edit(first));
  expect(result.status).toBe(status);
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(manager.getSnapshot()).toEqual(first);
  expect(event).not.toHaveBeenCalled();
  expect(replace).toHaveBeenCalledTimes(1);
  expect((await manager.save(edit(first))).status).toBe("saved");
});

it.each(["before", "after", "sync"])("reconciles once on %s publication failure", async (point) => {
  const initial = await start();
  let published = false;
  setup({
    async rename(from, to) {
      if (to === primary && point === "before") throw Error("SECRET");
      await fs.rename(from, to);
      if (to === primary) {
        published = true;
        if (point === "after") throw Error("SECRET");
      }
    },
    async syncDirectory(path) {
      if (published && point === "sync") throw Error("SECRET");
      await fs.syncDirectory(path);
    },
  });
  const first = ready(await manager.load()),
    event = vi.fn();
  manager.subscribe(event);
  const replace = vi.spyOn(storage, "replace");
  const [result, blocked] = await Promise.all([
    manager.save(edit(first)),
    manager.save(edit(first)),
  ]);
  expect(result).toEqual({
    status: "commit-uncertain",
    diagnostic: {
      cause: { stage: point === "sync" ? "sync-directory" : "publish-primary", role: "primary" },
      primary: "ok",
      backup: "ok",
      match: published ? "candidate" : "previous",
    },
  });
  expect(blocked.status).toBe("not-ready");
  expect(manager.getSnapshot().status).toBe("recovery");
  expect(replace).toHaveBeenCalledTimes(1);
  expect(event).not.toHaveBeenCalled();
  const actual = published ? { ...edit(first).candidate, revision: 2 } : initial.configuration;
  expect((await pair()).map((b) => JSON.parse(b.toString()))).toEqual([
    actual,
    initial.configuration,
  ]);
  const reload = ready(await manager.load());
  expect(reload.configuration).toEqual(actual);
  expect(reload.version.generationId).not.toBe(first.version.generationId);
});

it.each(["error", "other"])("handles unexpected exceptions and %s primary", async (mode) => {
  const first = await start();
  vi.spyOn(storage, "replace").mockRejectedValueOnce(Error("SECRET"));
  const read = vi.spyOn(storage, "readPrimary");
  if (mode === "error") read.mockRejectedValueOnce(Error("SECRET"));
  else read.mockResolvedValueOnce({ status: "ok", value: edit(first, "SECRET").candidate });
  vi.spyOn(storage, "readBackup").mockRejectedValueOnce(Error("SECRET"));
  const result = await manager.save(edit(first));
  expect(result).toEqual({
    status: "commit-uncertain",
    diagnostic: {
      cause: "replace-threw",
      primary: mode === "error" ? "error" : "ok",
      backup: "error",
      match: mode === "error" ? "unavailable" : "other",
    },
  });
  expect(JSON.stringify(manager.getSnapshot())).not.toContain("SECRET");
  expect((await manager.load()).status).toBe("ready");
});

it("preserves loader uncertainty until an explicit reload", async () => {
  const syncDirectory = vi.fn(fs.syncDirectory).mockRejectedValueOnce(Error("SECRET"));
  setup({ syncDirectory });
  const result = await manager.load({ allowInitialization: true });
  expect(result).toMatchObject({ status: "recovery", code: "write-commit-uncertain" });
  expect(manager.getSnapshot()).toEqual(result);
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(syncDirectory).toHaveBeenCalledTimes(1);
  expect(ready(await manager.load()).version.revision).toBe(1);
});

it("notifies in order and lets observers enqueue another save", async () => {
  const first = await start();
  const seen: number[] = [];
  let pending: Promise<unknown> | undefined;
  manager.subscribe((v) => {
    const current = ready(manager.getSnapshot());
    seen.push(current.version.revision);
    if (v.revision === 2) pending = manager.save(edit(current, "Again"));
    return pending;
  });
  await manager.save(edit(first));
  await pending;
  expect(seen).toEqual([2, 3]);
});

it("reserves the reload before reading options and rejects stale reentrant saves on failure", async () => {
  const initial = await start();
  const before = await readFile(primary);
  let pending: ReturnType<ConfigurationManager["save"]> | undefined;
  const reload = manager.load({
    get allowInitialization(): boolean {
      pending = manager.save(edit(initial));
      throw new Error("SECRET");
    },
  });
  expect(await reload).toEqual({ status: "recovery", code: "load-failed" });
  expect(await pending).toEqual({ status: "not-ready" });
  expect(await readFile(primary)).toEqual(before);
  const fresh = ready(await manager.load());
  expect((await manager.save(edit(initial))).status).toBe("conflict");
  expect((await manager.save(edit(fresh))).status).toBe("saved");
});

it("does not commit a change from zero to negative zero", async () => {
  const initial = await start();
  const replace = vi.spyOn(storage, "replace");
  initial.configuration.display.rotation = -0;
  const result = await manager.save({
    expected: initial.version,
    candidate: initial.configuration,
  });
  expect(result.status).toBe("unchanged");
  expect(replace).not.toHaveBeenCalled();
  expect(Object.is(initial.configuration.display.rotation, -0)).toBe(true);
});

it("matches the published candidate when JSON writes a negative zero as zero", async () => {
  const initial = await start();
  const request = edit(initial);
  request.candidate.pages[0]!.widgets.push({
    id: randomUUID(),
    type: "unknown",
    settingsVersion: 1,
    name: "W",
    visible: true,
    style: { ...DEFAULT_WIDGET_STYLE, rotation: -0 },
    layouts: {
      portrait: { x: -0, y: 1, width: 100, height: 100, zIndex: -0, locked: false, source: "user" },
    },
    settings: { samples: [-0] },
  });
  const replace = storage.replace.bind(storage);
  vi.spyOn(storage, "replace").mockImplementationOnce(async (candidate) => {
    const result = await replace(candidate);
    if (result.status !== "saved") return result;
    throw new Error("Lost confirmation");
  });
  expect(await manager.save(request)).toMatchObject({
    status: "commit-uncertain",
    diagnostic: { match: "candidate" },
  });
  expect(manager.getSnapshot().status).toBe("recovery");
  expect(ready(await manager.load()).version.revision).toBe(2);
});
