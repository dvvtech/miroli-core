/**
 * Production release bundle preparation (MC-003J5B): copies the built
 * workspaces into a self-contained directory plus a sha256 manifest.
 * Runs on the workstation (incl. Windows); the Pi only installs
 * production dependencies with `npm ci --omit=dev` and never builds.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { assertReleaseSha } from "./deployLogic.js";

export const RELEASE_MANIFEST = "release.json";

/** Runtime inputs, copied verbatim from a built workspace tree. */
export const RELEASE_INCLUDE_PATHS: readonly string[] = [
  "package.json",
  "package-lock.json",
  "apps/server/package.json",
  "apps/server/dist",
  "apps/display/package.json",
  "apps/display/dist",
  "apps/control-panel/package.json",
  "apps/control-panel/dist",
  "packages/shared/package.json",
  "packages/shared/dist",
  "deployment/README.md",
  "deployment/systemd",
  "deployment/chromium",
  "deployment/env",
  "deployment/scripts",
];

export const RELEASE_REQUIRED_PATHS: readonly string[] = [
  ...RELEASE_INCLUDE_PATHS,
  "apps/server/dist/index.js",
  "apps/server/dist/deployment/deployCli.js",
  "apps/server/dist/deployment/mdnsPublisher.js",
  "apps/display/dist/index.html",
  "apps/control-panel/dist/index.html",
  "packages/shared/dist/index.js",
];

const FORBIDDEN_BASENAMES = new Set(["access.json", "miroli.json", "miroli.json.bak"]);

function walkFiles(root: string, base = root): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(base, entry.name);
    if (entry.isDirectory()) result.push(...walkFiles(root, full));
    else if (entry.isFile()) result.push(relative(root, full).split(sep).join("/"));
  }
  return result;
}

export interface ReleaseManifest {
  sha: string;
  version: string;
  files: Record<string, string>;
}

export function buildManifest(root: string, sha: string, version: string): ReleaseManifest {
  const files: Record<string, string> = {};
  for (const path of walkFiles(root)) {
    if (path === RELEASE_MANIFEST) continue;
    const hash = createHash("sha256")
      .update(readFileSync(join(root, path)))
      .digest("hex");
    files[path] = hash;
  }
  return { sha: assertReleaseSha(sha), version, files };
}

export function verifyRelease(
  root: string,
  options: { allowNodeModules?: boolean } = {},
): ReleaseManifest {
  const manifestPath = join(root, RELEASE_MANIFEST);
  if (!existsSync(manifestPath)) throw new Error(`missing ${RELEASE_MANIFEST} in ${root}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReleaseManifest;
  assertReleaseSha(manifest.sha);
  if (typeof manifest.version !== "string" || manifest.version === "") {
    throw new Error("release manifest has no version");
  }
  if (typeof manifest.files !== "object" || manifest.files === null) {
    throw new Error("release manifest has no file table");
  }
  for (const required of RELEASE_REQUIRED_PATHS) {
    if (!existsSync(join(root, required))) throw new Error(`release is missing ${required}`);
  }
  const present = walkFiles(root);
  for (const path of present) {
    const segments = path.split("/");
    if (segments.includes(".git")) throw new Error(`release must not contain .git: ${path}`);
    if (!options.allowNodeModules && segments.includes("node_modules")) {
      throw new Error(`workstation node_modules must not ship in the bundle: ${path}`);
    }
    if (segments.includes("data") && segments[0] === "data") {
      throw new Error(`release must not contain local data: ${path}`);
    }
    if (FORBIDDEN_BASENAMES.has(segments[segments.length - 1] ?? "")) {
      throw new Error(`release must not contain local state: ${path}`);
    }
    if (/(^|\/)test(s)?(\/|$)/.test(path) || /\.test\.[cm]?js$/.test(path)) {
      throw new Error(`release must not contain tests: ${path}`);
    }
    if (path.endsWith(".ts") && !path.endsWith(".d.ts")) {
      throw new Error(`release must not contain TypeScript sources: ${path}`);
    }
  }
  // Integrity: every hashed file must match; the manifest is the contract.
  for (const [path, expected] of Object.entries(manifest.files)) {
    const full = join(root, path);
    if (!existsSync(full)) throw new Error(`release manifest lists a missing file: ${path}`);
    const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
    if (actual !== expected) throw new Error(`release file integrity mismatch: ${path}`);
  }
  for (const path of present) {
    if (path === RELEASE_MANIFEST) continue;
    // Dependencies are installed on the device after verification of the
    // shipped bundle, so they are intentionally outside the manifest.
    if (path.split("/").includes("node_modules")) continue;
    if (!(path in manifest.files)) throw new Error(`release file not in manifest: ${path}`);
  }
  return manifest;
}

export interface CollectResult {
  status: "created" | "existing";
  sha: string;
  outDir: string;
}

/**
 * Stage-and-rename collection: an existing verified bundle for the same
 * sha is reused untouched (idempotent reruns); a different/corrupt
 * existing directory is refused rather than overwritten.
 */
export function collectRelease(
  sourceRoot: string,
  outDir: string,
  shaInput: string,
): CollectResult {
  const sha = assertReleaseSha(shaInput);
  if (existsSync(outDir)) {
    const existing = verifyRelease(outDir);
    if (existing.sha !== sha) {
      throw new Error(
        `output ${outDir} already holds release ${existing.sha}, refusing to overwrite it (want ${sha})`,
      );
    }
    return { status: "existing", sha, outDir };
  }
  for (const required of RELEASE_INCLUDE_PATHS) {
    if (!existsSync(join(sourceRoot, required))) {
      throw new Error(`cannot collect release: ${required} missing (run npm run build first)`);
    }
  }
  const version = (
    JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8")) as { version: string }
  ).version;
  const staging = `${outDir}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  try {
    mkdirSync(staging, { recursive: true });
    for (const path of RELEASE_INCLUDE_PATHS) {
      const destination = join(staging, path);
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(sourceRoot, path), destination, { recursive: true });
    }
    const manifest = buildManifest(staging, sha, version);
    writeFileSync(join(staging, RELEASE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    verifyRelease(staging);
    mkdirSync(dirname(outDir), { recursive: true });
    renameSync(staging, outDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { status: "created", sha, outDir };
}

export function resolveGitSha(repoRoot: string): string {
  const out = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return assertReleaseSha(out);
}

export function main(argv: string[]): number {
  let repoRoot = process.cwd();
  let outDir: string | undefined;
  let sha: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") repoRoot = argv[++i] ?? "";
    else if (arg === "--out") outDir = argv[++i];
    else if (arg === "--sha") sha = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!repoRoot || !outDir)
    throw new Error("usage: packageRelease --out <dir> [--repo <dir>] [--sha <sha>]");
  const result = collectRelease(repoRoot, outDir, sha ?? resolveGitSha(repoRoot));
  console.log(`${result.status} release ${result.sha} at ${result.outDir}`);
  return 0;
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "release packaging failed");
    process.exitCode = 1;
  }
}
