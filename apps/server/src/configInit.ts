import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ConfigurationManager,
  ConfigurationStorage,
  resolveDataDir,
  type ConfigurationDirectoryInspection,
} from "./configuration/index.js";

export interface ConfigInitDependencies {
  storage?: ConfigurationStorage;
  manager?: ConfigurationManager;
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
}

function isInitializable(inspection: ConfigurationDirectoryInspection): boolean {
  return (
    inspection.status === "missing" ||
    (inspection.status === "ok" && inspection.entries.length === 0)
  );
}

/**
 * Explicit first-configuration creation for a new mirror (MC-002E). This is
 * the only caller allowed to pass `allowInitialization: true`, and only
 * after the data directory was inspected as missing or empty — anything
 * else (existing files, a lone backup, remnants, archives, foreign files
 * or a failed inspection) refuses without calling the loader.
 */
export async function runConfigInit(deps: ConfigInitDependencies = {}): Promise<number> {
  const log = deps.log ?? ((message: string) => console.log(message));
  const errorLog = deps.errorLog ?? ((message: string) => console.error(message));

  let storage = deps.storage;
  let manager = deps.manager;
  if (!manager && storage) {
    manager = new ConfigurationManager(storage);
  }
  if (!storage && !manager) {
    try {
      storage = new ConfigurationStorage(resolveDataDir());
    } catch (error) {
      errorLog(error instanceof Error ? error.message : "Invalid MIROLI_DATA_DIR");
      return 1;
    }
    manager = new ConfigurationManager(storage);
  }
  if (!storage || !manager) {
    errorLog("config:init requires a storage and its manager");
    return 1;
  }

  const inspection = await storage.inspectDataDirectory();
  if (!isInitializable(inspection)) {
    errorLog(
      inspection.status === "error"
        ? "Cannot confirm that the data directory is empty; configuration initialization refused."
        : "Data directory is not empty; configuration initialization refused. " +
            "Check the existing data and backups instead of re-initializing.",
    );
    return 1;
  }

  const result = await manager.load({ allowInitialization: true });
  if (result.status === "ready" && result.lastLoad.source === "initialization") {
    log("Initial configuration created.");
    return 0;
  }
  if (result.status === "recovery" && result.code === "write-commit-uncertain") {
    errorLog(
      "Initialization result is uncertain: the write may have been published. " +
        "Check the data directory state manually; do not retry automatically.",
    );
    return 1;
  }
  if (result.status === "recovery") {
    errorLog(`Configuration initialization failed (${result.code}).`);
    return 1;
  }
  errorLog("Configuration initialization did not produce an initial configuration.");
  return 1;
}

const entryPoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entryPoint === import.meta.url) {
  runConfigInit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("Configuration initialization failed.");
      process.exitCode = 1;
    });
}
