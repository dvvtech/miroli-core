import { randomUUID } from "node:crypto";
import { CONFIGURATION_SCHEMA_VERSION, type MiroliConfiguration } from "@miroli/shared";
import { DEFAULT_WIDGET_STYLE, parseConfiguration } from "./parse.js";

export interface CreateDefaultConfigurationOptions {
  /** IANA time zone for the device; defaults to the system zone, falling back to "UTC". */
  timeZone?: string;
  /**
   * Id generator for the page and its initial clock widget, called in that
   * order; defaults to crypto.randomUUID. Injected in tests for determinism.
   */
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
 * Builds a fresh initial configuration (schema v2 / revision 1, one active
 * "Главная" page holding a single visible `miroli.clock` widget centred on
 * the 1920×1080 / 1080×1920 reference canvases, using the device language
 * and time zone). The clock is created only here, at first initialization
 * of a new mirror; existing configurations — including empty pages and
 * pages whose clock was deleted — are never touched by this factory. New
 * clocks blink the separator by default (`blinkSeparator: true`); migrated
 * existing clocks keep their previously stored behaviour.
 * The clock settings below pin the fields that define the initial
 * appearance; the remaining schema fields are resolved to their defaults
 * by the widget at runtime.
 *
 * Every call returns an independent object. The result is run through the
 * same validator as external input; invalid injected options raise an
 * Error naming the first issue instead of silently falling back. Creating
 * defaults is always explicit — validation failures elsewhere never
 * trigger this factory automatically.
 */
export function createDefaultConfiguration(
  options: CreateDefaultConfigurationOptions = {},
): MiroliConfiguration {
  const nextId = options.uuid ?? randomUUID;
  const pageId = nextId();
  const widgetId = nextId();
  const candidate: MiroliConfiguration = {
    schemaVersion: CONFIGURATION_SCHEMA_VERSION,
    revision: 1,
    device: {
      name: "Miroli",
      language: "ru",
      timeZone: options.timeZone ?? systemTimeZone(),
      hourFormat: "24",
      dateFormat: "inherit",
    },
    display: { rotation: 0 },
    editor: {
      showGrid: true,
      snapToGrid: true,
      gridSize: 30,
      snapToCenter: true,
      snapToWidgets: true,
      showGuides: true,
    },
    pageRotation: { enabled: false, intervalSeconds: 30 },
    activePageId: pageId,
    pages: [
      {
        id: pageId,
        name: "Главная",
        background: { color: "#000000" },
        autoRotation: { enabled: true, intervalSeconds: null },
        widgets: [
          {
            id: widgetId,
            type: "miroli.clock",
            settingsVersion: 1,
            name: "Часы",
            visible: true,
            layouts: {
              landscape: {
                x: 600,
                y: 405,
                width: 720,
                height: 270,
                zIndex: 0,
                locked: false,
                source: "user",
              },
              portrait: {
                x: 180,
                y: 825,
                width: 720,
                height: 270,
                zIndex: 0,
                locked: false,
                source: "user",
              },
            },
            style: { ...DEFAULT_WIDGET_STYLE },
            settings: {
              appearance: "classic",
              timeFont: "inter",
              timeFontWeight: "300",
              hourFormat: "24",
              useDeviceLanguage: true,
              useDeviceTimeZone: true,
              showCity: false,
              showDate: true,
              showWeekday: true,
              showSeconds: false,
              blinkSeparator: true,
            },
          },
        ],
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
