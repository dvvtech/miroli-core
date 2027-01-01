/**
 * End-to-end deployment integration (MC-003J5B-R1 F12), Linux only.
 *
 * Runs the REAL compiled deployCli.js, the REAL shell installers and a
 * REAL collected bundle against isolated temp roots. System effects
 * (systemd, sudo, useradd, chown, npm, curl) are stubbed through PATH
 * shim scripts that log every call — no real machine state is touched.
 * Skipped entirely off Linux (Windows CI keeps the unit coverage).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectRelease } from "../src/deployment/packageRelease.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const REPO_ROOT = join(process.cwd(), "..", "..");
const DIST_CLI = join(REPO_ROOT, "apps/server/dist/deployment/deployCli.js");
const DIST_PUBLISHER = join(REPO_ROOT, "apps/server/dist/deployment/mdnsPublisher.js");
const SCRIPTS = join(REPO_ROOT, "deployment/scripts");

const linuxReady = process.platform === "linux" && existsSync(DIST_CLI);

function writeStub(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Harness {
  root: string;
  stubBin: string;
  stateDir: string;
  bundleA: string;
  bundleB: string;
  bundleC: string;
  coreRoot: string;
  dataDir: string;
  envFile: string;
  systemdDir: string;
  homeDir: string;
  backupDir: string;
  npmCacheDir: string;
}

const children: ChildProcess[] = [];
let h: Harness;

function makeStubBin(stateDir: string): string {
  const dir = join(stateDir, "bin");
  mkdirSync(dir, { recursive: true });
  const log = (name: string) => `echo "${name} $@" >> "$FAKE_STATE_DIR/${name}.log"`;
  writeStub(dir, "id", `if [ "$1" = "-u" ]; then echo 0; exit 0; fi\nexit 0\n`);
  writeStub(
    dir,
    "getent",
    [
      `if [ "$1" = "passwd" ]; then echo "miroli-core:x:999:999::/var/lib/miroli/core:/usr/sbin/nologin"; exit 0; fi`,
      `if [ "$1" = "group" ]; then echo "miroli-core:x:999:"; exit 0; fi`,
      `exit 2`,
    ].join("\n"),
  );
  writeStub(
    dir,
    "systemctl",
    [
      // Only mutating verbs are logged: read-only queries (is-active,
      // show) happen even in dry-run and must not count as changes.
      `case " $* " in *" daemon-reload "*|*" restart "*|*" start "*|*" enable "*) ${log("systemctl")} ;; esac`,
      `for a in "$@"; do case "$a" in is-active) ;; esac; done`,
      `case " $* " in *" is-active "*)`,
      `  case " $* " in *"--user"*) exit 1;; esac`,
      `  case " $* " in *miroli-core.service*) [ -f "$FAKE_STATE_DIR/permanent-active" ] && { echo active; exit 0; }; exit 1;; esac`,
      `  exit 1;;`,
      `esac`,
      `case " $* " in *" show "*) echo 0;; esac`,
      `exit 0`,
    ].join("\n"),
  );
  writeStub(dir, "sudo", `${log("sudo")}\nif [ "$1" = "-u" ]; then shift 2; fi\nexec "$@"\n`);
  writeStub(dir, "useradd", `${log("useradd")}\nexit 0\n`);
  // install wrapper: the runtime user does not exist in the sandbox, so
  // ownership flags are dropped and the real install binary runs.
  writeStub(
    dir,
    "install",
    [
      `out=""`,
      `while [ $# -gt 0 ]; do`,
      `  case "$1" in`,
      `    -o|-g) shift 2 ;;`,
      `    *) out="$out $1"; shift ;;`,
      `  esac`,
      `done`,
      // shellcheck disable=SC2086
      `exec /usr/bin/install $out`,
    ].join("\n"),
  );
  writeStub(dir, "chown", `${log("chown")}\nexit 0\n`);
  writeStub(
    dir,
    "npm",
    [
      log("npm"),
      `for a in "$@"; do`,
      `  if [ "$a" = "ci" ]; then mkdir -p node_modules; echo '{}' > node_modules/.fake-lock; fi`,
      `done`,
      `exit 0`,
    ].join("\n"),
  );
  writeStub(
    dir,
    "rsync",
    [
      `src=""; dst=""`,
      `for a in "$@"; do case "$a" in -*) ;; *) src="$dst"; dst="$a";; esac; done`,
      `mkdir -p "$dst"`,
      `cp -a "$src/." "$dst/"`,
    ].join("\n"),
  );
  writeStub(
    dir,
    "curl",
    [
      log("curl"),
      `url=""`,
      `for a in "$@"; do case "$a" in http*) url="$a";; esac; done`,
      `case "$url" in *"/api/v1/health"*)`,
      `  count_file="$FAKE_STATE_DIR/health-count"`,
      `  count=0; [ -f "$count_file" ] && count=$(cat "$count_file")`,
      `  count=$((count + 1)); echo "$count" > "$count_file"`,
      `  if [ -f "$FAKE_STATE_DIR/health-always-fail" ]; then exit 7; fi`,
      `  limit=0; [ -f "$FAKE_STATE_DIR/health-fail-until" ] && limit=$(cat "$FAKE_STATE_DIR/health-fail-until")`,
      `  [ "$count" -le "$limit" ] && exit 7`,
      `  echo '{"status":"ok"}'; exit 0;;`,
      `*) exit 7;;`,
      `esac`,
    ].join("\n"),
  );
  return dir;
}

function envFor(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${h.stubBin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: h.homeDir,
    FAKE_STATE_DIR: h.stateDir,
    MIROLI_CORE_ROOT: h.coreRoot,
    MIROLI_DATA_DIR: h.dataDir,
    MIROLI_ENV_FILE: h.envFile,
    MIROLI_SYSTEMD_DIR: h.systemdDir,
    MIROLI_BACKUP_DIR: h.backupDir,
    MIROLI_NPM_CACHE_DIR: h.npmCacheDir,
    MIROLI_NODE_BIN: process.execPath,
    npm_config_cache: join(h.stateDir, "npm-cache"),
    ...overrides,
  };
}

function runScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", [join(SCRIPTS, script), ...args], {
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function collectBundle(fromDir: string, name: string, sha: string): string {
  const out = join(h.root, name);
  collectRelease(fromDir, out, sha);
  return out;
}

function makeBundleVariant(base: string, name: string, sha: string, edit: string): string {
  const src = join(h.root, `${name}-src`);
  cpSync(base, src, { recursive: true });
  const entry = join(src, "apps/server/dist/index.js");
  writeFileSync(entry, `${readFileSync(entry, "utf8")}\n// ${edit}\n`);
  return collectBundle(src, name, sha);
}

function snapshotTree(roots: string[]): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) {
      lines.push(`absent:${dir}`);
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        lines.push(`link:${full}->${readlinkSync(full)}`);
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
        lines.push(`file:${full}:${statSync(full).mode}:${hash}`);
      }
    }
  };
  for (const root of roots) walk(root);
  return lines.join("\n");
}

function currentTarget(coreRoot: string): string {
  return readlinkSync(join(coreRoot, "current")).split("\\").join("/");
}

function launchFakePilot(pilotDir: string, listen: boolean): ChildProcess {
  const appDir = join(pilotDir, "app");
  const entryDir = join(appDir, "apps/server/dist");
  mkdirSync(entryDir, { recursive: true });
  const entry = join(entryDir, "index.js");
  writeFileSync(
    entry,
    [
      "const http = require('http');",
      "process.on('SIGTERM', () => process.exit(0));",
      "if (process.env.FAKE_LISTEN === '1') {",
      "  const s = http.createServer((req, res) => { res.statusCode = 500; res.end('x'); });",
      "  s.listen(3000);",
      "}",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const child = spawn(process.execPath, [entry], {
    cwd: appDir,
    env: { ...process.env, FAKE_LISTEN: listen ? "1" : "0" },
    stdio: "ignore",
  });
  children.push(child);
  return child;
}

async function expectExited(child: ChildProcess, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(child.exitCode).not.toBeNull();
}

describe.skipIf(!linuxReady)("deployment integration (Linux, stubbed system effects)", () => {
  beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), "miroli-j5-"));
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    h = {
      root,
      stubBin: makeStubBin(stateDir),
      stateDir,
      bundleA: "",
      bundleB: "",
      bundleC: "",
      coreRoot: join(root, "core"),
      dataDir: join(root, "data"),
      envFile: join(root, "etc", "miroli", "core.env"),
      systemdDir: join(root, "systemd"),
      homeDir: join(root, "home"),
      backupDir: join(root, "backups"),
      npmCacheDir: join(root, "npm-cache"),
    };
    mkdirSync(h.homeDir, { recursive: true });
    mkdirSync(h.dataDir, { recursive: true });
    h.bundleA = collectBundle(REPO_ROOT, "bundle-a", SHA_A);
    h.bundleB = makeBundleVariant(h.bundleA, "bundle-b", SHA_B, "release-b");
    h.bundleC = makeBundleVariant(h.bundleA, "bundle-c", SHA_C, "release-c");
  });

  afterAll(() => {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    // Restore permissions so cleanup works even after the copy-error case.
    spawnSync("chmod", ["-R", "u+rwx", h.root]);
    rmSync(h.root, { recursive: true, force: true });
  });

  it("1. new installation: prepares release, current layout, units, env; enables nothing", () => {
    const result = runScript("install-new.sh", [h.bundleA], envFor());
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    expect(existsSync(join(h.coreRoot, "releases", SHA_A, "apps/server/dist/index.js"))).toBe(true);
    expect(existsSync(join(h.systemdDir, "miroli-core.service"))).toBe(true);
    expect(readFileSync(join(h.systemdDir, "miroli-core.service"), "utf8")).toContain(
      "# Managed by miroli-core (MC-003J5B)",
    );
    expect(statSync(h.envFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(h.dataDir)).toEqual([]);
    const systemctlLog = readFileSync(join(h.stateDir, "systemctl.log"), "utf8");
    expect(systemctlLog).toContain("daemon-reload");
    expect(systemctlLog).not.toContain("enable");
  });

  it("2+3. CLI through current symlink verifies the installed release and reports its sha", () => {
    const cliThroughCurrent = join(h.coreRoot, "current/apps/server/dist/deployment/deployCli.js");
    const verified = spawnSync(
      process.execPath,
      [cliThroughCurrent, "verify-release", "--installed", join(h.coreRoot, "current")],
      { encoding: "utf8" },
    );
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain(`ok ${SHA_A}`);
    const sha = spawnSync(process.execPath, [cliThroughCurrent, "current-sha", h.coreRoot], {
      encoding: "utf8",
    });
    expect(sha.status).toBe(0);
    expect(sha.stdout.trim()).toBe(SHA_A);
  });

  it("4. upgrade A->B keeps A and records previous; 5. rollback restores code, keeps data", () => {
    const upgraded = runScript("upgrade.sh", [h.bundleB], envFor());
    expect(upgraded.status, upgraded.stderr || upgraded.stdout).toBe(0);
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_B}`);
    expect(existsSync(join(h.coreRoot, "releases", SHA_A))).toBe(true);
    expect(readFileSync(join(h.coreRoot, ".previous-release"), "utf8").trim()).toBe(SHA_A);

    const marker = join(h.dataDir, "miroli.json");
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, revision: 7 }));
    mkdirSync(join(h.dataDir, "access"), { recursive: true });
    writeFileSync(join(h.dataDir, "access/access.json"), '{"keep":"me"}');
    const before = readFileSync(marker, "utf8");

    const rolled = runScript("rollback.sh", ["previous"], envFor());
    expect(rolled.status, rolled.stderr || rolled.stdout).toBe(0);
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    expect(existsSync(join(h.coreRoot, "releases", SHA_B))).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe(before);
    expect(readFileSync(join(h.dataDir, "access/access.json"), "utf8")).toBe('{"keep":"me"}');
  });

  it("6. dry-run changes nothing (new install and migration)", () => {
    const pilotDir = join(h.root, "pilot-dry");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), '{"owner":true}');
    const dryCore = join(h.root, "core-dry");
    const dryData = join(h.root, "data-dry");
    const dryEnv = envFor({
      MIROLI_CORE_ROOT: dryCore,
      MIROLI_DATA_DIR: dryData,
      MIROLI_PILOT_DIR: pilotDir,
      MIROLI_ENV_FILE: join(h.root, "etc-dry", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-dry"),
      MIROLI_BACKUP_DIR: join(h.root, "backups-dry"),
    });
    const roots = [
      dryCore,
      dryData,
      join(h.root, "etc-dry"),
      join(h.root, "systemd-dry"),
      join(h.root, "backups-dry"),
    ];
    const before = snapshotTree(roots);
    const sysBefore = existsSync(join(h.stateDir, "systemctl.log"))
      ? readFileSync(join(h.stateDir, "systemctl.log"), "utf8")
      : "";
    const a = runScript("install-new.sh", [h.bundleB, "--dry-run"], dryEnv);
    expect(a.status, a.stderr || a.stdout).toBe(0);
    expect(a.stdout).toContain("DRY-RUN");
    const b = runScript("migrate-pilot.sh", [h.bundleB, "--dry-run"], dryEnv);
    expect(b.status, b.stderr || b.stdout).toBe(0);
    expect(b.stdout).toContain("DRY-RUN");
    expect(snapshotTree(roots)).toBe(before);
    const sysAfter = readFileSync(join(h.stateDir, "systemctl.log"), "utf8");
    expect(sysAfter).toBe(sysBefore);
  });

  it("7. migration stops a health-failing pilot by identity and preserves its data", async () => {
    const pilotDir = join(h.root, "pilot-live");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1,"revision":3}');
    writeFileSync(join(pilotDir, "data/access/access.json"), '{"owner":"pilot"}');
    const pilot = launchFakePilot(pilotDir, true);
    const env = envFor({
      MIROLI_CORE_ROOT: join(h.root, "core-mig"),
      MIROLI_DATA_DIR: join(h.root, "data-mig"),
      MIROLI_PILOT_DIR: pilotDir,
      MIROLI_ENV_FILE: join(h.root, "etc-mig", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-mig"),
      MIROLI_BACKUP_DIR: join(h.root, "backups-mig"),
    });
    const result = runScript("migrate-pilot.sh", [h.bundleA], env);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    await expectExited(pilot);
    const dataDir = join(h.root, "data-mig");
    expect(readFileSync(join(dataDir, "miroli.json"), "utf8")).toContain('"revision":3');
    expect(readFileSync(join(dataDir, "access/access.json"), "utf8")).toContain('"pilot"');
    expect(currentTarget(join(h.root, "core-mig"))).toBe(`releases/${SHA_A}`);
    const backups = readdirSync(join(h.root, "backups-mig"));
    expect(backups.some((name) => name.startsWith("miroli-core-pre-migrate-"))).toBe(true);
    expect(existsSync(join(pilotDir, "data/access/access.json"))).toBe(true);
  });

  it("8. ambiguous pilot identity: nothing is signalled, nothing is copied", async () => {
    const pilotDir = join(h.root, "pilot-amb");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const one = launchFakePilot(pilotDir, false);
    const two = launchFakePilot(pilotDir, false);
    const env = envFor({
      MIROLI_CORE_ROOT: join(h.root, "core-amb"),
      MIROLI_DATA_DIR: join(h.root, "data-amb"),
      MIROLI_PILOT_DIR: pilotDir,
      MIROLI_ENV_FILE: join(h.root, "etc-amb", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-amb"),
      MIROLI_BACKUP_DIR: join(h.root, "backups-amb"),
    });
    const result = runScript("migrate-pilot.sh", [h.bundleA], env);
    expect(result.status).not.toBe(0);
    expect(one.exitCode).toBeNull();
    expect(two.exitCode).toBeNull();
    expect(existsSync(join(h.root, "core-amb/current"))).toBe(false);
    one.kill("SIGKILL");
    two.kill("SIGKILL");
  });

  it("9. copy error aborts before switching current", () => {
    const pilotDir = join(h.root, "pilot-bad");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const badDir = join(pilotDir, "data/locked");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "secret.txt"), "x");
    chmodSync(badDir, 0o000);
    try {
      const core = join(h.root, "core-bad");
      const env = envFor({
        MIROLI_CORE_ROOT: core,
        MIROLI_DATA_DIR: join(h.root, "data-bad"),
        MIROLI_PILOT_DIR: pilotDir,
        MIROLI_ENV_FILE: join(h.root, "etc-bad", "core.env"),
        MIROLI_SYSTEMD_DIR: join(h.root, "systemd-bad"),
        MIROLI_BACKUP_DIR: join(h.root, "backups-bad"),
      });
      const result = runScript("migrate-pilot.sh", [h.bundleA], env);
      expect(result.status).not.toBe(0);
      expect(existsSync(join(core, "current"))).toBe(false);
    } finally {
      chmodSync(badDir, 0o755);
    }
  });

  it("10. foreign unit file and symlink parent are refused", () => {
    const systemdDir = join(h.root, "systemd-foreign");
    mkdirSync(systemdDir, { recursive: true });
    writeFileSync(join(systemdDir, "miroli-core.service"), "[Unit]\nDescription=foreign\n");
    const env = envFor({
      MIROLI_CORE_ROOT: join(h.root, "core-foreign"),
      MIROLI_DATA_DIR: join(h.root, "data-foreign"),
      MIROLI_SYSTEMD_DIR: systemdDir,
    });
    const result = runScript("install-new.sh", [h.bundleA], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("foreign");
    expect(existsSync(join(h.root, "core-foreign/current"))).toBe(false);

    const realBase = join(h.root, "real-base");
    mkdirSync(realBase, { recursive: true });
    const linkBase = join(h.root, "link-base");
    // symlink() via fs in a child node process to keep imports small.
    const linkResult = spawnSync(process.execPath, [
      "-e",
      `require('fs').symlinkSync(process.argv[1], process.argv[2])`,
      realBase,
      linkBase,
    ]);
    expect(linkResult.status).toBe(0);
    const env2 = envFor({
      MIROLI_CORE_ROOT: join(linkBase, "core"),
      MIROLI_DATA_DIR: join(h.root, "data-link"),
    });
    const result2 = runScript("install-new.sh", [h.bundleA], env2);
    expect(result2.status).not.toBe(0);
    expect(result2.stderr + result2.stdout).toContain("symlink");
  });

  it("11. insufficient space and inodes refuse via the real CLI", () => {
    const tooBytes = spawnSync(
      process.execPath,
      [DIST_CLI, "check-space", h.root, "999999999999"],
      { encoding: "utf8" },
    );
    expect(tooBytes.status).not.toBe(0);
    expect(tooBytes.stderr).toContain("insufficient disk space");
    const tooInodes = spawnSync(
      process.execPath,
      [DIST_CLI, "check-space", h.root, "1", "999999999999"],
      { encoding: "utf8" },
    );
    expect(tooInodes.status).not.toBe(0);
    expect(tooInodes.stderr).toContain("inodes");
    const estimate = spawnSync(
      process.execPath,
      [DIST_CLI, "estimate-space", h.root, "999999999999", "0", "0", "1000"],
      { encoding: "utf8" },
    );
    expect(estimate.status).not.toBe(0);
  });

  it("12. failed health after upgrade switch rolls the code back", () => {
    const countFile = join(h.stateDir, "health-count");
    const current = existsSync(countFile) ? Number(readFileSync(countFile, "utf8").trim()) : 0;
    writeFileSync(join(h.stateDir, "health-fail-until"), String(current + 5));
    const result = runScript("upgrade.sh", [h.bundleC], envFor());
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("rolled back");
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    expect(readFileSync(join(h.dataDir, "miroli.json"), "utf8")).toContain('"revision":7');
    rmSync(join(h.stateDir, "health-fail-until"), { force: true });
  });

  it("13. display install leaves autostart alone until explicitly enabled (once)", () => {
    const home = join(h.root, "home-display");
    const autostart = join(home, ".config/labwc/autostart");
    mkdirSync(join(home, ".config/labwc"), { recursive: true });
    writeFileSync(autostart, "#!/bin/sh\nexec my-thing &\n");
    chmodSync(autostart, 0o640);
    const cli = join(h.bundleA, "apps/server/dist/deployment/deployCli.js");
    const env = envFor({ HOME: home, MIROLI_DEPLOY_CLI: cli });
    const installed = runScript("install-display.sh", [], env);
    expect(installed.status, installed.stderr || installed.stdout).toBe(0);
    expect(existsSync(join(home, ".config/systemd/user/miroli-display.service"))).toBe(true);
    expect(readFileSync(autostart, "utf8")).toBe("#!/bin/sh\nexec my-thing &\n");

    for (let i = 0; i < 2; i++) {
      const enabled = runScript("install-display.sh", ["--enable-autostart"], env);
      expect(enabled.status, enabled.stderr || enabled.stdout).toBe(0);
    }
    const afterEnable = readFileSync(autostart, "utf8");
    expect(afterEnable.split("systemctl --user start miroli-display.service")).toHaveLength(2);
    expect(afterEnable).toContain("exec my-thing &");
    expect(statSync(autostart).mode & 0o777).toBe(0o640);

    const disabled = runScript("install-display.sh", ["--disable-autostart"], env);
    expect(disabled.status, disabled.stderr || disabled.stdout).toBe(0);
    const afterDisable = readFileSync(autostart, "utf8");
    expect(afterDisable).not.toContain("miroli-display");
    expect(afterDisable).toContain("exec my-thing &");
  });

  it("14. mDNS publisher stays alive with no announcements and exits on SIGTERM", async () => {
    const child = spawn(process.execPath, [DIST_PUBLISHER], {
      env: {
        ...process.env,
        MIROLI_PANEL_HOSTNAME: "miroli-x.local",
        MIROLI_PANEL_EXCLUDED_ADDRESSES: "192.0.2.1",
      },
      stdio: "ignore",
    });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    await expectExited(child);
  });
});
