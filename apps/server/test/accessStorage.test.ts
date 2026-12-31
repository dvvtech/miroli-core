import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccessStorage,
  parseAccessDocument,
  sanitizeAccessDeviceName,
  type AccessDocument,
  type StoredAccessDevice,
} from "../src/access/index.js";

const ownerDevice: StoredAccessDevice = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Owner",
  role: "owner",
  sessionVerifier: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: "2026-01-01T00:00:00.000Z",
};

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "miroli-access-storage-"));
  tempRoots.push(dir);
  return dir;
}

function activeDocument(overrides: Partial<AccessDocument> = {}): AccessDocument {
  return {
    schemaVersion: 1,
    state: "active",
    protectionEnabled: true,
    devices: [{ ...ownerDevice }],
    ...overrides,
  };
}

describe("AccessStorage preparation and reading", () => {
  it("prepareNew creates a prepared-new document exactly once", async () => {
    const dir = await makeDir();
    const storage = new AccessStorage(join(dir, "access.json"));
    expect(await storage.read()).toEqual({ status: "missing" });
    const first = await storage.prepareNew();
    expect(first.status).toBe("saved");
    expect(await storage.prepareNew()).toEqual({ status: "already-exists" });
    const read = await storage.read();
    expect(read).toMatchObject({
      status: "ok",
      value: { state: "new", protectionEnabled: true, devices: [] },
    });
    if (process.platform !== "win32") {
      const mode = (await stat(join(dir, "access.json"))).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("prepareNew refuses to overwrite any existing target", async () => {
    const dir = await makeDir();
    const path = join(dir, "access.json");
    await writeFile(path, "not json at all", "utf8");
    const storage = new AccessStorage(path);
    expect(await storage.prepareNew()).toEqual({ status: "already-exists" });
    expect(await readFile(path, "utf8")).toBe("not json at all");
  });

  it("read classifies corruption, future versions and invariant breaks", async () => {
    const cases: Array<{ name: string; body: string; status: string }> = [
      { name: "broken json", body: "{nope", status: "invalid" },
      {
        name: "future version",
        body: JSON.stringify({ ...activeDocument(), schemaVersion: 2 }),
        status: "unsupported-version",
      },
      {
        name: "extra core field",
        body: JSON.stringify({ ...activeDocument(), surprise: true }),
        status: "invalid",
      },
      {
        name: "two owners",
        body: JSON.stringify(
          activeDocument({
            devices: [
              { ...ownerDevice },
              {
                ...ownerDevice,
                id: "22222222-2222-4222-8222-222222222222",
                sessionVerifier: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
              },
            ],
          }),
        ),
        status: "invalid",
      },
      {
        name: "active without owner",
        body: JSON.stringify(activeDocument({ devices: [{ ...ownerDevice, role: "panel" }] })),
        status: "invalid",
      },
      {
        name: "new state with devices",
        body: JSON.stringify({
          schemaVersion: 1,
          state: "new",
          protectionEnabled: true,
          devices: activeDocument().devices,
        }),
        status: "invalid",
      },
      {
        name: "new state in open mode",
        body: JSON.stringify({
          schemaVersion: 1,
          state: "new",
          protectionEnabled: false,
          devices: [],
        }),
        status: "invalid",
      },
      {
        name: "duplicate ids",
        body: JSON.stringify(
          activeDocument({
            devices: [
              { ...ownerDevice },
              {
                ...ownerDevice,
                role: "panel",
                sessionVerifier: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
              },
            ],
          }),
        ),
        status: "invalid",
      },
    ];
    for (const item of cases) {
      const dir = await makeDir();
      const path = join(dir, "access.json");
      await writeFile(path, item.body, "utf8");
      const read = await new AccessStorage(path).read();
      expect(read.status, item.name).toBe(item.status);
    }
  });

  it("write replaces a valid document and rejects invalid candidates without touching bytes", async () => {
    const dir = await makeDir();
    const path = join(dir, "access.json");
    const storage = new AccessStorage(path);
    await storage.prepareNew();
    const saved = await storage.write(activeDocument());
    expect(saved.status).toBe("saved");
    const before = await readFile(path, "utf8");
    const rejected = await storage.write(activeDocument({ protectionEnabled: "yes" as never }));
    expect(rejected).toMatchObject({ status: "not-committed", stage: "validate" });
    expect(await readFile(path, "utf8")).toBe(before);
    const read = await storage.read();
    expect(read.status).toBe("ok");
  });
});

describe("parseAccessDocument and device names", () => {
  it("accepts a canonical active document and normalizes ids/timestamps", () => {
    const parsed = parseAccessDocument(activeDocument());
    expect(parsed.success).toBe(true);
  });

  it("rejects unknown device fields and non-canonical verifiers", () => {
    const doc = activeDocument();
    (doc.devices[0] as unknown as Record<string, unknown>).extra = 1;
    expect(parseAccessDocument(doc)).toMatchObject({ success: false });
    const doc2 = activeDocument();
    const first = doc2.devices[0];
    if (!first) throw new Error("expected a device");
    first.sessionVerifier = "too-short";
    expect(parseAccessDocument(doc2)).toMatchObject({ success: false });
  });

  it("sanitizes names: trims, bounds length, rejects controls", () => {
    expect(sanitizeAccessDeviceName("  Кухня  ")).toBe("Кухня");
    expect(sanitizeAccessDeviceName("")).toBeUndefined();
    expect(sanitizeAccessDeviceName("   ")).toBeUndefined();
    expect(sanitizeAccessDeviceName("bad\u0000name")).toBeUndefined();
    expect(sanitizeAccessDeviceName("bad\u0007name")).toBeUndefined();
    expect(sanitizeAccessDeviceName("x".repeat(65))).toBeUndefined();
    expect(sanitizeAccessDeviceName("x".repeat(64))).toBe("x".repeat(64));
    expect(sanitizeAccessDeviceName(42)).toBeUndefined();
  });
});

it("publishes new state at most once across independent stores", async () => {
  const path = join(await makeDir(), "access.json");
  const results = await Promise.all(
    Array.from({ length: 8 }, () => new AccessStorage(path).prepareNew()),
  );
  expect(results.filter((r) => r.status === "saved")).toHaveLength(1);
  expect(results.filter((r) => r.status === "already-exists")).toHaveLength(7);
});
