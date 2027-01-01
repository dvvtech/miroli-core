/**
 * Small CLI over deployLogic/packageRelease used by the bash installers
 * on the device (and by tests). Exit code 0 = success, 1 = refusal with
 * a message on stderr; refusals happen before any mutation they guard.
 *
 * Argument rule (F3): flags are parsed as flags wherever they appear;
 * an unknown `--flag`, a missing argument or an extra positional is an
 * error — never silently treated as a path.
 */
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { isMainModule } from "./entrypoint.js";

/** Device id of the nearest existing ancestor (filesystem identity). */
function filesystemDevice(path: string): number {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return statSync(current).dev;
}
import {
  assertSpace,
  checkDataCompatibility,
  diskSpaceReport,
  estimatePeakSpace,
  MEASURED_CHROMIUM_PROFILE_BYTES,
  MEASURED_INSTALLED_APP_BYTES,
  NPM_CACHE_ALLOWANCE_BYTES,
  OS_RESERVE_BYTES,
  readCurrentSha,
  removeAutostartFile,
  switchCurrent,
  upsertAutostartFile,
} from "./deployLogic.js";
import { verifyRelease } from "./packageRelease.js";

interface ParsedArgs {
  positionals: string[];
  flags: Set<string>;
}

function parseArgs(rest: string[], allowedFlags: readonly string[], usage: string): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Set<string>();
  for (const arg of rest) {
    if (arg.startsWith("--")) {
      if (!allowedFlags.includes(arg)) throw new Error(`unknown flag ${arg} (usage: ${usage})`);
      flags.add(arg);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function exactly(positionals: string[], count: number, usage: string): string[] {
  if (positionals.length !== count) throw new Error(`usage: ${usage}`);
  return positionals;
}

function nonNegativeInt(raw: string | undefined, usage: string): number {
  const value = Number(raw);
  if (raw === undefined || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`usage: ${usage}`);
  }
  return value;
}

export function main(argv: string[]): number {
  const [command, ...rest] = argv;
  switch (command) {
    case "verify-release": {
      const usage = "verify-release [--installed] <dir>";
      const { positionals, flags } = parseArgs(rest, ["--installed"], usage);
      const [dir] = exactly(positionals, 1, usage);
      const manifest = verifyRelease(dir ?? "", {
        allowNodeModules: flags.has("--installed"),
      });
      console.log(`ok ${manifest.sha} ${manifest.version}`);
      return 0;
    }
    case "autostart-add": {
      const [file, ...commandParts] = rest;
      if (!file) throw new Error("autostart-add <file> <command...>");
      const changed = upsertAutostartFile(file, commandParts.join(" ") || undefined);
      console.log(changed ? "updated" : "unchanged");
      return 0;
    }
    case "autostart-remove": {
      const usage = "autostart-remove <file>";
      const { positionals } = parseArgs(rest, [], usage);
      const [file] = exactly(positionals, 1, usage);
      const changed = removeAutostartFile(file ?? "");
      console.log(changed ? "updated" : "unchanged");
      return 0;
    }
    case "check-space": {
      // check-space <path> <neededBytes> [neededInodes]
      const usage = "check-space <path> <neededBytes> [neededInodes]";
      const { positionals } = parseArgs(rest, [], usage);
      if (positionals.length < 2 || positionals.length > 3) throw new Error(`usage: ${usage}`);
      const [path, neededRaw, inodesRaw] = positionals;
      const needed = nonNegativeInt(neededRaw, usage);
      const inodes = inodesRaw === undefined ? 0 : nonNegativeInt(inodesRaw, usage);
      const report = diskSpaceReport(path ?? "");
      assertSpace(report, needed, inodes);
      console.log(JSON.stringify(report));
      return 0;
    }
    case "estimate-space": {
      // estimate-space <path> <bundleBytes> <dataBytes> <bundlePresentBytes> <inodeEstimate>
      // Conservative peak estimate (F8) checked against <path> in one step.
      const usage =
        "estimate-space <path> <bundleBytes> <dataBytes> <bundlePresentBytes> <inodeEstimate> [--extra <path>:<bytes>]";
      const positionals: string[] = [];
      const extras: Array<{ path: string; bytes: number }> = [];
      let chromiumBytes: number | undefined;
      let cacheBytes: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--extra") {
          const spec = rest[++i] ?? "";
          const sep = spec.lastIndexOf(":");
          if (sep <= 0) throw new Error(`usage: ${usage}`);
          extras.push({
            path: spec.slice(0, sep),
            bytes: nonNegativeInt(spec.slice(sep + 1), usage),
          });
        } else if (arg === "--chromium-bytes") {
          chromiumBytes = nonNegativeInt(rest[++i], usage);
        } else if (arg === "--cache-bytes") {
          cacheBytes = nonNegativeInt(rest[++i], usage);
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown flag ${arg} (usage: ${usage})`);
        } else {
          positionals.push(arg);
        }
      }
      const [path, bundleRaw, dataRaw, presentRaw, inodesRaw] = exactly(positionals, 5, usage);
      const estimate = estimatePeakSpace({
        bundlePresentBytes: nonNegativeInt(presentRaw, usage),
        bundleBytes: nonNegativeInt(bundleRaw, usage),
        installedAppBytes: MEASURED_INSTALLED_APP_BYTES,
        npmCacheBytes: cacheBytes ?? NPM_CACHE_ALLOWANCE_BYTES,
        dataBackupBytes: nonNegativeInt(dataRaw, usage),
        chromiumProfileBytes: chromiumBytes ?? MEASURED_CHROMIUM_PROFILE_BYTES,
        reserveBytes: OS_RESERVE_BYTES,
        inodeEstimate: nonNegativeInt(inodesRaw, usage),
      });
      const report = diskSpaceReport(path ?? "");
      // Group EVERY destination (primary included) by filesystem
      // (device of its nearest existing ancestor) and check the SUM
      // per filesystem (R3-F5): extras on one volume must fit
      // together with the primary need, and an extra on another
      // volume is never covered by the primary estimate.
      const groups = new Map<string, { path: string; bytes: number; inodes: number }>();
      const addToGroup = (groupPath: string, bytes: number, inodes: number) => {
        const key = String(filesystemDevice(groupPath));
        const group = groups.get(key) ?? { path: groupPath, bytes: 0, inodes: 0 };
        group.bytes += bytes;
        group.inodes += inodes;
        groups.set(key, group);
      };
      addToGroup(path ?? "", estimate.neededBytes, estimate.neededInodes);
      for (const extra of extras) {
        addToGroup(extra.path, extra.bytes, 0);
      }
      for (const group of groups.values()) {
        assertSpace(diskSpaceReport(group.path), group.bytes, group.inodes);
      }
      console.log(
        JSON.stringify({
          ...report,
          ...estimate,
          groups: [...groups.values()].map((g) => ({ path: g.path, neededBytes: g.bytes })),
        }),
      );
      return 0;
    }
    case "space-report": {
      const usage = "space-report <path>";
      const { positionals } = parseArgs(rest, [], usage);
      const [path] = exactly(positionals, 1, usage);
      console.log(JSON.stringify(diskSpaceReport(path ?? "")));
      return 0;
    }
    case "check-data-compat": {
      // check-data-compat <dataDir> <releaseDir> — F11 gate before switching.
      const usage = "check-data-compat <dataDir> <releaseDir>";
      const { positionals } = parseArgs(rest, [], usage);
      const [dataDir, releaseDir] = exactly(positionals, 2, usage);
      const result = checkDataCompatibility(dataDir ?? "", releaseDir ?? "");
      console.log(`ok schemaVersion=${result.schemaVersion ?? "new"}`);
      return 0;
    }
    case "switch-current": {
      // switch-current <coreRoot> <sha> — layout: <coreRoot>/current -> releases/<sha>
      const usage = "switch-current <coreRoot> <sha>";
      const { positionals } = parseArgs(rest, [], usage);
      const [root, sha] = exactly(positionals, 2, usage);
      console.log(switchCurrent(root ?? "", sha ?? ""));
      return 0;
    }
    case "current-sha": {
      const usage = "current-sha <coreRoot>";
      const { positionals } = parseArgs(rest, [], usage);
      const [root] = exactly(positionals, 1, usage);
      console.log(readCurrentSha(root ?? "") ?? "");
      return 0;
    }
    default:
      throw new Error(
        "usage: deployCli <verify-release|autostart-add|autostart-remove|check-space|estimate-space|space-report|check-data-compat|switch-current|current-sha> ...",
      );
  }
}

const invokedAsScript = isMainModule(import.meta.url);

if (invokedAsScript) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "deploy command failed");
    process.exitCode = 1;
  }
}
