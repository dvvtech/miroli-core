import { mkdir, readdir, lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ACCESS_FILE_NAME, AccessStorage } from "./access/index.js";
import { resolveDataDir } from "./configuration/index.js";

export interface AccessInitDependencies {
  storage?: AccessStorage;
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
}

/**
 * Explicit one-time preparation of a brand-new isolated mirror's access
 * store (MC-003I2). Never runs automatically, never overwrites existing
 * data and never prints a PIN or secret: the first code appears only on
 * the local mirror screen. Publication uses a hard link of the synced
 * temp file, so the filesystem must support hard links; without that
 * support preparation fails without replacing anything.
 */
export async function runAccessInit(deps: AccessInitDependencies = {}): Promise<number> {
  const log = deps.log ?? ((message: string) => console.log(message));
  const errorLog = deps.errorLog ?? ((message: string) => console.error(message));
  let storage = deps.storage;
  if (storage === undefined) {
    try {
      if (!process.env.MIROLI_DATA_DIR?.trim()) throw new Error("Missing explicit directory");
      storage = new AccessStorage(join(resolveDataDir(), "access", ACCESS_FILE_NAME));
    } catch {
      errorLog("Invalid data directory for access preparation.");
      return 1;
    }
  }
  // Reserve the access directory once. Losing just the file never reopens setup.
  const accessDir = dirname(storage.filePath);
  const root = dirname(accessDir);
  try {
    if (!(await lstat(root)).isDirectory() || (await readdir(root)).length !== 0) {
      errorLog("Use a new empty isolated data directory.");
      return 1;
    }
    await mkdir(accessDir, { mode: 0o700 });
  } catch {
    errorLog("Could not reserve a new isolated access directory.");
    return 1;
  }
  const result = await storage.prepareNew();
  switch (result.status) {
    case "saved":
      log("Access store prepared for a new mirror. The first PIN is shown on the mirror screen.");
      return 0;
    case "already-exists":
      errorLog("Access store already exists; preparation refused without changes.");
      return 1;
    case "commit-uncertain":
      errorLog(
        "Access preparation result is uncertain: the write may have been published. " +
          "Check the access store manually; do not retry automatically.",
      );
      return 1;
    default:
      errorLog("Access preparation failed; nothing was published.");
      return 1;
  }
}

const entryPoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entryPoint === import.meta.url) {
  runAccessInit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("Access preparation failed.");
      process.exitCode = 1;
    });
}
