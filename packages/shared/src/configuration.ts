/**
 * Configuration document v1 (MC-002A).
 *
 * These types describe the parsed output of the server-side validator
 * (`parseConfiguration` in apps/server). They are pure types plus one
 * constant, so the module stays usable in the browser.
 *
 * Color values in validated documents are limited to the MVP subset:
 * `#RRGGBB`, `#RRGGBBAA` (case-insensitive hex) or `transparent`.
 * Arbitrary CSS expressions are not part of the format.
 */

export const CONFIGURATION_SCHEMA_VERSION = 1 as const;

export type DisplayRotation = 0 | 90 | 180 | 270;

export type LayoutOrientation = "portrait" | "landscape";

export interface DeviceConfiguration {
  name: string;
  /** BCP 47 language tag, e.g. "ru" or "en-US". */
  language: string;
  /** IANA time zone identifier, e.g. "Europe/Moscow" or "UTC". */
  timeZone: string;
}

export interface DisplayConfiguration {
  rotation: DisplayRotation;
}

export interface EditorConfiguration {
  showGrid: boolean;
  snapToGrid: boolean;
  gridSize: number;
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
  widgets: WidgetInstance[];
}

export interface MiroliConfiguration {
  schemaVersion: typeof CONFIGURATION_SCHEMA_VERSION;
  revision: number;
  device: DeviceConfiguration;
  display: DisplayConfiguration;
  editor: EditorConfiguration;
  activePageId: string;
  pages: PageConfiguration[];
}
