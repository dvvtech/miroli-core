import type { ConfigurationStatusResponse } from "@miroli/shared";
import type { ConfigurationSnapshot } from "./configuration/index.js";

/**
 * Maps the in-memory manager snapshot to the browser-safe status response
 * (MC-002E) by explicit enumeration: the configuration document,
 * generationId, diagnostics and exception text never leave the server.
 */
export function toConfigurationStatusResponse(
  snapshot: ConfigurationSnapshot,
): ConfigurationStatusResponse {
  if (snapshot.status === "ready") {
    return {
      status: "ready",
      schemaVersion: snapshot.lastLoad.schemaVersion,
      revision: snapshot.configuration.revision,
      source: snapshot.lastLoad.source,
      migrated: snapshot.lastLoad.migrated,
      warnings: snapshot.lastLoad.warnings.map((warning) => warning.code),
      writeObstacles: snapshot.lastLoad.writeObstacles.map((obstacle) => obstacle.code),
      canRetry: snapshot.lastLoad.writeObstacles.length > 0,
    };
  }
  if (snapshot.status === "recovery") {
    const response: ConfigurationStatusResponse = {
      status: "recovery",
      code: snapshot.code,
      canRetry: true,
    };
    if ("role" in snapshot && snapshot.role !== undefined) response.role = snapshot.role;
    if ("stage" in snapshot && snapshot.stage !== undefined) response.stage = snapshot.stage;
    return response;
  }
  // "uninitialized" cannot be observed after the startup load; report it as
  // a retryable recovery instead of inventing a revision.
  return { status: "recovery", code: "load-failed", canRetry: true };
}
