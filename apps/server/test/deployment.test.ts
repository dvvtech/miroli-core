import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import {
  assertSpace,
  checkDataCompatibility,
  estimatePeakSpace,
  estimateRequiredSpace,
  MEASURED_CHROMIUM_PROFILE_BYTES,
  MEASURED_INSTALLED_APP_BYTES,
  readCurrentSha,
  removeAutostartFile,
  removeManagedBlock,
  switchCurrent,
  upsertAutostartFile,
  upsertManagedBlock,
} from "../src/deployment/deployLogic.js";
import { main as deployCliMain } from "../src/deployment/deployCli.js";
import {
  MdnsPublisher,
  main as mdnsMain,
  publishArgs,
  selectPublishAddress,
  type PublishHandle,
} from "../src/deployment/mdnsPublisher.js";
import {
  assertSafeRelativePath,
  buildManifest,
  collectRelease,
  verifyRelease,
} from "../src/deployment/packageRelease.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function tempDir(prefix = "miroli-deploy-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

describe("managed autostart block", () => {
  const cmd = "systemctl --user start miroli-display.service";

  it("adds once, preserves foreign lines, and is idempotent", () => {
    const original = "#!/bin/sh\nexec other-thing &\n";
    const once = upsertManagedBlock(original, cmd);
    expect(once.startsWith(original)).toBe(true);
    expect(once).toContain(cmd);
    expect(upsertManagedBlock(once, cmd)).toBe(once);
    expect(upsertManagedBlock(once, cmd).split(cmd)).toHaveLength(2);
  });

  it("replaces a stale managed command and removes only the block", () => {
    const withOld = upsertManagedBlock("keep\n", "old-command");
    const replaced = upsertManagedBlock(withOld, cmd);
    expect(replaced).toContain("keep\n");
    expect(replaced).not.toContain("old-command");
    expect(removeManagedBlock(replaced)).toBe("keep\n");
    expect(removeManagedBlock("keep\n")).toBe("keep\n");
  });

  it("refuses a malformed block instead of guessing", () => {
    expect(() =>
      upsertManagedBlock("# >>> miroli display (managed by miroli-core, MC-003J5B)\nno end\n", cmd),
    ).toThrow(/malformed/);
  });

  it("file helpers create and update without duplicating", async () => {
    const dir = await tempDir();
    const file = join(dir, "labwc", "autostart");
    expect(await upsertAutostartFile(file, cmd)).toBe(true);
    expect(await upsertAutostartFile(file, cmd)).toBe(false);
    const content = await readFile(file, "utf8");
    expect(content.split(cmd)).toHaveLength(2);
    expect(await removeAutostartFile(file)).toBe(true);
    expect(await readFile(file, "utf8")).toBe("");
  });
});

describe("disk space preflight", () => {
  it("sums an operation-specific estimate and refuses before stopping anything", () => {
    const estimate = estimateRequiredSpace({
      releaseBytes: 100,
      archiveBytes: 50,
      dataBackupBytes: 25,
      chromiumProfileBytes: 10,
      reserveBytes: 15,
      inodeEstimate: 999,
    });
    expect(estimate).toEqual({ neededBytes: 200, neededInodes: 999 });
    expect(() =>
      assertSpace(
        { freeBytes: 199, freeInodes: 10_000 },
        estimate.neededBytes,
        estimate.neededInodes,
      ),
    ).toThrow(/insufficient disk space/);
    expect(() =>
      assertSpace({ freeBytes: 200, freeInodes: 998 }, estimate.neededBytes, estimate.neededInodes),
    ).toThrow(/insufficient inodes/);
    expect(
      assertSpace({ freeBytes: 200, freeInodes: 999 }, estimate.neededBytes, estimate.neededInodes)
        .freeBytes,
    ).toBe(200);
  });
});

describe("peak space estimate (F8)", () => {
  it("counts staging+deps, cache, backup, profile and reserve, minus already-present bytes", () => {
    const MiB = 1024 * 1024;
    const estimate = estimatePeakSpace({
      bundlePresentBytes: 2 * MiB,
      bundleBytes: 2 * MiB,
      installedAppBytes: MEASURED_INSTALLED_APP_BYTES,
      npmCacheBytes: 64 * MiB,
      dataBackupBytes: 10 * MiB,
      chromiumProfileBytes: MEASURED_CHROMIUM_PROFILE_BYTES,
      reserveBytes: 150 * MiB,
      inodeEstimate: 12345,
    });
    expect(MEASURED_INSTALLED_APP_BYTES).toBe(86 * MiB);
    expect(MEASURED_CHROMIUM_PROFILE_BYTES).toBe(137 * MiB);
    expect(estimate.neededBytes).toBe((2 + 86 + 64 + 10 + 137 + 150 - 2) * MiB);
    expect(estimate.neededInodes).toBe(12345);
    expect(() =>
      estimatePeakSpace({
        bundlePresentBytes: 0,
        bundleBytes: -1,
        installedAppBytes: 0,
        npmCacheBytes: 0,
        dataBackupBytes: 0,
        chromiumProfileBytes: 0,
        reserveBytes: 0,
        inodeEstimate: 0,
      }),
    ).toThrow(/>= 0/);
  });
});

describe("data compatibility gate (F11)", () => {
  async function fixture(schemaVersion: number | undefined, supported?: number[]) {
    const root = await tempDir();
    const release = join(root, "release");
    const data = join(root, "data");
    await mkdir(release, { recursive: true });
    await mkdir(data, { recursive: true });
    await writeFile(
      join(release, "release.json"),
      JSON.stringify(supported === undefined ? {} : { supportedSchemaVersions: supported }),
    );
    if (schemaVersion !== undefined) {
      await writeFile(join(data, "miroli.json"), JSON.stringify({ schemaVersion }));
    }
    return { data, release };
  }

  it("accepts supported schemas and new installs, refuses everything else", async () => {
    expect(
      checkDataCompatibility(...(Object.values(await fixture(1, [1])) as [string, string])),
    ).toEqual({
      schemaVersion: 1,
    });
    const fresh = await fixture(undefined, [1]);
    expect(checkDataCompatibility(fresh.data, fresh.release)).toEqual({ schemaVersion: undefined });
    const future = await fixture(2, [1]);
    expect(() => checkDataCompatibility(future.data, future.release)).toThrow(/not supported/);
    const undeclared = await fixture(1, undefined);
    expect(() => checkDataCompatibility(undeclared.data, undeclared.release)).toThrow(
      /compatibility unconfirmed/,
    );
  });
});

describe("deployCli argument parsing (F3)", () => {
  it("verify-release accepts --installed in any position and rejects bad calls", async () => {
    const source = await tempDir("miroli-cli-src-");
    await writeFakeBundle(source);
    const out = join(await tempDir("miroli-cli-out-"), "bundle");
    collectRelease(source, out, SHA_A);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(deployCliMain(["verify-release", "--installed", out])).toBe(0);
      expect(deployCliMain(["verify-release", out, "--installed"])).toBe(0);
      expect(log.mock.calls.flat().join(" ")).toContain(`ok ${SHA_A}`);
      expect(() => deployCliMain(["verify-release"])).toThrow(/usage/);
      expect(() => deployCliMain(["verify-release", out, "extra"])).toThrow(/usage/);
      expect(() => deployCliMain(["verify-release", "--bogus", out])).toThrow(/unknown flag/);
      expect(() => deployCliMain(["current-sha"])).toThrow(/usage/);
      expect(() => deployCliMain(["no-such-command"])).toThrow(/usage/);
    } finally {
      log.mockRestore();
    }
  });

  it("estimate-space groups extras by filesystem and sums them (R3-F5)", async () => {
    const dir = await tempDir("miroli-est-");
    const a = join(dir, "a");
    const b = join(dir, "b");
    await mkdir(a);
    await mkdir(b);
    const { diskSpaceReport } = await import("../src/deployment/deployLogic.js");
    const free = diskSpaceReport(dir).freeBytes;
    const each = Math.floor(free * 0.6);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // Each extra fits alone on this (single) filesystem...
      expect(
        deployCliMain([
          "estimate-space",
          dir,
          "0",
          "0",
          "0",
          "0",
          "--chromium-bytes",
          "0",
          "--cache-bytes",
          "0",
          "--extra",
          `${a}:${each}`,
        ]),
      ).toBe(0);
      // ...but together they exceed it: the sum per filesystem is checked.
      expect(() =>
        deployCliMain([
          "estimate-space",
          dir,
          "0",
          "0",
          "0",
          "0",
          "--chromium-bytes",
          "0",
          "--cache-bytes",
          "0",
          "--extra",
          `${a}:${each}`,
          "--extra",
          `${b}:${each}`,
        ]),
      ).toThrow(/insufficient disk space/);
      // Inodes are still enforced on the primary path where the
      // filesystem reports them (Windows NTFS via Node reports none).
      if (diskSpaceReport(dir).freeInodes !== undefined) {
        expect(() => deployCliMain(["estimate-space", dir, "0", "0", "0", "999999999999"])).toThrow(
          /inodes/,
        );
      }
    } finally {
      log.mockRestore();
    }
  });

  it("manifest paths cannot escape the bundle root (F9)", () => {
    expect(() => assertSafeRelativePath("../escape")).toThrow(/unsafe/);
    expect(() => assertSafeRelativePath("/absolute")).toThrow(/unsafe/);
    expect(() => assertSafeRelativePath("a\\b")).toThrow(/unsafe/);
    expect(() => assertSafeRelativePath("ok/file.js")).not.toThrow();
  });
});

describe("release switching", () => {
  // F1 layout: <coreRoot>/current -> releases/<sha>, releases under
  // <coreRoot>/releases/<sha>. releasesRoot() returns the CORE root.
  async function releasesRoot(): Promise<string> {
    const root = await tempDir();
    await mkdir(join(root, "releases", SHA_A), { recursive: true });
    await mkdir(join(root, "releases", SHA_B), { recursive: true });
    return root;
  }

  // Windows runners without symlink privilege: same ctx.skip() policy
  // as the storage tests (symlink creation is the environment's limit,
  // not a product failure). Linux targets always run these.
  function skipIfSymlinkUnavailable(ctx: { skip: () => never }, error: unknown): never {
    const code = (error as { code?: unknown }).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EOPNOTSUPP") {
      ctx.skip();
    }
    throw error;
  }

  it("switches atomically, keeps the previous release, and rolls back", async (ctx) => {
    const root = await releasesRoot();
    try {
      expect(switchCurrent(root, SHA_A)).toBe(SHA_A);
      expect(readCurrentSha(root)).toBe(SHA_A);
      expect(await readlink(join(root, "current"))).toBe(join("releases", SHA_A));
      expect(switchCurrent(root, SHA_B)).toBe(SHA_B);
      expect(existsSync(join(root, "releases", SHA_A))).toBe(true);
      expect(switchCurrent(root, SHA_A)).toBe(SHA_A);
      expect(readCurrentSha(root)).toBe(SHA_A);
    } catch (error) {
      skipIfSymlinkUnavailable(ctx, error);
    }
  });

  it("accepts an absolute in-layout target and refuses unexpected targets", async (ctx) => {
    const root = await releasesRoot();
    try {
      await symlink(join(root, "releases", SHA_A), join(root, "current"));
    } catch (error) {
      skipIfSymlinkUnavailable(ctx, error);
    }
    expect(readCurrentSha(root)).toBe(SHA_A);
    const other = await releasesRoot();
    const elsewhere = join(other, "elsewhere");
    await mkdir(elsewhere);
    try {
      await symlink(elsewhere, join(other, "current"));
    } catch (error) {
      skipIfSymlinkUnavailable(ctx, error);
    }
    expect(() => readCurrentSha(other)).toThrow(/unexpected target/);
    expect(() => switchCurrent(other, SHA_A)).toThrow(/unexpected target/);
  });

  it("refuses missing releases, bad shas and symlink release targets", async (ctx) => {
    const root = await releasesRoot();
    expect(() => switchCurrent(root, "c".repeat(40))).toThrow(/not found/);
    expect(() => switchCurrent(root, "../escape")).toThrow(/invalid release sha/);
    const linkTarget = join(root, "elsewhere");
    await mkdir(linkTarget);
    try {
      await symlink(linkTarget, join(root, "releases", "d".repeat(40)));
    } catch (error) {
      skipIfSymlinkUnavailable(ctx, error);
    }
    expect(() => switchCurrent(root, "d".repeat(40))).toThrow(/not a real directory/);
  });

  it("refuses to overwrite a non-symlink current path or a foreign file", async () => {
    const root = await releasesRoot();
    await writeFile(join(root, "current"), "foreign");
    expect(() => switchCurrent(root, SHA_A)).toThrow(/not a symlink/);
    expect(await readFile(join(root, "current"), "utf8")).toBe("foreign");
  });
});

function fakeHandle(): PublishHandle & {
  killed: (string | undefined)[];
  exitNow: () => void;
} {
  const killed: (string | undefined)[] = [];
  let listener: (() => void) | undefined;
  let resolveExited: () => void = () => undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  return {
    killed,
    exited,
    kill: (signal) => {
      killed.push(signal);
      return true;
    },
    onExit: (next) => {
      listener = next;
    },
    exitNow: () => {
      listener?.();
      resolveExited();
    },
  } as PublishHandle & { killed: (string | undefined)[]; exitNow: () => void };
}

describe("mDNS publisher single-address selection (MC-003J5C-R1 D15)", () => {
  const eth = "192.168.0.189";
  const wlan = "192.168.0.112";

  it("publishes with -R (no reverse PTR — the confirmed collision cause)", () => {
    expect(publishArgs("miroli-x.local", wlan)).toEqual(["-R", "miroli-x.local", wlan]);
  });

  it("selects: preferred > current (no flap) > deterministic first; none -> undefined", () => {
    expect(selectPublishAddress([], wlan, undefined)).toBeUndefined();
    expect(selectPublishAddress([eth, wlan], wlan, eth)).toBe(wlan); // preferred wins
    expect(selectPublishAddress([eth, wlan], "192.168.0.200", eth)).toBe(eth); // stale preferred, keep current
    expect(selectPublishAddress([eth, wlan], undefined, eth)).toBe(eth); // no flap to new iface
    expect(selectPublishAddress([eth, wlan], undefined, undefined)).toBe(wlan); // sorted first
    expect(selectPublishAddress([eth], wlan, wlan)).toBe(eth); // preferred gone, current gone
    expect(selectPublishAddress([eth, eth, wlan], undefined, undefined)).toBe(wlan); // dedup
  });

  it("one publication only; switch waits for the old process to exit; stale exit is ignored", async () => {
    let addresses = [eth, wlan];
    const events: string[] = [];
    const handles: Array<ReturnType<typeof fakeHandle> & { address: string }> = [];
    const publisher = new MdnsPublisher({
      hostname: "miroli-x.local",
      preferredAddress: wlan,
      listAddresses: () => addresses,
      spawnPublish: (_hostname, address) => {
        events.push(`spawn:${address}`);
        const handle = fakeHandle();
        handles.push(Object.assign(handle, { address }));
        return handle;
      },
      retryDelayMs: 1_000,
    });
    publisher.tick();
    expect(events).toEqual([`spawn:${wlan}`]); // preferred only, never both
    publisher.tick(); // no duplicate
    expect(events).toHaveLength(1);

    // Preferred vanishes: old process is terminated but the new
    // address must NOT be spawned until the old one actually exited.
    addresses = [eth];
    publisher.tick();
    expect(handles[0]!.killed).toEqual(["SIGTERM"]);
    expect(events).toEqual([`spawn:${wlan}`]);
    expect(publisher.activeAddresses).toEqual([]);
    handles[0]!.exitNow();
    await publisher.whenIdle();
    expect(events).toEqual([`spawn:${wlan}`, `spawn:${eth}`]);
    expect(publisher.activeAddresses).toEqual([eth]);

    // A stale duplicate exit from the superseded process must not
    // clear or fail the current announcement.
    handles[0]!.exitNow();
    publisher.tick();
    expect(publisher.activeAddresses).toEqual([eth]);
    expect(events).toHaveLength(2);

    // Preferred returns: switch back (after exit), still sequentially.
    addresses = [eth, wlan];
    publisher.tick();
    expect(events).toHaveLength(2);
    handles[1]!.exitNow();
    await publisher.whenIdle();
    expect(events).toEqual([`spawn:${wlan}`, `spawn:${eth}`, `spawn:${wlan}`]);

    // All addresses vanish: announcement stops, nothing respawns.
    addresses = [];
    publisher.tick();
    handles[2]!.exitNow();
    await publisher.whenIdle();
    expect(publisher.activeAddresses).toEqual([]);
    expect(events).toHaveLength(3);
    publisher.stop();
  });

  it("announces eligible address, retries crashes under the same name after the delay, stops on SIGTERM-time stop()", () => {
    let addresses: string[] = [];
    const spawned: Array<{ hostname: string; address: string }> = [];
    const handles = new Map<string, ReturnType<typeof fakeHandle>>();
    const publisher = new MdnsPublisher({
      hostname: "miroli-x.local",
      listAddresses: () => addresses,
      spawnPublish: (hostname, address) => {
        spawned.push({ hostname, address });
        const handle = fakeHandle();
        handles.set(address, handle);
        return handle;
      },
      retryDelayMs: 1_000,
    });
    publisher.tick(Date.now()); // no network at start: nothing, no crash
    expect(spawned).toEqual([]);
    addresses = ["192.168.1.5"];
    const base = Date.now();
    publisher.tick(base);
    expect(spawned).toEqual([{ hostname: "miroli-x.local", address: "192.168.1.5" }]);
    publisher.tick(base + 1); // no duplicate
    expect(spawned).toHaveLength(1);

    // Crash/conflict -> same name retried only after the delay.
    handles.get("192.168.1.5")!.exitNow();
    publisher.tick(Date.now() + 100);
    expect(spawned).toHaveLength(1);
    publisher.tick(Date.now() + 10_000);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toEqual({ hostname: "miroli-x.local", address: "192.168.1.5" });

    // DHCP change: old address gone, new appears -> sequential switch.
    addresses = ["192.168.1.9"];
    publisher.tick(Date.now() + 20_000);
    expect(handles.get("192.168.1.5")!.killed).toEqual(["SIGTERM"]);
    expect(spawned).toHaveLength(2); // not yet: old exit pending
    publisher.stop(); // stop during switch: nothing more is spawned
  });

  it("main: unset hostname announces nothing; invalid hostname is an error", () => {
    const logs: string[] = [];
    expect(
      mdnsMain({
        env: {} as NodeJS.ProcessEnv,
        log: (m) => logs.push(m),
        spawnPublish: () => {
          throw new Error("must not spawn");
        },
      }),
    ).toBe(0);
    expect(logs.join(" ")).toContain("nothing to announce");
    expect(() =>
      mdnsMain({
        env: { MIROLI_PANEL_HOSTNAME: "https://evil.example" } as NodeJS.ProcessEnv,
        log: () => {},
      }),
    ).toThrow(/MIROLI_PANEL_HOSTNAME/);
  });

  it("main: preferred address wins, excluded Setup AP address is never published, one spawn only", () => {
    const spawned: string[] = [];
    const fakeInterfaces = {
      eth0: [{ address: "192.168.0.189", internal: false, family: "IPv4" }],
      wlan0: [{ address: "192.168.0.112", internal: false, family: "IPv4" }],
      ap0: [{ address: "192.168.4.1", internal: false, family: "IPv4" }],
    };
    const rc = mdnsMain({
      env: {
        MIROLI_PANEL_HOSTNAME: "miroli-x.local",
        MIROLI_PANEL_ADDRESS: "192.168.0.112",
        MIROLI_PANEL_EXCLUDED_ADDRESSES: "192.168.4.1",
      } as NodeJS.ProcessEnv,
      listInterfaces: () => fakeInterfaces,
      spawnPublish: (_hostname, address) => {
        spawned.push(address);
        return fakeHandle();
      },
      log: () => {},
      runUntilStopped: false,
    });
    expect(rc).toBe(0);
    expect(spawned).toEqual(["192.168.0.112"]);

    // Preferred address absent from interfaces: deterministic single
    // eligible address (sorted first), excluded address still skipped.
    const spawned2: string[] = [];
    mdnsMain({
      env: {
        MIROLI_PANEL_HOSTNAME: "miroli-x.local",
        MIROLI_PANEL_ADDRESS: "192.168.0.200",
        MIROLI_PANEL_EXCLUDED_ADDRESSES: "192.168.4.1",
      } as NodeJS.ProcessEnv,
      listInterfaces: () => fakeInterfaces,
      spawnPublish: (_hostname, address) => {
        spawned2.push(address);
        return fakeHandle();
      },
      log: () => {},
      runUntilStopped: false,
    });
    expect(spawned2).toEqual(["192.168.0.112"]);
  });
});

async function writeFakeBundle(root: string): Promise<void> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ version: "0.1.0" }),
    "package-lock.json": "{}",
    "apps/server/package.json": "{}",
    "apps/display/package.json": "{}",
    "apps/control-panel/package.json": "{}",
    "packages/shared/package.json": "{}",
    "apps/server/dist/index.js": "// server",
    "apps/server/dist/deployment/deployCli.js": "// cli",
    "apps/server/dist/deployment/mdnsPublisher.js": "// mdns",
    "apps/display/dist/index.html": "<html>display</html>",
    "apps/control-panel/dist/index.html": "<html>panel</html>",
    "packages/shared/dist/index.js": "// shared",
    "deployment/README.md": "# deployment",
    "deployment/systemd/miroli-core.service": "[Unit]",
    "deployment/chromium/display-start.sh": "#!/bin/sh",
    "deployment/env/miroli-core.env.example": "HOST=0.0.0.0",
    "deployment/scripts/lib.sh": "#!/bin/sh",
  };
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
}

describe("release bundle", () => {
  it("collects, verifies integrity, is idempotent, and refuses other shas", async () => {
    const source = await tempDir("miroli-bundle-src-");
    await writeFakeBundle(source);
    const out = join(await tempDir("miroli-bundle-out-"), "bundle");

    const created = collectRelease(source, out, SHA_A);
    expect(created.status).toBe("created");
    const manifest = verifyRelease(out);
    expect(manifest.sha).toBe(SHA_A);
    expect(buildManifest(out, SHA_A, "0.1.0").files["package.json"]).toBe(
      manifest.files["package.json"],
    );

    expect(collectRelease(source, out, SHA_A).status).toBe("existing");
    expect(() => collectRelease(source, out, SHA_B)).toThrow(/refusing to overwrite/);
  });

  it("refuses a damaged bundle and bundles containing local state", async () => {
    const source = await tempDir("miroli-bundle-src-");
    await writeFakeBundle(source);
    const out = join(await tempDir("miroli-bundle-out-"), "bundle");
    collectRelease(source, out, SHA_A);
    await writeFile(join(out, "package.json"), "tampered");
    expect(() => verifyRelease(out)).toThrow(/integrity mismatch|missing/);

    const dirty = await tempDir("miroli-bundle-src-");
    await writeFakeBundle(dirty);
    await mkdir(join(dirty, "data"), { recursive: true });
    await writeFile(join(dirty, "data", "access.json"), "{}");
    // data files are simply not collected (whitelist), so simulate a
    // hand-assembled bundle instead:
    const hand = join(await tempDir("miroli-bundle-out-"), "bundle");
    await writeFakeBundle(hand);
    await mkdir(join(hand, "data"), { recursive: true });
    await writeFile(join(hand, "data", "miroli.json"), "{}");
    const manifest = buildManifest(hand, SHA_A, "0.1.0");
    await writeFile(join(hand, "release.json"), JSON.stringify(manifest));
    expect(() => verifyRelease(hand)).toThrow(/must not contain/);
  });

  it("installed mode allows npm workspace links inside the release, rejects escapes (R2-F1)", async (ctx) => {
    const source = await tempDir("miroli-bundle-src-");
    await writeFakeBundle(source);
    const out = join(await tempDir("miroli-bundle-out-"), "bundle");
    collectRelease(source, out, SHA_A);
    try {
      await mkdir(join(out, "node_modules/@miroli"), { recursive: true });
      await symlink(join(out, "packages/shared"), join(out, "node_modules/@miroli/shared"));
      await mkdir(join(out, "node_modules/somepkg/test"), { recursive: true });
      await writeFile(join(out, "node_modules/somepkg/index.ts"), "export const x = 1;\n");
      await writeFile(join(out, "node_modules/somepkg/test/x.test.js"), "");
      await mkdir(join(out, "node_modules/.bin"), { recursive: true });
      await symlink(
        join(out, "node_modules/somepkg/index.ts"),
        join(out, "node_modules/.bin/somepkg"),
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") ctx.skip();
      throw error;
    }
    // Installed verification passes; shipped-bundle verification does not.
    expect(verifyRelease(out, { allowNodeModules: true }).sha).toBe(SHA_A);
    expect(() => verifyRelease(out)).toThrow(/node_modules/);
    // A dependency link escaping the release is refused in both modes.
    const outside = await tempDir("miroli-outside-");
    await symlink(outside, join(out, "node_modules/evil"));
    expect(() => verifyRelease(out, { allowNodeModules: true })).toThrow(/escapes the release/);
  });

  it("requires a built tree", async () => {
    const source = await tempDir("miroli-bundle-empty-");
    expect(() => collectRelease(source, join(source, "out"), SHA_A)).toThrow(/run npm run build/);
  });
});

describe("deployment shell scripts (Linux-only syntax checks)", () => {
  const scripts = [
    "lib.sh",
    "preflight.sh",
    "install-common.sh",
    "install-new.sh",
    "migrate-pilot.sh",
    "upgrade.sh",
    "rollback.sh",
    "verify.sh",
    "install-display.sh",
  ];
  const scriptsDir = join(process.cwd(), "..", "..", "deployment", "scripts");
  const startScript = join(process.cwd(), "..", "..", "deployment", "chromium", "display-start.sh");

  it("bash -n passes where bash exists", () => {
    try {
      execFileSync("bash", ["-c", "true"]);
    } catch {
      return; // no usable bash on this host: covered by Linux CI
    }
    for (const script of [...scripts.map((name) => join(scriptsDir, name)), startScript]) {
      expect(existsSync(script), script).toBe(true);
      // Git Bash on Windows wants POSIX separators for its arguments.
      execFileSync("bash", ["-n", script.split("\\").join("/")]);
    }
    // ShellCheck where available; its absence is not a failure here,
    // the dedicated CI step reports it explicitly.
    try {
      execFileSync("shellcheck", ["--version"], { encoding: "utf8" });
      for (const script of [...scripts.map((name) => join(scriptsDir, name)), startScript]) {
        execFileSync("shellcheck", [script]);
      }
    } catch {
      // unavailable or reported: Linux CI prints the reason
    }
  });

  it("systemd units carry the required hardening and restart bounds", async () => {
    const unitsDir = join(process.cwd(), "..", "..", "deployment", "systemd");
    const core = await readFile(join(unitsDir, "miroli-core.service"), "utf8");
    for (const expected of [
      "User=miroli-core",
      "Group=miroli-core",
      "/usr/bin/node /opt/miroli/core/current/apps/server/dist/index.js",
      "EnvironmentFile=/etc/miroli/core.env",
      "Restart=on-failure",
      "RestartSec=5",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ReadWritePaths=/var/lib/miroli/core",
      "StartLimitBurst=3",
      "TimeoutStopSec=15",
    ]) {
      expect(core).toContain(expected);
    }
    // F4: stock Node.js/V8 cannot run under MemoryDenyWriteExecute.
    expect(core).not.toContain("MemoryDenyWriteExecute=yes");
    expect(core).not.toContain("MIROLI_DEV_DISPLAY_IPS");
    const display = await readFile(join(unitsDir, "user", "miroli-display.service"), "utf8");
    expect(display).toContain("SyslogIdentifier=miroli-display");
    expect(display).toContain("ExecStart=%h/.local/share/miroli/display-start.sh");
    expect(display).not.toContain("UID=1000");
    // F10: no default.target autoload; labwc-autostart is the one path.
    expect(display).not.toContain("WantedBy=default.target");
  });

  it("display-start prepares the profile via the sibling helper; verify uses systemd/cgroup for the permanent Display (MC-003J5C-R1)", async () => {
    const start = await readFile(startScript, "utf8");
    expect(start).toContain("prepare-display-profile.py");
    expect(start).toContain("--password-store=basic"); // D16: kept working variant
    expect(start).not.toContain("--no-sandbox");
    expect(start).toContain("# Managed by miroli-core (MC-003J5C)");
    const scriptsDir = join(process.cwd(), "..", "..", "deployment", "scripts");
    const verify = await readFile(join(scriptsDir, "verify.sh"), "utf8");
    expect(verify).toContain("display_service_show");
    expect(verify).toContain("verify_display_instance");
    expect(verify).toContain("NOT VERIFIED");
    // The old misleading AUTO line (count 0 on the permanent install)
    // must not come back: flattened Chromium argv proves nothing.
    expect(verify).not.toContain("main Chromium processes with the Display profile of");
    const prep = await readFile(join(scriptsDir, "prepare-display-profile.py"), "utf8");
    expect(prep).toContain("# Managed by miroli-core (MC-003J5C)");
    expect(prep).toContain('"translate"');
  });
});
