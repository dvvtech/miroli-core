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
import { basename, dirname, join } from "node:path";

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
    freeInodes: stats.files !== undefined && stats.ffree !== undefined ? stats.ffree : undefined,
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

/** Absolute/relative target stored in the `current` symlink, as its release directory name. */
export function readCurrentSha(releasesRoot: string): string | undefined {
  const currentPath = join(releasesRoot, "current");
  if (!existsSync(currentPath)) return undefined;
  const stat = lstatSync(currentPath);
  if (!stat.isSymbolicLink()) throw new Error("current exists but is not a symlink: refusing");
  return basename(readlinkSync(currentPath));
}

/**
 * Atomically point `<releasesRoot>/current` at `releases/<sha>` by
 * renaming a fresh temporary symlink over it. The target release must be
 * an existing real directory (not a symlink). Previous releases are
 * never deleted here; rollback is another call with the old sha.
 */
export function switchCurrent(releasesRoot: string, shaInput: string): string {
  const sha = assertReleaseSha(shaInput);
  const target = join(releasesRoot, sha);
  if (!existsSync(target)) throw new Error(`release not found: ${target}`);
  const stat = lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`release ${sha} is not a real directory: refusing`);
  }
  const currentPath = join(releasesRoot, "current");
  if (existsSync(currentPath) && !lstatSync(currentPath).isSymbolicLink()) {
    throw new Error("current exists but is not a symlink: refusing to overwrite");
  }
  const temporary = join(releasesRoot, `.current.tmp-${process.pid}`);
  try {
    unlinkSync(temporary);
  } catch {
    // Not present is the expected case.
  }
  symlinkSync(sha, temporary);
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
