import type { MiroliConfigurationV1 } from "@miroli/shared";

/**
 * Pure v1 → v2 migration step (MC-004A). The loader validates the source
 * with the v1 parser, hands this step a fresh clone, validates the result
 * with the v2 parser, and bumps `revision` by exactly one for the whole
 * chain — this function therefore never touches `revision`.
 *
 * Everything user-owned is preserved verbatim: ids, page/widget order,
 * the startup page, widget settings (including unknown keys, future
 * settingsVersions and an absent `blinkSeparator`, which keeps the
 * existing clock's behaviour). Only the new v2 fields are added with
 * behaviour-neutral defaults (rotation off, locale inheritance, layouts
 * marked as user layouts so a future orientation adaptation must not
 * overwrite them).
 */
export function migrateConfigurationV1toV2(document: unknown): unknown {
  const source = document as MiroliConfigurationV1;
  return {
    schemaVersion: 2,
    revision: source.revision,
    device: {
      ...source.device,
      hourFormat: "24",
      dateFormat: "inherit",
    },
    display: { ...source.display },
    editor: {
      ...source.editor,
      snapToCenter: true,
      snapToWidgets: true,
      showGuides: true,
    },
    pageRotation: { enabled: false, intervalSeconds: 30 },
    activePageId: source.activePageId,
    pages: source.pages.map((page) => ({
      ...page,
      autoRotation: { enabled: true, intervalSeconds: null },
      widgets: page.widgets.map((widget) => ({
        ...widget,
        layouts: Object.fromEntries(
          Object.entries(widget.layouts).map(([orientation, layout]) => [
            orientation,
            { ...layout, source: "user" },
          ]),
        ),
        settings: { ...widget.settings },
      })),
    })),
  };
}
