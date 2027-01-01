/**
 * Small CLI over deployLogic/packageRelease used by the bash installers
 * on the device (and by tests). Exit code 0 = success, 1 = refusal with
 * a message on stderr; refusals happen before any mutation they guard.
 */
import { pathToFileURL } from "node:url";
import {
  assertSpace,
  diskSpaceReport,
  readCurrentSha,
  removeAutostartFile,
  switchCurrent,
  upsertAutostartFile,
} from "./deployLogic.js";
import { verifyRelease } from "./packageRelease.js";

export function main(argv: string[]): number {
  const [command, ...rest] = argv;
  switch (command) {
    case "verify-release": {
      const manifest = verifyRelease(rest[0] ?? "", {
        allowNodeModules: rest.includes("--installed"),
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
      const changed = removeAutostartFile(rest[0] ?? "");
      console.log(changed ? "updated" : "unchanged");
      return 0;
    }
    case "check-space": {
      // check-space <path> <neededBytes> [neededInodes]
      const [path, neededRaw, inodesRaw] = rest;
      const needed = Number(neededRaw);
      if (!path || !Number.isSafeInteger(needed) || needed < 0) {
        throw new Error("check-space <path> <neededBytes> [neededInodes]");
      }
      const report = diskSpaceReport(path);
      assertSpace(report, needed, Number(inodesRaw ?? 0) || 0);
      console.log(JSON.stringify(report));
      return 0;
    }
    case "space-report": {
      console.log(JSON.stringify(diskSpaceReport(rest[0] ?? "")));
      return 0;
    }
    case "switch-current": {
      const [root, sha] = rest;
      if (!root || !sha) throw new Error("switch-current <releasesRoot> <sha>");
      console.log(switchCurrent(root, sha));
      return 0;
    }
    case "current-sha": {
      console.log(readCurrentSha(rest[0] ?? "") ?? "");
      return 0;
    }
    default:
      throw new Error(
        "usage: deployCli <verify-release|autostart-add|autostart-remove|check-space|space-report|switch-current|current-sha> ...",
      );
  }
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "deploy command failed");
    process.exitCode = 1;
  }
}
