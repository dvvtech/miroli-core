import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { parseServerConfig } from "./config.js";
import {
  ConfigurationManager,
  ConfigurationStorage,
  resolveDataDir,
} from "./configuration/index.js";

const serverDir = dirname(fileURLToPath(import.meta.url)); // apps/server/dist
const workspaceRoot = join(serverDir, "..", "..", ".."); // repository root
const controlPanelDir = join(workspaceRoot, "apps", "control-panel", "dist");
const displayDir = join(workspaceRoot, "apps", "display", "dist");

async function main(): Promise<void> {
  const config = parseServerConfig();
  const built = await buildApp({
    configurationManager: new ConfigurationManager(new ConfigurationStorage(resolveDataDir())),
    panelAddress: config.panelAddress,
    panelHostname: config.panelHostname,
    panelExcludedAddresses: config.excludedPanelAddresses,
    logger: true,
    staticDirs: {
      ...(existsSync(controlPanelDir) ? { controlPanelDir } : {}),
      ...(existsSync(displayDir) ? { displayDir } : {}),
    },
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    built.app.log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    void built
      .close()
      .then(() => {
        clearTimeout(force);
        process.exit(0);
      })
      .catch((error: unknown) => {
        built.app.log.error({ err: error }, "error during shutdown");
        process.exit(1);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  const address = await built.app.listen({ host: config.host, port: config.port });
  built.app.log.info({ address, host: config.host, port: config.port }, "server listening");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
