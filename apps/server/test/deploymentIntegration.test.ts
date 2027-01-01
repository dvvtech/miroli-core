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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir, userInfo } from "node:os";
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
  writeStub(
    dir,
    "id",
    [
      `if [ "$1" = "-u" ] && [ -n "$2" ]; then echo "\${FAKE_NAMED_UID:-0}"; exit 0; fi`,
      `if [ "$1" = "-u" ]; then echo "\${FAKE_SELF_UID:-0}"; exit 0; fi`,
      `if [ "$1" = "-un" ]; then echo "\${FAKE_SELF_NAME:-}"; exit 0; fi`,
      `exit 0`,
    ].join("\n"),
  );
  writeStub(
    dir,
    "getent",
    [
      `if [ "$1" = "passwd" ] && [ -n "\${FAKE_DISPLAY_HOME:-}" ] && [ "$2" = "\${FAKE_SELF_NAME:-}" ]; then echo "$2:x:\${FAKE_SELF_UID:-0}:\${FAKE_SELF_UID:-0}::$FAKE_DISPLAY_HOME:/bin/sh"; exit 0; fi`,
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
      `case " $* " in *" daemon-reload "*|*" restart "*|*" start "*|*" enable "*|*" reset-failed "*) ${log("systemctl")} ;; esac`,
      // Restart really (re)starts the fake backend through `current`
      // (R3-F1 adapters must not fake confirmation): a genuine Node
      // process with cwd=core/current and entrypoint via current.
      `case " $* " in *" restart "*miroli-core.service*)`,
      `  if [ -f "$FAKE_STATE_DIR/fail-restart-core-once" ]; then rm -f "$FAKE_STATE_DIR/fail-restart-core-once"; exit 1; fi`,
      `  if [ -f "$FAKE_STATE_DIR/fail-restart-core-always" ]; then exit 1; fi`,
      `  if [ -f "$FAKE_STATE_DIR/no-spawn-on-restart" ]; then exit 0; fi`,
      `  oldpid=$(cat "$FAKE_STATE_DIR/main-pid" 2>/dev/null || echo "")`,
      `  case "$oldpid" in ''|*[!0-9]*|0) ;; *) kill "$oldpid" 2>/dev/null || true; i=0; while kill -0 "$oldpid" 2>/dev/null && [ "$i" -lt 30 ]; do sleep 0.1; i=$((i+1)); done; kill -9 "$oldpid" 2>/dev/null || true;; esac`,
      `  ( cd "$MIROLI_CORE_ROOT/current" || exit 1`,
      `    PORT=3000 HOST=127.0.0.1 MIROLI_DATA_DIR="$MIROLI_DATA_DIR" nohup "$MIROLI_NODE_BIN" "$MIROLI_CORE_ROOT/current/apps/server/dist/index.js" >"$FAKE_STATE_DIR/backend.log" 2>&1 &`,
      `    echo $! > "$FAKE_STATE_DIR/main-pid" )`,
      `  exit 0;;`,
      `esac`,
      `case " $* " in *" restart "*miroli-mdns.service*)`,
      `  if [ -f "$FAKE_STATE_DIR/fail-restart-mdns" ]; then exit 1; fi;;`,
      `esac`,
      `pid_alive() { p=$(cat "$FAKE_STATE_DIR/main-pid" 2>/dev/null || echo ""); case "$p" in ''|*[!0-9]*|0) return 1;; esac; kill -0 "$p" 2>/dev/null; }`,
      `case " $* " in *" is-active "*)`,
      `  count=0; [ -f "$FAKE_STATE_DIR/is-active-count" ] && count=$(cat "$FAKE_STATE_DIR/is-active-count"); count=$((count+1)); echo "$count" > "$FAKE_STATE_DIR/is-active-count"`,
      `  case " $* " in *"--user"*) if [ -f "$FAKE_STATE_DIR/display-user-active" ]; then echo active; exit 0; fi; exit 1;; esac`,
      `  case " $* " in *miroli-core.service*)`,
      `    if [ -f "$FAKE_STATE_DIR/state-changed-active" ] && [ "$count" -ge 2 ]; then echo active; exit 0; fi`,
      `    if pid_alive; then echo active; exit 0; fi`,
      `    if [ -f "$FAKE_STATE_DIR/permanent-active" ]; then echo active; exit 0; fi; exit 1;; esac`,
      `  exit 1;;`,
      `esac`,
      `case " $* " in *" show "*)`,
      `  case " $* " in *"--user"*)`,
      `    case " $* " in`,
      `      *MainPID*) if [ -f "$FAKE_STATE_DIR/display-main-pid" ]; then cat "$FAKE_STATE_DIR/display-main-pid"; else echo 0; fi;;`,
      `      *ControlGroup*) if [ -f "$FAKE_STATE_DIR/display-cg" ]; then cat "$FAKE_STATE_DIR/display-cg"; else echo ""; fi;;`,
      `      *) echo inactive;;`,
      `    esac`,
      `    exit 0;;`,
      `  esac`,
      `  case " $* " in *MainPID*) if [ -f "$FAKE_STATE_DIR/main-pid" ]; then cat "$FAKE_STATE_DIR/main-pid"; else echo 0; fi;;`,
      `  *) if pid_alive || [ -f "$FAKE_STATE_DIR/permanent-active" ]; then echo active; else echo inactive; fi;; esac;;`,
      `esac`,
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
      // Delayed termination (R2-F5): migration must wait, not assume.
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500));",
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

/** Stop any stub-spawned backend from earlier scenarios (shared stub state). */
function killStubBackend(): void {
  try {
    const pidFile = join(h.stateDir, "main-pid");
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      rmSync(pidFile, { force: true });
    }
  } catch {
    // already gone
  }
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
    // Test bundles carry a deterministic fake entrypoint (a bare
    // setInterval process): confirm_running_release (R3-F1) needs a
    // genuine Node process with the exact release argv/cwd/UID, but
    // binding real server sockets from the stub creates shutdown
    // races. The full real-entry production bundle is exercised for
    // npm ci/verify separately (test 14 + local smoke in R2).
    const realBundleA = collectBundle(REPO_ROOT, "bundle-a-real", SHA_A);
    const fakeSrc = join(root, "bundle-a-fake-src");
    cpSync(realBundleA, fakeSrc, { recursive: true });
    writeFileSync(join(fakeSrc, "apps/server/dist/index.js"), "setInterval(() => {}, 1000);\n");
    h.bundleA = collectBundle(fakeSrc, "bundle-a", SHA_A);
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
    // Real backend processes spawned by the systemctl stub.
    try {
      const pidFile = join(h.stateDir, "main-pid");
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      }
    } catch {
      // already gone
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
    killStubBackend();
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
    killStubBackend();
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
    killStubBackend();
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

  it("14. real npm ci into an isolated bundle copy, then verify --installed (R2-F1)", () => {
    const iso = join(h.root, "iso-real");
    cpSync(h.bundleA, iso, { recursive: true });
    const ci = spawnSync(
      "npm",
      ["ci", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"],
      {
        cwd: iso,
        // Real npm from the toolchain, NOT the PATH stub used elsewhere.
        env: {
          ...process.env,
          PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          npm_config_cache: join(h.stateDir, "npm-real-cache"),
        },
        encoding: "utf8",
        timeout: 600_000,
      },
    );
    expect(ci.status, `${ci.stderr ?? ""}`.slice(-3000)).toBe(0);
    expect(existsSync(join(iso, "node_modules/@miroli/shared"))).toBe(true);
    const cli = join(iso, "apps/server/dist/deployment/deployCli.js");
    for (let attempt = 0; attempt < 2; attempt++) {
      const verified = spawnSync(process.execPath, [cli, "verify-release", "--installed", iso], {
        encoding: "utf8",
      });
      expect(verified.status, verified.stderr).toBe(0);
      expect(verified.stdout).toContain(`ok ${SHA_A}`);
    }
    const strict = spawnSync(process.execPath, [cli, "verify-release", iso], { encoding: "utf8" });
    expect(strict.status).not.toBe(0);
    const resolved = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import('@miroli/shared').then(m => console.log(typeof m.SOCKET_EVENTS))",
      ],
      { cwd: iso, encoding: "utf8" },
    );
    expect(resolved.status, resolved.stderr).toBe(0);
    expect(resolved.stdout).toContain("object");
  }, 600_000);

  it("15. main-process identity: through current, direct path, stale switch, foreign, absent (R2-F2)", async () => {
    const core = join(h.root, "core-mainproc");
    const dataDir = join(h.root, "data-mainproc");
    mkdirSync(dataDir, { recursive: true });
    const script = '"use strict"; setInterval(() => {}, 1000);\n';
    for (const sha of [SHA_A, SHA_B]) {
      const dir = join(core, "releases", sha, "apps/server/dist");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.js"), script);
    }
    symlinkSync(join("releases", SHA_A), join(core, "current"));
    const uid = process.getuid?.() ?? 0;
    const verify = (pid: number, targetCore = core) => {
      const r = spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${SCRIPTS}" MIROLI_CORE_ROOT="${targetCore}"; . "${SCRIPTS}/lib.sh"; verify_main_process ${pid} ${uid}`,
        ],
        { encoding: "utf8" },
      );
      return { status: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    };
    const spawnProc = (args: string[], cwd: string) => {
      const child = spawn(process.execPath, args, { cwd, stdio: "ignore" });
      children.push(child);
      return child;
    };
    await new Promise((resolve) => setTimeout(resolve, 50));
    const throughCurrent = spawnProc(
      [join(core, "current/apps/server/dist/index.js")],
      join(core, "current"),
    );
    const direct = spawnProc(
      [join(core, "releases", SHA_A, "apps/server/dist/index.js")],
      join(core, "current"),
    );
    const foreign = spawnProc(["-e", "setInterval(() => {}, 1000)"], core);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(verify(throughCurrent.pid!).out).toContain(`ok ${SHA_A}`);
    expect(verify(direct.pid!).out).toContain(`ok ${SHA_A}`);
    expect(verify(foreign.pid!).status).not.toBe(0);

    // Switch current while the through-current process still runs:
    // it must now be reported as not running the current release.
    rmSync(join(core, "current"));
    symlinkSync(join("releases", SHA_B), join(core, "current"));
    const stale = verify(throughCurrent.pid!);
    expect(stale.status).not.toBe(0);
    expect(stale.out).toMatch(/fail/);
    const directStale = verify(direct.pid!);
    expect(directStale.status).not.toBe(0);

    const emptyCore = join(h.root, "core-empty");
    mkdirSync(emptyCore, { recursive: true });
    expect(verify(direct.pid!, emptyCore).status).not.toBe(0);

    for (const child of [throughCurrent, direct, foreign]) child.kill("SIGKILL");
  });

  it("16. pilot exact-argv regressions and chromium classification (R2-F5)", async () => {
    const pilotDir = join(h.root, "pilot-argv");
    const appDir = join(pilotDir, "app");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const entry = join(appDir, "apps/server/dist/index.js");
    mkdirSync(join(appDir, "apps/server/dist"), { recursive: true });
    const body = "setInterval(() => {}, 1000);\n";
    writeFileSync(entry, body);
    writeFileSync(`${entry}.evil`, body);
    const uid = process.getuid?.() ?? 0;
    const matches = (pid: number, expectedUid = uid) =>
      spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${SCRIPTS}"; export MIROLI_PILOT_DIR="${pilotDir}"; . "${SCRIPTS}/lib.sh"; pilot_process_matches ${pid} ${expectedUid}`,
        ],
        { encoding: "utf8" },
      ).stdout.trim();
    // pilot_process_matches derives UID from the pilot dir; the
    // wrong-UID case goes through proc-check.py directly below.
    const good = spawn(process.execPath, [entry], { cwd: appDir, stdio: "ignore" });
    const suffix = spawn(process.execPath, [`${entry}.evil`], { cwd: appDir, stdio: "ignore" });
    const flagValue = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", entry], {
      cwd: appDir,
      stdio: "ignore",
    });
    children.push(good, suffix, flagValue);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(matches(good.pid!)).toBe("match");
    expect(matches(suffix.pid!)).toBe("no");
    expect(matches(flagValue.pid!)).toBe("no");
    const wrongUid = spawnSync(
      "python3",
      [
        join(SCRIPTS, "proc-check.py"),
        "backend",
        String(good.pid!),
        entry,
        pilotDir,
        String(uid + 4242),
      ],
      { encoding: "utf8" },
    );
    expect(wrongUid.stdout.trim()).toBe("no");
    for (const child of [good, suffix, flagValue]) child.kill("SIGKILL");

    const classify = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util,sys",
          `spec=importlib.util.spec_from_file_location('pc', sys.argv[1])`,
          "m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
          "p='/home/dvv/miroli-core-pilot/chromium'",
          "print(m.chromium_classify(['chromium','--kiosk','--user-data-dir='+p],'chromium',1000,1000,p))",
          "print(m.chromium_classify(['chromium','--type=renderer','--user-data-dir='+p],'chromium',1000,1000,p))",
          "print(m.chromium_classify(['chromium','--type=zygote','--user-data-dir',p],'chromium',1000,1000,p))",
          "print(m.chromium_classify(['chromium','--user-data-dir='+p+'-evil'],'chromium',1000,1000,p))",
          "print(m.chromium_classify(['chromium','--user-data-dir='+p],'chromium',1001,1000,p))",
        ].join("\n"),
        join(SCRIPTS, "proc-check.py"),
      ],
      { encoding: "utf8" },
    );
    expect(classify.status, classify.stderr).toBe(0);
    expect(classify.stdout.trim().split("\n")).toEqual(["main", "child", "child", "None", "None"]);
  });

  it("17. upgrade failure handling: restart-once rolls back, mDNS failure tolerated, always-fail diagnosed (R2-F3)", () => {
    // (a) first restart fails -> guarded rollback to A succeeds.
    writeFileSync(join(h.stateDir, "fail-restart-core-once"), "");
    const once = runScript("upgrade.sh", [h.bundleB], envFor());
    expect(once.status).not.toBe(0);
    expect(once.stderr + once.stdout).toContain("rolled back");
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);

    // (b) mDNS restart failure alone does not fail a healthy Backend.
    writeFileSync(join(h.stateDir, "fail-restart-mdns"), "");
    const mdns = runScript("upgrade.sh", [h.bundleB], envFor());
    expect(mdns.status, mdns.stderr || mdns.stdout).toBe(0);
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_B}`);
    rmSync(join(h.stateDir, "fail-restart-mdns"), { force: true });
    const back = runScript("rollback.sh", ["previous"], envFor());
    expect(back.status, back.stderr || back.stdout).toBe(0);
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);

    // (c) every restart fails -> rollback switches code back, then
    // reports a diagnosed recovery state instead of claiming success.
    writeFileSync(join(h.stateDir, "fail-restart-core-always"), "");
    const always = runScript("upgrade.sh", [h.bundleB], envFor());
    expect(always.status).not.toBe(0);
    expect(always.stderr + always.stdout).toContain("recovery needed");
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    rmSync(join(h.stateDir, "fail-restart-core-always"), { force: true });
    expect(readFileSync(join(h.dataDir, "miroli.json"), "utf8")).toContain('"revision":7');
  });

  it("18. TCP listener accepting without HTTP blocks migration (R2-F4)", async () => {
    const pilotDir = join(h.root, "pilot-squat");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    // Free the port from any stub-spawned backend of earlier tests.
    try {
      const pidFile = join(h.stateDir, "main-pid");
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
        rmSync(pidFile, { force: true });
      }
    } catch {
      // already gone
    }
    const squatter = createServer((socket) => {
      socket.on("data", () => undefined);
    });
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          squatter.once("error", reject);
          squatter.listen(3000, "127.0.0.1", resolve);
        });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    try {
      const env = envFor({
        MIROLI_CORE_ROOT: join(h.root, "core-squat"),
        MIROLI_DATA_DIR: join(h.root, "data-squat"),
        MIROLI_PILOT_DIR: pilotDir,
        MIROLI_ENV_FILE: join(h.root, "etc-squat", "core.env"),
        MIROLI_SYSTEMD_DIR: join(h.root, "systemd-squat"),
        MIROLI_BACKUP_DIR: join(h.root, "backups-squat"),
      });
      const result = runScript("migrate-pilot.sh", [h.bundleA], env);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("listening");
      expect(existsSync(join(h.root, "core-squat/current"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  });

  it("19. upgrade --dry-run with a not-yet-installed release changes nothing (R2-F6)", () => {
    const core = join(h.root, "core-dryup");
    const data = join(h.root, "data-dryup");
    mkdirSync(data, { recursive: true });
    const env = envFor({
      MIROLI_CORE_ROOT: core,
      MIROLI_DATA_DIR: data,
      MIROLI_ENV_FILE: join(h.root, "etc-dryup", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-dryup"),
    });
    const installed = runScript("install-new.sh", [h.bundleA], env);
    expect(installed.status, installed.stderr || installed.stdout).toBe(0);
    expect(currentTarget(core)).toBe(`releases/${SHA_A}`);
    const before = snapshotTree([join(core, "releases"), join(core, "current")]);
    const dry = runScript("upgrade.sh", [h.bundleB, "--dry-run"], env);
    expect(dry.status, dry.stderr || dry.stdout).toBe(0);
    expect(dry.stdout).toContain("DRY-RUN");
    expect(currentTarget(core)).toBe(`releases/${SHA_A}`);
    expect(existsSync(join(core, "releases", SHA_B))).toBe(false);
    expect(snapshotTree([join(core, "releases"), join(core, "current")])).toBe(before);
  });

  it("20. installation lock contention and foreign display-start.sh are refused (R2-F7)", () => {
    mkdirSync(join(h.coreRoot, ".install.lock.d"), { recursive: true });
    try {
      const locked = runScript("upgrade.sh", [h.bundleB], envFor());
      expect(locked.status).not.toBe(0);
      expect(locked.stderr + locked.stdout).toContain("lock");
      expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    } finally {
      rmSync(join(h.coreRoot, ".install.lock.d"), { recursive: true, force: true });
    }

    const home = join(h.root, "home-foreign-start");
    const target = join(home, ".local/share/miroli/display-start.sh");
    mkdirSync(join(home, ".local/share/miroli"), { recursive: true });
    writeFileSync(target, "#!/bin/sh\necho foreign\n");
    const env = envFor({
      HOME: home,
      MIROLI_DEPLOY_CLI: join(h.bundleA, "apps/server/dist/deployment/deployCli.js"),
    });
    const result = runScript("install-display.sh", [], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("foreign");
    expect(readFileSync(target, "utf8")).toContain("echo foreign");
  });

  it("21. confirm_running_release rejects unknown/non-numeric/absent/wrong processes (R3-F1)", async () => {
    const confirm = (sha: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${SCRIPTS}"; . "${SCRIPTS}/install-common.sh"; confirm_running_release "${sha}"`,
        ],
        { env: envFor(), encoding: "utf8", timeout: 60_000 },
      );
    const pidFile = join(h.stateDir, "main-pid");
    const expectFail = (content: string | null, note: string) => {
      if (content === null) rmSync(pidFile, { force: true });
      else writeFileSync(pidFile, content);
      const r = confirm(SHA_A);
      expect(r.status, note).not.toBe(0);
    };
    expectFail("0", "MainPID=0");
    expectFail("", "empty MainPID");
    expectFail("invalid", "non-numeric MainPID");
    expectFail("99999999", "absent PID");

    // Healthy stub-HTTP + a foreign process: upgrade must NOT report success.
    const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: h.coreRoot,
      stdio: "ignore",
    });
    children.push(foreign);
    writeFileSync(join(h.stateDir, "no-spawn-on-restart"), "");
    writeFileSync(pidFile, String(foreign.pid));
    const upgraded = runScript("upgrade.sh", [h.bundleB], envFor());
    expect(upgraded.status).not.toBe(0);
    expect(upgraded.stderr + upgraded.stdout).toContain("recovery needed");
    expect(currentTarget(h.coreRoot)).toBe(`releases/${SHA_A}`);
    rmSync(join(h.stateDir, "no-spawn-on-restart"), { force: true });
    foreign.kill("SIGKILL");
    rmSync(pidFile, { force: true });
  }, 180_000);

  it("22. process scan diagnostic errors are never read as 'no processes' (R3-F3)", async () => {
    const pilotDir = join(h.root, "pilot-diag");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const entryDir = join(pilotDir, "app/apps/server/dist");
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(join(entryDir, "index.js"), "setInterval(() => {}, 1000);\n");

    const runFind = (scriptsDir: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${scriptsDir}"; export MIROLI_PILOT_DIR="${pilotDir}"; . "${SCRIPTS}/lib.sh"; find_pilot_backend || echo rc=$?`,
        ],
        { encoding: "utf8" },
      );
    // Confirmed absence with the real checker: rc=1.
    expect(runFind(SCRIPTS).stdout).toContain("rc=1");
    // Missing checker: rc=3 (diagnostic error), not rc=1.
    const emptyDir = join(h.root, "no-scripts");
    mkdirSync(emptyDir, { recursive: true });
    expect(runFind(emptyDir).stdout).toContain("rc=3");
    // Checker exiting nonzero: rc=3.
    const exitDir = join(h.root, "bad-scripts-exit");
    mkdirSync(exitDir, { recursive: true });
    writeFileSync(join(exitDir, "proc-check.py"), "import sys; sys.exit(3)\n");
    expect(runFind(exitDir).stdout).toContain("rc=3");
    // Checker printing garbage: rc=3 (validation), not a pid list.
    const garbageDir = join(h.root, "bad-scripts-garbage");
    mkdirSync(garbageDir, { recursive: true });
    writeFileSync(join(garbageDir, "proc-check.py"), "print('garbage')\n");
    expect(runFind(garbageDir).stdout).toContain("rc=3");

    // Exact kind/pid pairing: main 123 must not match main 1234.
    const contains = (scan: string, pid: number) =>
      spawnSync(
        "bash",
        [
          "-c",
          `. "${SCRIPTS}/lib.sh"; chromium_scan_contains "$1" main "$2"`,
          "bash",
          scan,
          String(pid),
        ],
        { encoding: "utf8" },
      ).status;
    expect(contains("main 1234 child 99", 123)).not.toBe(0);
    expect(contains("main 1234 child 99", 1234)).toBe(0);
    expect(contains("child 123 main 1234", 123)).not.toBe(0);
  });

  it("23. dry-run compatibility is really checked (upgrade/rollback/migration) (R3-F4)", () => {
    const dataFile = join(h.dataDir, "miroli.json");
    const original = readFileSync(dataFile, "utf8");
    const roots = [join(h.coreRoot, "releases"), join(h.coreRoot, "current"), h.dataDir];
    try {
      // Compatible upgrade dry-run (schema 1).
      const before = snapshotTree(roots);
      const okDry = runScript("upgrade.sh", [h.bundleB, "--dry-run"], envFor());
      expect(okDry.status, okDry.stderr || okDry.stdout).toBe(0);
      expect(snapshotTree(roots)).toBe(before);

      // Incompatible upgrade dry-run (schema 99): refused, unchanged.
      writeFileSync(dataFile, '{"schemaVersion":99}');
      const beforeBad = snapshotTree(roots);
      const badDry = runScript("upgrade.sh", [h.bundleB, "--dry-run"], envFor());
      expect(badDry.status).not.toBe(0);
      expect(badDry.stderr + badDry.stdout).toContain("compatibility");
      expect(snapshotTree(roots)).toBe(beforeBad);

      // Incompatible rollback dry-run to B.
      const badRollback = runScript("rollback.sh", [SHA_B, "--dry-run"], envFor());
      expect(badRollback.status).not.toBe(0);
      expect(snapshotTree(roots)).toBe(beforeBad);

      // Unconfirmed (no schemaVersion at all).
      writeFileSync(dataFile, '{"revision":1}');
      const unconfirmed = runScript("upgrade.sh", [h.bundleB, "--dry-run"], envFor());
      expect(unconfirmed.status).not.toBe(0);
    } finally {
      writeFileSync(dataFile, original);
    }

    // Incompatible migration dry-run checks the PILOT data.
    killStubBackend();
    const pilotDir = join(h.root, "pilot-badcompat");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":99}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const migEnv = envFor({
      MIROLI_CORE_ROOT: join(h.root, "core-badcompat"),
      MIROLI_DATA_DIR: join(h.root, "data-badcompat"),
      MIROLI_PILOT_DIR: pilotDir,
      MIROLI_ENV_FILE: join(h.root, "etc-badcompat", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-badcompat"),
      MIROLI_BACKUP_DIR: join(h.root, "backups-badcompat"),
    });
    const migRoots = [
      join(h.root, "core-badcompat"),
      join(h.root, "data-badcompat"),
      join(h.root, "backups-badcompat"),
    ];
    const migBefore = snapshotTree(migRoots);
    const migDry = runScript("migrate-pilot.sh", [h.bundleA, "--dry-run"], migEnv);
    expect(migDry.status).not.toBe(0);
    expect(migDry.stderr + migDry.stdout).toContain("compatibility");
    expect(snapshotTree(migRoots)).toBe(migBefore);
  });

  it("24. lock revalidation, signal termination and release (R3-F6)", async () => {
    // State changes between the pre-lock check and the under-lock
    // recheck: the stub's is-active flips to active on the 2nd call.
    killStubBackend();
    rmSync(join(h.stateDir, "is-active-count"), { force: true });
    writeFileSync(join(h.stateDir, "state-changed-active"), "");
    const pilotDir = join(h.root, "pilot-recheck");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    try {
      const env = envFor({
        MIROLI_CORE_ROOT: join(h.root, "core-recheck"),
        MIROLI_DATA_DIR: join(h.root, "data-recheck"),
        MIROLI_PILOT_DIR: pilotDir,
        MIROLI_ENV_FILE: join(h.root, "etc-recheck", "core.env"),
        MIROLI_SYSTEMD_DIR: join(h.root, "systemd-recheck"),
        MIROLI_BACKUP_DIR: join(h.root, "backups-recheck"),
      });
      const result = runScript("migrate-pilot.sh", [h.bundleA], env);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain("already active");
      expect(existsSync(join(h.root, "core-recheck/current"))).toBe(false);
    } finally {
      rmSync(join(h.stateDir, "state-changed-active"), { force: true });
      rmSync(join(h.stateDir, "is-active-count"), { force: true });
    }

    // SIGTERM during a locked operation: exit 143, lock released,
    // no subsequent mutation (marker after the sleep is never created).
    const lockCore = join(h.root, "core-signal");
    const marker = join(h.root, "signal-marker");
    const child = spawn(
      "bash",
      [
        "-c",
        `export MIROLI_SCRIPTS_DIR="${SCRIPTS}" MIROLI_CORE_ROOT="${lockCore}"; . "${SCRIPTS}/lib.sh"; acquire_install_lock; sleep 10; touch "${marker}"`,
      ],
      { env: envFor({ MIROLI_CORE_ROOT: lockCore }), stdio: "ignore" },
    );
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(existsSync(join(lockCore, ".install.lock.d"))).toBe(true);
    child.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolve) =>
      child.on("exit", (code) => resolve(code)),
    );
    expect(exitCode).toBe(143);
    expect(existsSync(join(lockCore, ".install.lock.d"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }, 180_000);

  it("25. check-port node:net semantics: listeners block, TIME_WAIT does not (R4-F2)", async () => {
    const checkPort = (host: string, port: number) =>
      spawnSync(process.execPath, [join(SCRIPTS, "check-port.mjs"), host, String(port)], {
        encoding: "utf8",
      });
    const expectState = (host: string, port: number, state: string, code: number) => {
      const r = checkPort(host, port);
      expect(r.stdout.trim(), `${host}:${port}`).toBe(state);
      expect(r.status).toBe(code);
    };
    const listen = async (host: string, port: number) => {
      const server = createServer((socket) => socket.on("data", () => undefined));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return server;
    };

    expectState("0.0.0.0", 3211, "free", 1);

    let server = await listen("127.0.0.1", 3212);
    expectState("0.0.0.0", 3212, "listening", 0);
    server.close();

    server = await listen("127.0.0.2", 3213);
    expectState("0.0.0.0", 3213, "listening", 0);
    expectState("127.0.0.1", 3213, "free", 1);
    server.close();

    server = await listen("0.0.0.0", 3214);
    expectState("0.0.0.0", 3214, "listening", 0);
    server.close();

    const lan = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
    if (lan !== undefined) {
      server = await listen(lan, 3215);
      expectState(lan, 3215, "listening", 0);
      expectState("0.0.0.0", 3215, "listening", 0);
      server.close();
    }

    try {
      server = await listen("::1", 3216);
      expectState("::1", 3216, "listening", 0);
      server.close();
    } catch {
      // No IPv6 loopback on this host: subcase skipped by environment.
    }

    // TIME_WAIT: server accepts, destroys the connection, closes the
    // listener. Node can listen again immediately (SO_REUSEADDR), so
    // the check must agree with a real Node listen (R4-F2 core case).
    const timewaitServer = createServer((socket) => {
      socket.on("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => timewaitServer.listen(3217, "0.0.0.0", resolve));
    const { connect } = await import("node:net");
    const client = connect(3217, "127.0.0.1");
    await new Promise<void>((resolve) => client.once("connect", resolve));
    client.write("x");
    await new Promise((resolve) => setTimeout(resolve, 250));
    client.destroy();
    await new Promise<void>((resolve) => timewaitServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expectState("0.0.0.0", 3217, "free", 1);
    const relistened = await listen("0.0.0.0", 3217);
    relistened.close();

    // Unresolvable host is unknown, never free.
    const unknown = checkPort("nonexistent-host.invalid", 3218);
    expect(unknown.stdout.trim()).toBe("unknown");
    expect(unknown.status).toBe(2);
  }, 120_000);

  it("26. chromium scan handles real multiline output and pre-diagnosis (R4-F1)", async () => {
    killStubBackend();
    const pilotDir = join(h.root, "pilot-chromium");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const profile = join(pilotDir, "chromium");
    mkdirSync(profile, { recursive: true });
    const fakeBin = join(h.root, "fakebin");
    mkdirSync(fakeBin, { recursive: true });
    const chromiumExe = join(fakeBin, "chromium");
    cpSync(process.execPath, chromiumExe);
    chmodSync(chromiumExe, 0o755);
    const mainScript = join(h.root, "fake-chromium-main.cjs");
    writeFileSync(
      mainScript,
      [
        "const { spawn } = require('child_process');",
        "const token = process.argv[2];",
        "const exe = process.argv[3];",
        "const dir = token.split('=')[1];",
        "const kids = [",
        // '--' stops node itself from eating --type as its own option.
        "  spawn(exe, ['-e', 'setInterval(() => {}, 1000)', '--', '--type=renderer', token], { stdio: 'ignore' }),",
        "  spawn(exe, ['-e', 'setInterval(() => {}, 1000)', '--', '--type=zygote', '--user-data-dir', dir], { stdio: 'ignore' }),",
        "];",
        "process.on('SIGTERM', () => { for (const k of kids) { try { k.kill('SIGTERM'); } catch {} } setTimeout(() => process.exit(0), 300); });",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const uid = process.getuid?.() ?? 0;
    const bashLib = (call: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${SCRIPTS}"; export MIROLI_PILOT_DIR="${pilotDir}"; . "${SCRIPTS}/lib.sh"; ${call}`,
        ],
        { encoding: "utf8", timeout: 60_000 },
      );

    // Empty success: confirmed absence, rc 0, empty output.
    const emptyScan = bashLib(`chromium_scan_raw "${profile}" ${uid}; echo; echo "rc=$?"`);
    expect(emptyScan.stdout).toContain("rc=0");

    const main = spawn(chromiumExe, [mainScript, `--user-data-dir=${profile}`, chromiumExe], {
      cwd: pilotDir,
      stdio: "ignore",
    });
    children.push(main);
    await new Promise((resolve) => setTimeout(resolve, 700));

    // Real multiline python output (main + 2 children) parses cleanly.
    const scan = bashLib(
      `chromium_scan_raw "${profile}" ${uid}; echo; echo "rc=$?"; diagnose_pilot_chromium; echo "diag=$?"`,
    );
    expect(scan.stdout).toContain("rc=0");
    expect(scan.stdout).toContain("diag=0");
    const pairs = [...scan.stdout.matchAll(/\b(main|child) (\d+)/g)].map((m) => `${m[1]} ${m[2]}`);
    const mainLines = pairs.filter((l) => l.startsWith("main "));
    const childLines = pairs.filter((l) => l.startsWith("child "));
    expect(mainLines).toEqual([`main ${main.pid}`]);
    expect(childLines.length).toBeGreaterThanOrEqual(2);

    // Exact-pair contains on the multiline form.
    const contains = (scanText: string, pid: number) =>
      spawnSync(
        "bash",
        [
          "-c",
          `export MIROLI_SCRIPTS_DIR="${SCRIPTS}"; . "${SCRIPTS}/lib.sh"; chromium_scan_contains "$1" main "$2"`,
          "bash",
          scanText,
          String(pid),
        ],
        { encoding: "utf8" },
      ).status;
    expect(contains("main 1234\nchild 99\nchild 100", 1234)).toBe(0);
    expect(contains("main 1234\nchild 99", 123)).not.toBe(0);

    // Stop actually terminates the tree via the multiline scan.
    const stopped = bashLib(`stop_pilot_chromium; echo "rc=$?"`);
    expect(stopped.stdout).toContain("rc=0");
    await expectExited(main);
    const after = bashLib(`chromium_scan_raw "${profile}" ${uid}; echo "rc=$?"`);
    expect(after.stdout.trim()).toBe("rc=0");

    // Deterministic multiline contract: a stub checker emitting the
    // exact real format (one pair per line) must parse through the
    // shell layer (normalization), incl. diagnose counting.
    const stubDir = join(h.root, "stub-scripts-multiline");
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      join(stubDir, "proc-check.py"),
      "import sys\nif sys.argv[1] == 'chromium-scan':\n    print('main 111')\n    print('child 222')\n    print('child 333')\n",
    );
    const stubScan = spawnSync(
      "bash",
      [
        "-c",
        `export MIROLI_SCRIPTS_DIR="${stubDir}"; export MIROLI_PILOT_DIR="${pilotDir}"; . "${SCRIPTS}/lib.sh"; chromium_scan_raw "${profile}" ${uid}; echo; echo "rc=$?"; diagnose_pilot_chromium; echo "diag=$?"`,
      ],
      { encoding: "utf8" },
    );
    expect(stubScan.stdout).toContain("main 111");
    expect(stubScan.stdout).toContain("child 222");
    expect(stubScan.stdout).toContain("child 333");
    expect(stubScan.stdout).toContain("rc=0");
    expect(stubScan.stdout).toContain("diag=0");
    writeFileSync(
      join(stubDir, "proc-check.py"),
      "import sys\nif sys.argv[1] == 'chromium-scan':\n    print('main 111')\n    print('main 222')\n",
    );
    const stubAmbiguous = spawnSync(
      "bash",
      [
        "-c",
        `export MIROLI_SCRIPTS_DIR="${stubDir}"; export MIROLI_PILOT_DIR="${pilotDir}"; . "${SCRIPTS}/lib.sh"; diagnose_pilot_chromium || echo "diag=$?"`,
      ],
      { encoding: "utf8" },
    );
    expect(stubAmbiguous.stdout).toContain("diag=2");

    // Children-only state: diagnosis refuses (rc 1).
    const orphan = spawn(
      chromiumExe,
      ["-e", "setInterval(() => {}, 1000)", "--", "--type=renderer", `--user-data-dir=${profile}`],
      { cwd: pilotDir, stdio: "ignore" },
    );
    children.push(orphan);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const diagChildren = bashLib(`diagnose_pilot_chromium`);
    expect(diagChildren.status).toBe(1);
    orphan.kill("SIGKILL");
  }, 180_000);

  it("27. ambiguous chromium mains abort migration before the backend is stopped (R4-F1)", async () => {
    killStubBackend();
    const pilotDir = join(h.root, "pilot-ambchrom");
    mkdirSync(join(pilotDir, "data/access"), { recursive: true });
    writeFileSync(join(pilotDir, "data/miroli.json"), '{"schemaVersion":1}');
    writeFileSync(join(pilotDir, "data/access/access.json"), "{}");
    const profile = join(pilotDir, "chromium");
    mkdirSync(profile, { recursive: true });
    const fakeBin = join(h.root, "fakebin2");
    mkdirSync(fakeBin, { recursive: true });
    const chromiumExe = join(fakeBin, "chromium");
    cpSync(process.execPath, chromiumExe);
    chmodSync(chromiumExe, 0o755);
    const mainScript = join(h.root, "fake-chromium-main2.cjs");
    writeFileSync(mainScript, "setInterval(() => {}, 1000);\n");
    const mains = [1, 2].map(() =>
      spawn(chromiumExe, [mainScript, `--user-data-dir=${profile}`], {
        cwd: pilotDir,
        stdio: "ignore",
      }),
    );
    children.push(...mains);
    const backend = launchFakePilot(pilotDir, false);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const env = envFor({
      MIROLI_CORE_ROOT: join(h.root, "core-ambchrom"),
      MIROLI_DATA_DIR: join(h.root, "data-ambchrom"),
      MIROLI_PILOT_DIR: pilotDir,
      MIROLI_ENV_FILE: join(h.root, "etc-ambchrom", "core.env"),
      MIROLI_SYSTEMD_DIR: join(h.root, "systemd-ambchrom"),
      MIROLI_BACKUP_DIR: join(h.root, "backups-ambchrom"),
    });
    const result = runScript("migrate-pilot.sh", [h.bundleA], env);
    expect(result.status).not.toBe(0);
    // Backend was NOT stopped: pre-diagnosis runs before any signal.
    expect(backend.exitCode).toBeNull();
    expect(existsSync(join(h.root, "core-ambchrom/current"))).toBe(false);
    expect(readdirSync(join(h.root, "data-ambchrom"))).toEqual([]);
    backend.kill("SIGKILL");
    for (const m of mains) m.kill("SIGKILL");
  }, 180_000);

  it("28. mDNS publisher stays alive with no announcements and exits on SIGTERM", async () => {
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

  it("29. Chromium profile preparation: translate off, idempotent, refusals change nothing (MC-003J5C-R1 D16)", () => {
    const prep = join(SCRIPTS, "prepare-display-profile.py");
    const runPrep = (profile: string) =>
      spawnSync("python3", [prep, profile], { encoding: "utf8" });
    const profile = join(h.root, "prep-profile");
    const prefsPath = join(profile, "Default", "Preferences");

    // New profile: minimal Preferences created with restricted mode.
    let r = runPrep(profile);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(prefsPath, "utf8"))).toEqual({ translate: { enabled: false } });
    expect(statSync(prefsPath).mode & 0o777).toBe(0o600);

    // Existing profile: other keys preserved, mode preserved.
    const seeded = { translate: { enabled: true, other: 1 }, keep: { me: [1, 2] } };
    writeFileSync(prefsPath, JSON.stringify(seeded));
    chmodSync(prefsPath, 0o640);
    r = runPrep(profile);
    expect(r.status, r.stderr).toBe(0);
    const after = JSON.parse(readFileSync(prefsPath, "utf8"));
    expect(after.translate.enabled).toBe(false);
    expect(after.translate.other).toBe(1);
    expect(after.keep).toEqual({ me: [1, 2] });
    expect(statSync(prefsPath).mode & 0o777).toBe(0o640);

    // Already correct: no write at all (mtime + content unchanged).
    const before = readFileSync(prefsPath, "utf8");
    const beforeStat = statSync(prefsPath);
    r = runPrep(profile);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(prefsPath, "utf8")).toBe(before);
    expect(statSync(prefsPath).mtimeMs).toBe(beforeStat.mtimeMs);

    // Corrupt JSON: refused, never overwritten.
    writeFileSync(prefsPath, "{broken");
    r = runPrep(profile);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not valid JSON");
    expect(readFileSync(prefsPath, "utf8")).toBe("{broken");

    // Unexpected structures: refused unchanged.
    for (const bad of ['{"translate":"x"}', '{"translate":{"enabled":"no"}}', "[1,2]"]) {
      writeFileSync(prefsPath, bad);
      r = runPrep(profile);
      expect(r.status, bad).toBe(1);
      expect(readFileSync(prefsPath, "utf8")).toBe(bad);
    }

    // Write failure (read-only Default dir): refused, original intact.
    writeFileSync(prefsPath, '{"translate":{"enabled":true}}');
    chmodSync(join(profile, "Default"), 0o555);
    try {
      r = runPrep(profile);
      expect(r.status).toBe(1);
      expect(JSON.parse(readFileSync(prefsPath, "utf8")).translate.enabled).toBe(true);
    } finally {
      chmodSync(join(profile, "Default"), 0o755);
    }

    // Symlink Preferences: refused, target untouched.
    const outside = join(h.root, "prep-outside.json");
    writeFileSync(outside, '{"translate":{"enabled":true}}');
    rmSync(prefsPath);
    symlinkSync(outside, prefsPath);
    r = runPrep(profile);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("symlink");
    expect(JSON.parse(readFileSync(outside, "utf8")).translate.enabled).toBe(true);
    rmSync(prefsPath);

    // Running profile (SingletonLock with live pid): exit 2, untouched.
    // Stale lock (dead pid): preparation proceeds.
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(sleeper);
    writeFileSync(prefsPath, '{"translate":{"enabled":true}}');
    symlinkSync(`testhost-${sleeper.pid}`, join(profile, "SingletonLock"));
    r = runPrep(profile);
    expect(r.status).toBe(2);
    expect(JSON.parse(readFileSync(prefsPath, "utf8")).translate.enabled).toBe(true);
    rmSync(join(profile, "SingletonLock"));
    sleeper.kill("SIGKILL");

    // install-display.sh installs the helper WITH the launcher and
    // prepares the (new) profile; rerunning it is idempotent.
    const home = join(h.root, "home-prep-install");
    const env = envFor({
      HOME: home,
      MIROLI_DEPLOY_CLI: join(h.bundleA, "apps/server/dist/deployment/deployCli.js"),
    });
    const installed = runScript("install-display.sh", [], env);
    expect(installed.status, installed.stderr || installed.stdout).toBe(0);
    const stateDir = join(home, ".local/share/miroli");
    expect(existsSync(join(stateDir, "prepare-display-profile.py"))).toBe(true);
    expect(readFileSync(join(stateDir, "display-start.sh"), "utf8")).toContain(
      "prepare-display-profile.py",
    );
    const installedPrefs = join(stateDir, "chromium", "Default", "Preferences");
    expect(JSON.parse(readFileSync(installedPrefs, "utf8")).translate.enabled).toBe(false);
    const again = runScript("install-display.sh", [], env);
    expect(again.status, again.stderr || again.stdout).toBe(0);
    expect(again.stdout).toContain("already identical");
  });

  it("30. permanent Display identity via systemd/cgroup; verify.sh never reports a false PASS (MC-003J5C-R1 D17)", async () => {
    // Fabricated display_state matrix (no real Chromium needed).
    const unit = "/user.slice/user-1000.slice/user@1000.service/app.slice/miroli-display.service";
    const scope =
      "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.chromium.Chromium-28619.scope";
    const classify = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util,sys",
          `spec=importlib.util.spec_from_file_location('pc', sys.argv[1])`,
          "m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
          `u=${JSON.stringify(unit)}; s=${JSON.stringify(scope)}`,
          "print(m.display_state(['/usr/lib/chromium/chromium --kiosk --user-data-dir=/x'],'chromium',1000,1000,28619,s,u)[0])",
          "print(m.display_state(['chromium','--kiosk'],'chromium',1000,1000,28619,u,u)[0])",
          "print(m.display_state(['chromium'],'chromium',1001,1000,28619,u,u)[0])",
          "print(m.display_state(['chromium'],'chromium',1000,1000,28619,'/init.scope',u)[0])",
          "print(m.display_state(['chromium x'],'chromium',1000,1000,999,s,u)[0])",
          "print(m.display_state(['/bin/sh','/home/dvv/.local/share/miroli/display-start.sh'],'sh',1000,1000,28619,u,u)[0])",
          "print(m.display_state(['chromium','--type=renderer'],'chromium',1000,1000,28619,u,u)[0])",
          "print(m.display_state([],'',1000,1000,0,u,u)[0])",
          "print(m.display_state(['node'],'node',1000,1000,28619,u,u)[0])",
        ].join("\n"),
        join(SCRIPTS, "proc-check.py"),
      ],
      { encoding: "utf8" },
    );
    expect(classify.status, classify.stderr).toBe(0);
    expect(classify.stdout.trim().split("\n")).toEqual([
      "ok",
      "ok",
      "fail",
      "fail",
      "fail",
      "waiting",
      "fail",
      "fail",
      "fail",
    ]);

    // Real /proc CLI: a Node binary copied to a file named
    // "chromium" is a chromium exe by basename, with this test
    // process's cgroup passed as the unit cgroup.
    // NB: the fake lives in the workspace, not under /tmp: on Linux CI
    // chmod on a /tmp copy raised EPERM and exec of the copy failed
    // (the child died before its /proc entry could be read). The copy
    // source is the Node binary itself (copied with GNU cp, which
    // keeps the executable mode): a copied coreutils `sleep`, invoked
    // under the name "chromium", exited 1 immediately on the CI image
    // (multicall-style behaviour), while Node ignores argv0 here and
    // simply runs the -e program.
    const fakeDir = mkdtempSync(join(REPO_ROOT, ".fake-chromium-"));
    const fakeExe = join(fakeDir, "chromium");
    const copied = spawnSync("cp", [process.execPath, fakeExe], { encoding: "utf8" });
    expect(copied.status, copied.stderr).toBe(0);
    const fake = spawn(fakeExe, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(fake);
    let fakeError = "";
    fake.on("error", (error) => {
      fakeError = error.message;
    });
    // Let the child exec (same settling wait as test 16): immediately
    // after spawn its /proc exe still points at the Node parent.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fakeError, "fake chromium spawn failed").toBe("");
    expect(fake.exitCode, "fake chromium exited before the check").toBeNull();
    const cgroupOf = (pid: number) =>
      readFileSync(`/proc/${pid}/cgroup`, "utf8")
        .split("\n")
        .find((line) => line.startsWith("0::"))!
        .slice(3)
        .trim();
    const uid = process.getuid?.() ?? 0;
    const cg = cgroupOf(fake.pid!);
    const cli = (pid: number, expectedUid: number, group: string) =>
      spawnSync(
        "python3",
        [join(SCRIPTS, "proc-check.py"), "display", String(pid), String(expectedUid), group],
        {
          encoding: "utf8",
        },
      );
    let r = cli(fake.pid!, uid, cg);
    expect(r.status, `${r.stdout} ${r.stderr}`).toBe(0);
    expect(r.stdout.trim()).toBe("ok");
    r = cli(fake.pid!, uid + 4242, cg);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("fail");
    r = cli(fake.pid!, uid, "/init.scope");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("fail");

    // verify.sh end-to-end (stubbed user systemctl): verified
    // instance -> AUTO ok, and the old argv-count line is gone.
    const username = userInfo().username;
    const fakeHome = join(h.root, "display-home");
    mkdirSync(join(fakeHome, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(fakeHome, ".config/systemd/user/miroli-display.service"), "[Unit]\n");
    const env = envFor({
      MIROLI_DISPLAY_USER: username,
      FAKE_SELF_NAME: username,
      FAKE_SELF_UID: String(uid),
      FAKE_NAMED_UID: String(uid),
      FAKE_DISPLAY_HOME: fakeHome,
    });
    writeFileSync(join(h.stateDir, "display-main-pid"), `${fake.pid}`);
    writeFileSync(join(h.stateDir, "display-cg"), cg);
    let v = runScript("verify.sh", [], env);
    expect(v.stdout, v.stderr).toContain("permanent Display instance verified");
    expect(v.stdout).not.toContain("main Chromium processes with the Display profile");

    // Launcher as MainPID (waiting for Wayland/Backend): NOT VERIFIED.
    // "& wait" keeps bash itself as the process image: a bare
    // `bash -c "sleep 60"` is exec-optimized into sleep, whose exe
    // would (correctly) not read as a waiting launcher.
    const launcher = spawn("bash", ["-c", "sleep 60 & wait"], { stdio: "ignore" });
    children.push(launcher);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(join(h.stateDir, "display-main-pid"), `${launcher.pid}`);
    writeFileSync(join(h.stateDir, "display-cg"), cgroupOf(launcher.pid!));
    v = runScript("verify.sh", [], env);
    expect(v.stdout).toContain("NOT VERIFIED as ready");
    expect(v.stdout).toContain("waiting for Wayland/Backend");
    expect(v.stdout).not.toContain("permanent Display instance verified");
    rmSync(join(h.stateDir, "display-main-pid"), { force: true });
    rmSync(join(h.stateDir, "display-cg"), { force: true });
    fake.kill("SIGKILL");
    launcher.kill("SIGKILL");
    rmSync(fakeDir, { recursive: true, force: true });
  });
});
