/**
 * Configuration document v2 (MC-004A).
 *
 * These types describe the parsed output of the server-side validator
 * (`parseConfiguration` in apps/server). They are pure types plus one
 * constant, so the module stays usable in the browser.
 *
 * Color values in validated documents are limited to the MVP subset:
 * `#RRGGBB`, `#RRGGBBAA` (case-insensitive hex) or `transparent`.
 * Arbitrary CSS expressions are not part of the format.
 *
 * v1 documents remain readable through the loader's migration chain
 * (see `ConfigurationV1` below and the server-side `parseConfigurationV1`);
 * production parsing/saving targets v2 only.
 */

export const CONFIGURATION_SCHEMA_VERSION = 2 as const;

export type DisplayRotation = 0 | 90 | 180 | 270;

export type LayoutOrientation = "portrait" | "landscape";

/** Device-level 12/24-hour preference (MC-004A); widgets may override it. */
export type HourFormat = "12" | "24";

/**
 * Device-level date-format preference (MC-004A). `"inherit"` means the
 * locale derived from `device.language` decides; the other values mirror
 * the built-in clock's named date formats.
 */
export type DeviceDateFormat = "inherit" | "long" | "short" | "dot" | "dash" | "slash";

export interface DeviceConfiguration {
  name: string;
  /** BCP 47 language tag, e.g. "ru" or "en-US". */
  language: string;
  /** IANA time zone identifier, e.g. "Europe/Moscow" or "UTC". */
  timeZone: string;
  hourFormat: HourFormat;
  dateFormat: DeviceDateFormat;
}

export interface DisplayConfiguration {
  rotation: DisplayRotation;
}

export interface EditorConfiguration {
  showGrid: boolean;
  snapToGrid: boolean;
  gridSize: number;
  snapToCenter: boolean;
  snapToWidgets: boolean;
  showGuides: boolean;
}

/** Global automatic page rotation (MC-004A); per-page overrides live on pages. */
export interface PageRotationConfiguration {
  enabled: boolean;
  /** Whole seconds, 5…86400. */
  intervalSeconds: number;
}

/**
 * Per-page automatic rotation participation. `intervalSeconds: null`
 * inherits the global `pageRotation.intervalSeconds`.
 */
export interface PageAutoRotationConfiguration {
  enabled: boolean;
  /** Whole seconds, 5…86400, or null to inherit the global interval. */
  intervalSeconds: number | null;
}

export interface PageBackground {
  color: string;
}

export interface WidgetLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  locked: boolean;
  /**
   * `"user"` for layouts placed explicitly by the user (including every
   * layout migrated from v1); `"auto"` for layouts synthesized later by
   * orientation adaptation (MC-004C), which may be regenerated without
   * touching user layouts.
   */
  source: "user" | "auto";
}

/** At least one orientation must be present; enforced by the validator. */
export type WidgetLayouts = Partial<Record<LayoutOrientation, WidgetLayout>>;

export interface WidgetStyle {
  opacity: number;
  backgroundColor: string;
  borderRadius: number;
  borderWidth: number;
  borderColor: string;
  padding: number;
  rotation: number;
}

/** JSON-compatible value stored opaquely inside widget settings. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface WidgetInstance {
  id: string;
  type: string;
  settingsVersion: number;
  name: string;
  visible: boolean;
  layouts: WidgetLayouts;
  style: WidgetStyle;
  settings: { [key: string]: JsonValue };
}

export interface PageConfiguration {
  id: string;
  name: string;
  background: PageBackground;
  autoRotation: PageAutoRotationConfiguration;
  widgets: WidgetInstance[];
}

export interface MiroliConfiguration {
  schemaVersion: typeof CONFIGURATION_SCHEMA_VERSION;
  revision: number;
  device: DeviceConfiguration;
  display: DisplayConfiguration;
  editor: EditorConfiguration;
  pageRotation: PageRotationConfiguration;
  /** The startup page shown after a Backend restart; not the current page. */
  activePageId: string;
  pages: PageConfiguration[];
}

// --------------------------------------------------------------------- v1

/** Layout before MC-004A: no `source` distinction existed. */
export interface WidgetLayoutV1 {
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  locked: boolean;
}

export type WidgetLayoutsV1 = Partial<Record<LayoutOrientation, WidgetLayoutV1>>;

export interface WidgetInstanceV1 {
  id: string;
  type: string;
  settingsVersion: number;
  name: string;
  visible: boolean;
  layouts: WidgetLayoutsV1;
  style: WidgetStyle;
  settings: { [key: string]: JsonValue };
}

export interface PageConfigurationV1 {
  id: string;
  name: string;
  background: PageBackground;
  widgets: WidgetInstanceV1[];
}

export interface DeviceConfigurationV1 {
  name: string;
  language: string;
  timeZone: string;
}

export interface EditorConfigurationV1 {
  showGrid: boolean;
  snapToGrid: boolean;
  gridSize: number;
}

/** The pre-MC-004A document shape, kept for the v1→v2 migration only. */
export interface MiroliConfigurationV1 {
  schemaVersion: 1;
  revision: number;
  device: DeviceConfigurationV1;
  display: DisplayConfiguration;
  editor: EditorConfigurationV1;
  activePageId: string;
  pages: PageConfigurationV1[];
}
