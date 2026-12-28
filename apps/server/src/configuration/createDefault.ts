import { randomUUID } from "node:crypto";
import { CONFIGURATION_SCHEMA_VERSION, type MiroliConfiguration } from "@miroli/shared";
import { parseConfiguration } from "./parse.js";

export interface CreateDefaultConfigurationOptions {
  /** IANA time zone for the device; defaults to the system zone, falling back to "UTC". */
  timeZone?: string;
  /** Page id generator; defaults to crypto.randomUUID. Injected in tests for determinism. */
  uuid?: () => string;
}

function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Builds a fresh initial configuration (schema/revision 1, one empty
 * "Главная" page). Every call returns an independent object. The result is
 * run through the same validator as external input; invalid injected
 * options raise an Error naming the first issue instead of silently
 * falling back. Creating defaults is always explicit — validation failures
 * elsewhere never trigger this factory automatically.
 */
export function createDefaultConfiguration(
  options: CreateDefaultConfigurationOptions = {},
): MiroliConfiguration {
  const pageId = (options.uuid ?? randomUUID)();
  const candidate: MiroliConfiguration = {
    schemaVersion: CONFIGURATION_SCHEMA_VERSION,
    revision: 1,
    device: {
      name: "Miroli",
      language: "ru",
      timeZone: options.timeZone ?? systemTimeZone(),
    },
    display: { rotation: 0 },
    editor: { showGrid: true, snapToGrid: true, gridSize: 30 },
    activePageId: pageId,
    pages: [
      {
        id: pageId,
        name: "Главная",
        background: { color: "#000000" },
        widgets: [],
      },
    ],
  };

  const result = parseConfiguration(candidate);
  if (!result.success) {
    const first = result.issues[0];
    throw new Error(
      `Invalid default configuration options${first ? ` at ${first.path}: ${first.message}` : ""}`,
    );
  }
  return result.value;
}
