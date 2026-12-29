/**
 * Pure projection of a configuration snapshot onto the D3 delivery
 * payload (MC-003G2). Every field is enumerated explicitly per level;
 * the source document is never copied wholesale, mutated, or written
 * back. The projection carries no `streamId`/`sequence` — the service
 * owns numbering and validates the assembled snapshot with
 * `parseDisplayState` before publishing.
 */

import {
  builtinWidgetRegistry,
  type DisplayReadyState,
  type DisplayRecoveryState,
  type DisplayWidget,
  type JsonValue,
  type LayoutOrientation,
  type MiroliConfiguration,
  type PageConfiguration,
  type WidgetInstance,
} from "@miroli/shared";
import type { ConfigurationSnapshot } from "../configuration/index.js";

export type DisplayStatePayload =
  | Omit<DisplayReadyState, "streamId" | "sequence">
  | Omit<DisplayRecoveryState, "streamId" | "sequence">;

export interface DisplayProjection {
  payload: DisplayStatePayload;
  /** Page to show next: the resolved page in `ready`, retained UUID in recovery. */
  currentPageId: string | undefined;
}

const ORIENTATIONS: readonly LayoutOrientation[] = ["landscape", "portrait"];

function isScalar(value: JsonValue): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Selects the settings fields a Display may receive (G2 §5): only own
 * fields declared by a compatible built-in schema, scalars as stored,
 * non-scalars replaced by `null` so nested private data never reaches
 * the screen. Unknown types and version mismatches yield `{}` while
 * the instance type/version are preserved for Runtime isolation.
 */
function projectSettings(widget: WidgetInstance): Record<string, JsonValue> {
  const record = builtinWidgetRegistry.get(widget.type);
  if (record === undefined || record.manifest.settingsVersion !== widget.settingsVersion) {
    return {};
  }
  const entries: [string, JsonValue][] = [];
  for (const field of Object.keys(record.settings)) {
    if (!Object.hasOwn(widget.settings, field)) continue;
    const value = widget.settings[field] as JsonValue;
    entries.push([field, isScalar(value) ? value : null]);
  }
  // Object.fromEntries defines own properties, so a schema field named
  // "__proto__" stays data instead of mutating the prototype.
  return Object.fromEntries(entries) as Record<string, JsonValue>;
}

function projectWidget(widget: WidgetInstance): DisplayWidget {
  const layouts: DisplayWidget["layouts"] = {};
  for (const orientation of ORIENTATIONS) {
    const layout = widget.layouts[orientation];
    if (layout === undefined) continue;
    layouts[orientation] = {
      x: layout.x,
      y: layout.y,
      width: layout.width,
      height: layout.height,
      zIndex: layout.zIndex,
    };
  }
  return {
    id: widget.id,
    type: widget.type,
    settingsVersion: widget.settingsVersion,
    visible: widget.visible,
    layouts,
    style: {
      opacity: widget.style.opacity,
      backgroundColor: widget.style.backgroundColor,
      borderRadius: widget.style.borderRadius,
      borderWidth: widget.style.borderWidth,
      borderColor: widget.style.borderColor,
      padding: widget.style.padding,
      rotation: widget.style.rotation,
    },
    settings: projectSettings(widget),
  };
}

function findPage(
  configuration: MiroliConfiguration,
  pageId: string | undefined,
): PageConfiguration | undefined {
  if (pageId === undefined) return undefined;
  return configuration.pages.find((page) => page.id === pageId);
}

/**
 * Builds the comparable payload for a manager snapshot. In `ready` the
 * retained page is looked up by UUID regardless of order or the new
 * `activePageId`; when it is gone the document start page is used. In
 * recovery (and `uninitialized`) the payload is the minimal D3 shape
 * and the retained UUID is preserved internally.
 */
export function projectDisplayState(
  snapshot: ConfigurationSnapshot,
  currentPageId: string | undefined,
): DisplayProjection {
  if (snapshot.status !== "ready") {
    return { payload: { status: "recovery" }, currentPageId };
  }
  const { configuration } = snapshot;
  const page =
    findPage(configuration, currentPageId) ?? findPage(configuration, configuration.activePageId);
  // A validated v1 document always contains its active page; the
  // fallback only guards against a hand-built snapshot.
  if (page === undefined) {
    return { payload: { status: "recovery" }, currentPageId };
  }
  return {
    payload: {
      status: "ready",
      revision: configuration.revision,
      language: configuration.device.language,
      timeZone: configuration.device.timeZone,
      rotation: configuration.display.rotation,
      page: {
        id: page.id,
        background: { color: page.background.color },
        widgets: page.widgets.map(projectWidget),
      },
    },
    currentPageId: page.id,
  };
}
