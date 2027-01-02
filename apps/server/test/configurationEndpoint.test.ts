import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { io as clientIo, type Socket } from "socket.io-client";
import { SOCKET_EVENTS } from "@miroli/shared";
import { buildApp, type BuiltApp } from "../src/app.js";
import { prepareOwnerAccess, sessionCookieHeader } from "./accessFixture.js";
import { runConfigInit } from "../src/configInit.js";
import {
  ConfigurationManager,
  ConfigurationStorage,
  defaultConfigurationFileSystem as defaultFs,
  PRIMARY_FILE_NAME,
  BACKUP_FILE_NAME,
  type ConfigurationFileSystem,
  type ReadySnapshot,
} from "../src/configuration/index.js";

let built: BuiltApp | undefined;
let ownerSecret: string | undefined;
const ownerHeaders = (): Record<string, string> => ({
  ...(ownerSecret !== undefined ? { cookie: sessionCookieHeader(ownerSecret) } : {}),
  origin: "http://localhost:80",
});
const clients: Socket[] = [];
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.disconnect();
  if (built) {
    await built.close();
    built = undefined;
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "miroli-mc002e-"));
  roots.push(root);
  return root;
}

function paths(dir: string) {
  return { primary: join(dir, PRIMARY_FILE_NAME), backup: join(dir, BACKUP_FILE_NAME) };
}

function makeManager(dir: string, overrides: Partial<ConfigurationFileSystem> = {}) {
  const storage = new ConfigurationStorage(dir, { fileSystem: { ...defaultFs, ...overrides } });
  return { storage, manager: new ConfigurationManager(storage) };
}

async function initializedManager(
  dir: string,
  overrides: Partial<ConfigurationFileSystem> = {},
): Promise<{
  storage: ConfigurationStorage;
  manager: ConfigurationManager;
  snapshot: ReadySnapshot;
}> {
  const pair = makeManager(dir, overrides);
  const snapshot = await pair.manager.load({ allowInitialization: true });
  if (snapshot.status !== "ready") throw new Error("expected ready snapshot");
  return { ...pair, snapshot };
}

async function saveEdit(
  manager: ConfigurationManager,
  snapshot: ReadySnapshot,
  name: string,
): Promise<ReadySnapshot> {
  const candidate = structuredClone(snapshot.configuration);
  candidate.device.name = name;
  const result = await manager.save({ expected: { ...snapshot.version }, candidate });
  if (result.status !== "saved") throw new Error(`expected saved, got ${result.status}`);
  return result.snapshot;
}

async function appWithManager(
  manager: ConfigurationManager,
  extra: Parameters<typeof buildApp>[0] = {},
): Promise<BuiltApp> {
  // Real owner session in the manager's own data directory (the access
  // store lives in its access/ subdirectory, invisible to config checks).
  ownerSecret = await prepareOwnerAccess(manager.dataDirectory);
  built = await buildApp({ logger: false, configurationManager: manager, ...extra });
  return built;
}

function getStatus(app: BuiltApp) {
  return app.app.inject({
    method: "GET",
    url: "/api/v1/configuration/status",
    headers: { ...ownerHeaders() },
  });
}

function postRetry(app: BuiltApp, url = "/api/v1/configuration/retry") {
  return app.app.inject({
    method: "POST",
    url,
    headers: {
      "content-type": "application/json",
      "x-miroli-action": "retry",
      ...ownerHeaders(),
    },
    payload: "{}",
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("startup on a new/missing data directory", () => {
  it("serves health and recovery without creating anything, then config:init creates one document", async () => {
    const root = await makeRoot();
    const dir = join(root, "data");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);

    const health = await app.app.inject({ url: "/api/v1/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok", version: expect.any(String) });

    const status = await getStatus(app);
    expect(status.statusCode).toBe(200);
    expect(status.headers["cache-control"]).toBe("no-store");
    expect(status.json()).toEqual({
      status: "recovery",
      code: "initialization-not-allowed",
      canRetry: true,
      role: "primary",
      stage: "stat",
    });
    // Only the access/ subdirectory exists now; no configuration file is created.
    expect(await exists(paths(dir).primary)).toBe(false);

    const retry = await postRetry(app);
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["cache-control"]).toBe("no-store");
    expect(retry.json()).toMatchObject({ status: "recovery", code: "initialization-not-allowed" });
    // Only the access/ subdirectory exists now; no configuration file is created.
    expect(await exists(paths(dir).primary)).toBe(false);

    await app.close();
    built = undefined;

    expect(
      await runConfigInit({
        storage: new ConfigurationStorage(dir),
        log: () => {},
        errorLog: () => {},
      }),
    ).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["access", PRIMARY_FILE_NAME].sort());
    const created = JSON.parse(await readFile(paths(dir).primary, "utf8")) as {
      schemaVersion: number;
      revision: number;
      pages: Array<{ widgets: Array<{ type: string }> }>;
    };
    expect(created).toMatchObject({ schemaVersion: 2, revision: 1 });
    // The access:init → config:init sequence yields the initial clock page.
    expect(created.pages).toHaveLength(1);
    expect(created.pages[0]?.widgets.map((w) => w.type)).toEqual(["miroli.clock"]);

    const restarted = makeManager(dir);
    const app2 = await appWithManager(restarted.manager);
    const status2 = (await getStatus(app2)).json();
    expect(status2).toMatchObject({
      status: "ready",
      source: "primary",
      revision: 1,
      canRetry: false,
    });
  });
});

describe("config:init protection", () => {
  const cases: Array<[string, (dir: string) => Promise<void>]> = [
    ["only a backup file", async (dir) => void (await writeFile(paths(dir).backup, "{}", "utf8"))],
    [
      "a damaged primary",
      async (dir) => void (await writeFile(paths(dir).primary, "broken", "utf8")),
    ],
    [
      "a future primary",
      async (dir) => void (await writeFile(paths(dir).primary, '{"schemaVersion":99}', "utf8")),
    ],
    [
      "a foreign file",
      async (dir) => void (await writeFile(join(dir, "keep.txt"), "keep", "utf8")),
    ],
    [
      "an archive file",
      async (dir) => void (await writeFile(join(dir, "miroli.corrupted.x.json"), "{}", "utf8")),
    ],
    [
      "a temporary remnant",
      async (dir) =>
        void (await writeFile(
          join(dir, ".miroli.json.tmp-primary-1-550e8400-e29b-41d4-a716-446655440000"),
          "{}",
          "utf8",
        )),
    ],
  ];

  it.each(cases)("refuses on %s without changing bytes or entries", async (_name, setup) => {
    const dir = await makeRoot();
    await setup(dir);
    const beforeEntries = (await readdir(dir)).sort();
    const beforeBytes = new Map<string, Buffer>();
    for (const entry of beforeEntries) beforeBytes.set(entry, await readFile(join(dir, entry)));

    const { manager } = makeManager(dir);
    const code = await runConfigInit({
      storage: new ConfigurationStorage(dir),
      manager,
      log: () => {},
      errorLog: () => {},
    });
    expect(code).toBe(1);
    expect(manager.getSnapshot()).toEqual({ status: "uninitialized" });
    expect((await readdir(dir)).sort()).toEqual(beforeEntries);
    for (const entry of beforeEntries) {
      expect(await readFile(join(dir, entry))).toEqual(beforeBytes.get(entry));
    }
  });

  it("refuses a repeated run after successful initialization", async () => {
    const dir = await makeRoot();
    expect(
      await runConfigInit({
        storage: new ConfigurationStorage(dir),
        log: () => {},
        errorLog: () => {},
      }),
    ).toBe(0);
    const bytes = await readFile(paths(dir).primary);
    expect(
      await runConfigInit({
        storage: new ConfigurationStorage(dir),
        log: () => {},
        errorLog: () => {},
      }),
    ).toBe(1);
    expect(await readFile(paths(dir).primary)).toEqual(bytes);
    expect(await readdir(dir)).toEqual([PRIMARY_FILE_NAME]);
  });

  it("refuses when directory inspection fails", async () => {
    const dir = await makeRoot();
    const { storage, manager } = makeManager(dir, {
      stat: async () => {
        throw Object.assign(new Error("EACCES secret"), { code: "EACCES" });
      },
    });
    expect(await runConfigInit({ storage, manager, errorLog: () => {} })).toBe(1);
    expect(manager.getSnapshot()).toEqual({ status: "uninitialized" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("reports an uncertain result instead of retrying automatically", async () => {
    const dir = await makeRoot();
    const messages: string[] = [];
    const { storage, manager } = makeManager(dir, {
      rename: async () => {
        throw Object.assign(new Error("boom"), { code: "EPERM" });
      },
    });
    const code = await runConfigInit({
      storage,
      manager,
      log: () => {},
      errorLog: (message) => messages.push(message),
    });
    expect(code).toBe(1);
    expect(messages.join(" ")).toContain("uncertain");
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("restart persistence", () => {
  it("keeps saved data, revision and UUIDs; generation changes; no re-initialization", async () => {
    const dir = await makeRoot();
    const first = await initializedManager(dir);
    const saved = await saveEdit(first.manager, first.snapshot, "Прихожая");
    const pageId = saved.configuration.activePageId;

    const app1 = await appWithManager(first.manager);
    expect((await getStatus(app1)).json()).toMatchObject({ revision: 2, source: "primary" });
    const generation1 = first.manager.getSnapshot();
    if (generation1.status !== "ready") throw new Error("expected ready");
    await app1.close();
    built = undefined;

    const second = makeManager(dir);
    const app2 = await appWithManager(second.manager);
    const status = (await getStatus(app2)).json();
    expect(status).toMatchObject({ status: "ready", source: "primary", revision: 2 });
    const snapshot2 = second.manager.getSnapshot();
    if (snapshot2.status !== "ready") throw new Error("expected ready");
    expect(snapshot2.version.generationId).not.toBe(generation1.version.generationId);
    expect(snapshot2.configuration.activePageId).toBe(pageId);
    expect(snapshot2.configuration.device.name).toBe("Прихожая");
    expect((await readdir(dir)).sort()).toEqual(
      ["access", PRIMARY_FILE_NAME, BACKUP_FILE_NAME].sort(),
    );
  });
});

describe("recovery from the backup at startup", () => {
  it("restores a damaged primary, archives exact bytes and keeps the backup", async () => {
    const dir = await makeRoot();
    const first = await initializedManager(dir);
    await saveEdit(first.manager, first.snapshot, "Зал");
    const { primary, backup } = paths(dir);
    const backupBytes = await readFile(backup);
    await writeFile(primary, "BROKEN-PRIMARY-BYTES", "utf8");

    const second = makeManager(dir);
    const app = await appWithManager(second.manager);
    const status = (await getStatus(app)).json();
    expect(status).toMatchObject({ status: "ready", source: "recovery", revision: 1 });
    const entries = await readdir(dir);
    const archive = entries.find((entry) => entry.startsWith("miroli.corrupted."));
    expect(archive).toBeDefined();
    expect(await readFile(join(dir, archive as string), "utf8")).toBe("BROKEN-PRIMARY-BYTES");
    expect(await readFile(backup)).toEqual(backupBytes);
    expect(await readFile(primary)).toEqual(backupBytes);
    await app.close();
    built = undefined;

    const third = makeManager(dir);
    const app3 = await appWithManager(third.manager);
    expect((await getStatus(app3)).json()).toMatchObject({ status: "ready", source: "primary" });
  });
});

describe("recovery failures stay available", () => {
  it("both files damaged: health, status and static display remain available", async () => {
    const dir = await makeRoot();
    await writeFile(paths(dir).primary, "bad-primary", "utf8");
    await writeFile(paths(dir).backup, "bad-backup", "utf8");
    const { manager } = makeManager(dir);
    const displayDir = join(dir, "..", "display-fixture");
    await mkdir(displayDir, { recursive: true });
    await writeFile(join(displayDir, "index.html"), "display-index", "utf8");
    const app = await appWithManager(manager, {
      staticDirs: { displayDir },
    });
    expect((await app.app.inject({ url: "/display/" })).body).toBe("display-index");
    expect((await app.app.inject({ url: "/api/v1/health" })).statusCode).toBe(200);
    expect((await getStatus(app)).json()).toMatchObject({
      status: "recovery",
      code: "primary-damaged-no-usable-backup",
      canRetry: true,
    });
    expect(await readFile(paths(dir).primary, "utf8")).toBe("bad-primary");
    expect(await readFile(paths(dir).backup, "utf8")).toBe("bad-backup");
  });

  it("a future primary is not downgraded", async () => {
    const dir = await makeRoot();
    const future = '{"schemaVersion":99,"revision":9}';
    await writeFile(paths(dir).primary, future, "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    expect((await getStatus(app)).json()).toMatchObject({
      status: "recovery",
      code: "primary-unsupported-version",
    });
    expect(await readFile(paths(dir).primary, "utf8")).toBe(future);
  });

  it("an unreadable primary yields recovery, not a crash", async () => {
    const dir = await makeRoot();
    const first = await initializedManager(dir);
    await saveEdit(first.manager, first.snapshot, "Кухня");
    const { manager } = makeManager(dir, {
      readFile: async (path) => {
        if (path.endsWith(PRIMARY_FILE_NAME)) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
        return defaultFs.readFile(path);
      },
    });
    const app = await appWithManager(manager);
    expect((await app.app.inject({ url: "/api/v1/health" })).statusCode).toBe(200);
    expect((await getStatus(app)).json()).toMatchObject({
      status: "recovery",
      code: "primary-unavailable",
    });
  });

  it("screen test relay still works in recovery", async () => {
    const dir = await makeRoot();
    await writeFile(paths(dir).primary, "bad", "utf8");
    await writeFile(paths(dir).backup, "bad", "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const address = await app.app.listen({ host: "127.0.0.1", port: 0 });
    const connect = (kind: string) =>
      new Promise<Socket>((resolve, reject) => {
        const socket = clientIo(address, {
          query: { kind },
          transports: ["websocket"],
          reconnection: false,
          ...(kind === "control-panel" && ownerSecret !== undefined
            ? { extraHeaders: { Cookie: sessionCookieHeader(ownerSecret) } }
            : {}),
        });
        clients.push(socket);
        socket.on("connect", () => resolve(socket));
        socket.on("connect_error", reject);
      });
    const display = await connect("display");
    const control = await connect("control-panel");
    const received = new Promise<{ requestedAt: number }>((resolve) =>
      display.once(SOCKET_EVENTS.screenTest, resolve),
    );
    control.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: 777 });
    await expect(received).resolves.toEqual({ requestedAt: 777 });
  });
});

describe("retry after fixing the cause (same process)", () => {
  it("stays recovery while broken, then becomes ready without a restart", async () => {
    const dir = await makeRoot();
    const first = await initializedManager(dir);
    const validBytes = await readFile(paths(dir).primary);
    await writeFile(paths(dir).primary, "bad-primary", "utf8");
    await writeFile(paths(dir).backup, "bad-backup", "utf8");

    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const port = app.app.server.address();
    expect((await postRetry(app)).json()).toMatchObject({ status: "recovery" });

    await writeFile(paths(dir).primary, validBytes);
    const retried = await postRetry(app);
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({ status: "ready", source: "primary", revision: 1 });
    expect(app.app.server.address()).toEqual(port);
    expect(first.snapshot.configuration.revision).toBe(1);
  });
});

describe("warnings versus write obstacles", () => {
  it("a damaged backup warns but does not offer retry, and POST is 409 without a load", async () => {
    const dir = await makeRoot();
    await initializedManager(dir);
    await writeFile(paths(dir).backup, "broken-backup", "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const status = (await getStatus(app)).json();
    expect(status).toMatchObject({
      status: "ready",
      warnings: ["backup-damaged"],
      writeObstacles: [],
      canRetry: false,
    });
    const load = vi.spyOn(manager, "load");
    const response = await postRetry(app);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: "retry-not-allowed" });
    expect(load).not.toHaveBeenCalled();
  });

  it("interrupted-write remnants are a warning only", async () => {
    const dir = await makeRoot();
    await initializedManager(dir);
    await writeFile(
      join(dir, ".miroli.json.tmp-primary-1-550e8400-e29b-41d4-a716-446655440000"),
      "{}",
      "utf8",
    );
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    expect((await getStatus(app)).json()).toMatchObject({
      status: "ready",
      warnings: ["interrupted-write-remnants"],
      canRetry: false,
    });
  });

  it("a future backup blocks writes until fixed, then retry returns plain ready", async () => {
    const dir = await makeRoot();
    await initializedManager(dir);
    await writeFile(paths(dir).backup, '{"schemaVersion":99,"revision":1}', "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    expect((await getStatus(app)).json()).toMatchObject({
      status: "ready",
      warnings: ["backup-unsupported-version"],
      writeObstacles: ["backup-unsupported-version"],
      canRetry: true,
    });
    await rm(paths(dir).backup);
    const retried = await postRetry(app);
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      status: "ready",
      warnings: [],
      writeObstacles: [],
      canRetry: false,
    });
  });
});

describe("status idempotence and retry concurrency", () => {
  it("GET never loads and never changes the generation", async () => {
    const dir = await makeRoot();
    await initializedManager(dir);
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const before = manager.getSnapshot();
    if (before.status !== "ready") throw new Error("expected ready");
    const load = vi.spyOn(manager, "load");
    await getStatus(app);
    await getStatus(app);
    await getStatus(app);
    expect(load).not.toHaveBeenCalled();
    const after = manager.getSnapshot();
    if (after.status !== "ready") throw new Error("expected ready");
    expect(after.version.generationId).toBe(before.version.generationId);
  });

  it("a concurrent retry gets 409 retry-in-progress with exactly one load", async () => {
    const dir = await makeRoot();
    await writeFile(paths(dir).primary, "bad", "utf8");
    await writeFile(paths(dir).backup, "bad", "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const original = manager.load.bind(manager);
    let calls = 0;
    vi.spyOn(manager, "load").mockImplementation(async (options) => {
      calls += 1;
      await gate;
      return original(options);
    });

    const first = postRetry(app);
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = await postRetry(app);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ code: "retry-in-progress" });
    expect(calls).toBe(1);

    openGate();
    const firstResponse = await first;
    expect(firstResponse.statusCode).toBe(200);
    expect(firstResponse.json()).toMatchObject({ status: "recovery" });

    // After a failed (still recovery) attempt a new retry is allowed.
    const third = await postRetry(app);
    expect(third.statusCode).toBe(200);
    expect(calls).toBe(2);
  });

  it("close() waits for an in-flight retry", async () => {
    const dir = await makeRoot();
    await writeFile(paths(dir).primary, "bad", "utf8");
    await writeFile(paths(dir).backup, "bad", "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const original = manager.load.bind(manager);
    let calls = 0;
    vi.spyOn(manager, "load").mockImplementation(async (options) => {
      calls += 1;
      await gate;
      return original(options);
    });

    const pending = postRetry(app);
    await vi.waitFor(() => expect(calls).toBe(1));
    let closed = false;
    const closing = app.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
    openGate();
    await expect(pending).resolves.toMatchObject({ statusCode: 200 });
    await closing;
    expect(closed).toBe(true);
    built = undefined;
  });
});

describe("API boundaries and confidentiality", () => {
  it("rejects bad header, media type, body and query without writes or loads", async () => {
    const dir = await makeRoot();
    await writeFile(paths(dir).primary, "bad-primary", "utf8");
    await writeFile(paths(dir).backup, "bad-backup", "utf8");
    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const load = vi.spyOn(manager, "load");
    const primaryBefore = await readFile(paths(dir).primary);
    const backupBefore = await readFile(paths(dir).backup);

    const noHeader = await app.app.inject({
      method: "POST",
      url: "/api/v1/configuration/retry",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json()).toEqual({ code: "forbidden" });
    expect(noHeader.headers["cache-control"]).toBe("no-store");

    const wrongHeader = await app.app.inject({
      method: "POST",
      url: "/api/v1/configuration/retry",
      headers: { "content-type": "application/json", "x-miroli-action": "init" },
      payload: "{}",
    });
    expect(wrongHeader.statusCode).toBe(403);

    const wrongType = await app.app.inject({
      method: "POST",
      url: "/api/v1/configuration/retry",
      headers: {
        "content-type": "text/plain",
        "x-miroli-action": "retry",
        ...ownerHeaders(),
      },
      payload: "{}",
    });
    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json()).toEqual({ code: "unsupported-media-type" });

    for (const payload of ['{"allowInitialization":true}', '{"foo":1}', "{", "", "[]", "null"]) {
      const response = await app.app.inject({
        method: "POST",
        url: "/api/v1/configuration/retry",
        headers: {
          "content-type": "application/json",
          "x-miroli-action": "retry",
          ...ownerHeaders(),
        },
        payload,
      });
      expect(response.statusCode, payload).toBe(400);
      expect(response.json()).toEqual({ code: "invalid-body" });
    }

    const query = await postRetry(app, "/api/v1/configuration/retry?allowInitialization=true");
    expect(query.statusCode).toBe(400);
    expect(query.json()).toEqual({ code: "invalid-body" });

    expect(load).not.toHaveBeenCalled();
    expect(await readFile(paths(dir).primary)).toEqual(primaryBefore);
    expect(await readFile(paths(dir).backup)).toEqual(backupBefore);
  });

  it("exact field sets and no secrets, generationId or paths in responses", async () => {
    const dir = await makeRoot();
    const first = await initializedManager(dir);
    const saved = await saveEdit(first.manager, first.snapshot, "SECRET_DEVICE_42");
    const snapshot = saved;
    const generationId = snapshot.version.generationId;

    const { manager } = makeManager(dir);
    const app = await appWithManager(manager);
    const ready = await getStatus(app);
    expect(Object.keys(ready.json()).sort()).toEqual(
      [
        "canRetry",
        "migrated",
        "revision",
        "schemaVersion",
        "source",
        "status",
        "warnings",
        "writeObstacles",
      ].sort(),
    );
    for (const secret of ["SECRET_DEVICE_42", generationId, dir, "configuration"]) {
      expect(ready.body).not.toContain(secret);
    }
    await app.close();
    built = undefined;

    const freshRoot = await makeRoot();
    const recoveryDir = join(freshRoot, "data");
    const recoveryPair = makeManager(recoveryDir);
    const app2 = await appWithManager(recoveryPair.manager);
    const recovery = await getStatus(app2);
    expect(Object.keys(recovery.json()).sort()).toEqual(
      ["canRetry", "code", "role", "stage", "status"].sort(),
    );
    expect(recovery.body).not.toContain(recoveryDir);
    expect(recovery.body).not.toContain("revision");
  });
});

describe("MC-002E-R1", () => {
  it("preserves normal JSON parsing outside the configuration endpoints", async () => {
    const { manager } = makeManager(await makeRoot());
    const instance = await appWithManager(manager);
    instance.app.post("/test/json", async (request) => ({ parsed: request.body }));
    const response = await instance.app.inject({
      method: "POST",
      url: "/test/json",
      payload: { count: 1 },
    });
    expect(response.json()).toEqual({ parsed: { count: 1 } });
    const unsupported = await instance.app.inject({
      method: "POST",
      url: "/test/json",
      headers: { "content-type": "application/x-test" },
      payload: "{}",
    });
    expect(unsupported.statusCode).toBe(415);
  });

  it("does not report unexpected server errors as invalid client input", async () => {
    const { manager } = makeManager(await makeRoot());
    const instance = await appWithManager(manager);
    vi.spyOn(manager, "getSnapshot").mockImplementationOnce(() => {
      throw new Error("SECRET");
    });
    const response = await getStatus(instance);
    expect(response.statusCode).toBe(500);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ code: "configuration-error" });
  });
});
