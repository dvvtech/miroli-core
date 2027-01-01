/**
 * Pure/filesystem deployment logic for MC-003J5B, shared by the shell
 * installers (via `deployCli.js`) and unit tests. Nothing here talks to
 * systemd, NetworkManager or Avahi directly.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const AUTOSTART_BEGIN = "# >>> miroli display (managed by miroli-core, MC-003J5B)";
export const AUTOSTART_END = "# <<< miroli display (managed by miroli-core, MC-003J5B)";

/** The single line the managed block runs in the user's labwc autostart. */
export function managedAutostartCommand(): string {
  return "systemctl --user start miroli-display.service";
}

function renderManagedBlock(command: string): string {
  return `${AUTOSTART_BEGIN}\n${command}\n${AUTOSTART_END}\n`;
}

/**
 * Idempotently insert or replace the managed autostart block while
 * preserving every other line byte-for-byte. A file without the block
 * gains it at the end (with a separating newline when needed).
 */
export function upsertManagedBlock(content: string, command: string): string {
  const block = renderManagedBlock(command);
  const begin = content.indexOf(AUTOSTART_BEGIN);
  const endMarker = `${AUTOSTART_END}\n`;
  const end = begin === -1 ? -1 : content.indexOf(endMarker, begin);
  if (begin !== -1 && end !== -1) {
    return content.slice(0, begin) + block + content.slice(end + endMarker.length);
  }
  if (begin !== -1 || content.includes(AUTOSTART_END)) {
    throw new Error("malformed managed autostart block: refusing to guess");
  }
  const separator = content === "" || content.endsWith("\n") ? "" : "\n";
  return content + separator + block;
}

/** Remove only the managed block; everything else is preserved. */
export function removeManagedBlock(content: string): string {
  const begin = content.indexOf(AUTOSTART_BEGIN);
  const endMarker = `${AUTOSTART_END}\n`;
  const end = begin === -1 ? -1 : content.indexOf(endMarker, begin);
  if (begin === -1 && !content.includes(AUTOSTART_END)) return content;
  if (begin === -1 || end === -1) {
    throw new Error("malformed managed autostart block: refusing to guess");
  }
  return content.slice(0, begin) + content.slice(end + endMarker.length);
}

export function upsertAutostartFile(path: string, command = managedAutostartCommand()): boolean {
  const existed = existsSync(path);
  const before = existed ? readFileSync(path, "utf8") : "";
  const after = upsertManagedBlock(before, command);
  if (after === before) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, after, { encoding: "utf8" });
  return true;
}

export function removeAutostartFile(path: string): boolean {
  if (!existsSync(path)) return false;
  const before = readFileSync(path, "utf8");
  const after = removeManagedBlock(before);
  if (after === before) return false;
  writeFileSync(path, after, { encoding: "utf8" });
  return true;
}

export interface SpaceRequirement {
  /** Bytes for the new release tree (bundle + installed production dependencies). */
  releaseBytes: number;
  /** Archived bundle bytes staged on the device, if any. */
  archiveBytes: number;
  /** Consistent backup of the pilot/permanent data directory. */
  dataBackupBytes: number;
  /** Fresh Chromium profile allowance. */
  chromiumProfileBytes: number;
  /** Free-space reserve kept for the OS after installation. */
  reserveBytes: number;
  /** Inode estimate for release + dependencies + profile + backup. */
  inodeEstimate: number;
}

export function estimateRequiredSpace(requirement: SpaceRequirement): {
  neededBytes: number;
  neededInodes: number;
} {
  const parts = [
    requirement.releaseBytes,
    requirement.archiveBytes,
    requirement.dataBackupBytes,
    requirement.chromiumProfileBytes,
    requirement.reserveBytes,
  ];
  for (const part of parts) {
    if (!Number.isFinite(part) || part < 0) throw new Error("space estimate parts must be >= 0");
  }
  if (!Number.isFinite(requirement.inodeEstimate) || requirement.inodeEstimate < 0) {
    throw new Error("inode estimate must be >= 0");
  }
  const neededBytes = parts.reduce((sum, part) => sum + part, 0);
  if (!Number.isSafeInteger(neededBytes)) throw new Error("space estimate overflow");
  return { neededBytes, neededInodes: requirement.inodeEstimate };
}

export interface DiskSpaceReport {
  freeBytes: number;
  freeInodes: number | undefined;
}

export function diskSpaceReport(path: string): DiskSpaceReport {
  const stats = statfsSync(path);
  return {
    freeBytes: stats.bavail * stats.bsize,
    // Some filesystems (e.g. Windows NTFS via Node) report no inode
    // accounting at all (files/ffree == 0): treat that as "unknown",
    // not as "zero free inodes".
    freeInodes:
      stats.files !== undefined && stats.files > 0 && stats.ffree !== undefined
        ? stats.ffree
        : undefined,
  };
}

/** Refuse (without touching anything) when free space/inodes cannot cover this operation. */
export function assertSpace(
  report: DiskSpaceReport,
  neededBytes: number,
  neededInodes = 0,
): DiskSpaceReport {
  if (report.freeBytes < neededBytes) {
    throw new Error(
      `insufficient disk space: need ${neededBytes} bytes, have ${report.freeBytes} (refusing before stopping any running instance)`,
    );
  }
  if (neededInodes > 0 && report.freeInodes !== undefined && report.freeInodes < neededInodes) {
    throw new Error(
      `insufficient inodes: need ${neededInodes}, have ${report.freeInodes} (refusing before stopping any running instance)`,
    );
  }
  return report;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

export function assertReleaseSha(sha: string): string {
  if (!SHA_PATTERN.test(sha)) throw new Error(`invalid release sha: ${sha}`);
  return sha.toLowerCase();
}

/**
 * Layout (MC-003J5B-R1 F1): `<coreRoot>/current -> releases/<sha>` and
 * `<coreRoot>/releases/<sha>/`. Both the canonical relative target
 * (`releases/<sha>`) and an absolute target inside the same layout are
 * accepted; anything else is an unexpected symlink target and refused.
 */
export function readCurrentSha(coreRoot: string): string | undefined {
  const currentPath = join(coreRoot, "current");
  if (!existsSync(currentPath)) return undefined;
  const stat = lstatSync(currentPath);
  if (!stat.isSymbolicLink()) throw new Error("current exists but is not a symlink: refusing");
  const target = readlinkSync(currentPath);
  const relative = /^releases\/([0-9a-f]{40})$/i.exec(target.replaceAll("\\", "/"));
  if (relative?.[1]) return relative[1].toLowerCase();
  const absolute = /^(.+)\/releases\/([0-9a-f]{40})$/i.exec(target.replaceAll("\\", "/"));
  if (absolute?.[1] && absolute[2]) {
    if (resolve(absolute[1]) === resolve(coreRoot)) return absolute[2].toLowerCase();
  }
  throw new Error(`current symlink has an unexpected target: ${target}`);
}

/**
 * Atomically point `<coreRoot>/current` at `releases/<sha>` (relative
 * target, F1 layout) by renaming a fresh temporary symlink over it.
 * The target release must be an existing real directory under
 * `<coreRoot>/releases` (not a symlink). An existing `current` must be
 * a symlink to this same layout; anything else is refused. Previous
 * releases are never deleted here; rollback is another call.
 */
export function switchCurrent(coreRoot: string, shaInput: string): string {
  const sha = assertReleaseSha(shaInput);
  const releasesRoot = join(coreRoot, "releases");
  const target = join(releasesRoot, sha);
  if (!existsSync(target)) throw new Error(`release not found: ${target}`);
  const stat = lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`release ${sha} is not a real directory: refusing`);
  }
  const currentPath = join(coreRoot, "current");
  if (existsSync(currentPath)) {
    if (!lstatSync(currentPath).isSymbolicLink()) {
      throw new Error("current exists but is not a symlink: refusing to overwrite");
    }
    // Validate the existing target belongs to this layout (throws otherwise).
    readCurrentSha(coreRoot);
  }
  const temporary = join(coreRoot, `.current.tmp-${process.pid}`);
  try {
    unlinkSync(temporary);
  } catch {
    // Not present is the expected case.
  }
  symlinkSync(join("releases", sha), temporary);
  try {
    renameSync(temporary, currentPath);
  } catch (error) {
    // Windows cannot rename over an existing symlink. Linux (the
    // deployment target) replaces atomically above; this fallback only
    // keeps the CLI usable on the Windows workstation, where the
    // switch is not the live service path.
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EEXIST")) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort cleanup.
      }
      throw error;
    }
    unlinkSync(currentPath);
    renameSync(temporary, currentPath);
  }
  return sha;
}

/** Measured on the target device in MC-003J3 (conservative allowances). */
export const MEASURED_INSTALLED_APP_BYTES = 86 * 1024 * 1024;
export const MEASURED_CHROMIUM_PROFILE_BYTES = 137 * 1024 * 1024;
export const NPM_CACHE_ALLOWANCE_BYTES = 64 * 1024 * 1024;
export const OS_RESERVE_BYTES = 150 * 1024 * 1024;

export interface PeakSpaceInput {
  /** Bundle already present on the target filesystem (0 when it is not). */
  bundlePresentBytes: number;
  /** Bundle bytes that will be copied into staging. */
  bundleBytes: number;
  /** Final installed application size allowance (measured ~86 MiB). */
  installedAppBytes: number;
  npmCacheBytes: number;
  /** Consistent backup of the existing data directory. */
  dataBackupBytes: number;
  chromiumProfileBytes: number;
  reserveBytes: number;
  inodeEstimate: number;
}

/**
 * Peak additional consumption of one install/upgrade operation (F8):
 * staging holds bundle + installed dependencies at once, the npm cache
 * is separate, the backup and the fresh Chromium profile are new, and
 * an OS reserve stays free. Bytes already occupying the target
 * filesystem (the bundle itself when already there, previous releases,
 * existing data/profile) are not counted again.
 */
export function estimatePeakSpace(input: PeakSpaceInput): {
  neededBytes: number;
  neededInodes: number;
} {
  const fields: Array<[string, number]> = [
    ["bundlePresentBytes", input.bundlePresentBytes],
    ["bundleBytes", input.bundleBytes],
    ["installedAppBytes", input.installedAppBytes],
    ["npmCacheBytes", input.npmCacheBytes],
    ["dataBackupBytes", input.dataBackupBytes],
    ["chromiumProfileBytes", input.chromiumProfileBytes],
    ["reserveBytes", input.reserveBytes],
    ["inodeEstimate", input.inodeEstimate],
  ];
  for (const [name, value] of fields) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be >= 0`);
  }
  const stagingBytes = input.bundleBytes + input.installedAppBytes;
  const gross =
    stagingBytes +
    input.npmCacheBytes +
    input.dataBackupBytes +
    input.chromiumProfileBytes +
    input.reserveBytes;
  const neededBytes = Math.max(0, gross - input.bundlePresentBytes);
  if (!Number.isSafeInteger(neededBytes)) throw new Error("space estimate overflow");
  return { neededBytes, neededInodes: input.inodeEstimate };
}

/**
 * Data compatibility gate for upgrade/rollback (F11), checked BEFORE
 * switching `current`: the target release must declare supported
 * configuration schema versions in its manifest, and the existing
 * `miroli.json` (when present) must declare one of them. Only the
 * schema version number is read; no settings or secrets are exposed.
 */
export function checkDataCompatibility(
  dataDir: string,
  releaseDir: string,
): { schemaVersion: number | undefined } {
  const manifestPath = join(releaseDir, "release.json");
  if (!existsSync(manifestPath)) throw new Error("target release has no manifest: refusing");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    supportedSchemaVersions?: unknown;
  };
  const supported = manifest.supportedSchemaVersions;
  if (
    !Array.isArray(supported) ||
    supported.length === 0 ||
    !supported.every((v) => Number.isInteger(v) && (v as number) >= 1)
  ) {
    throw new Error(
      "target release declares no supported schema versions: compatibility unconfirmed, refusing",
    );
  }
  const configPath = join(dataDir, "miroli.json");
  if (!existsSync(configPath)) return { schemaVersion: undefined };
  const doc = JSON.parse(readFileSync(configPath, "utf8")) as { schemaVersion?: unknown };
  if (!Number.isInteger(doc.schemaVersion) || (doc.schemaVersion as number) < 1) {
    throw new Error("existing configuration has no valid schemaVersion: refusing");
  }
  const schemaVersion = doc.schemaVersion as number;
  if (!supported.includes(schemaVersion)) {
    throw new Error(
      `existing data schemaVersion ${schemaVersion} is not supported by target release (${supported.join(", ")}): refusing to switch`,
    );
  }
  return { schemaVersion };
}
