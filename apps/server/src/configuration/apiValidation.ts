import { isDeepStrictEqual } from "node:util";
import {
  builtinWidgetRegistry,
  resolveSettings,
  type MiroliConfiguration,
  type WidgetInstance,
} from "@miroli/shared";

/**
 * Server-side authorization and widget validation for the Configuration
 * API (MC-004A, sections 6 and 10). Pure functions over two validated
 * documents; they never mutate either one.
 */

/**
 * Sections a trusted panel may never change: device identity/regional
 * parameters and the physical screen rotation are owner-only. The check
 * compares the candidate against the still-current saved document, so
 * it cannot be bypassed by sending a full document or by racing a
 * role change — the HTTP layer re-runs it inside the manager queue.
 */
export function panelChangesAdminSections(
  current: MiroliConfiguration,
  candidate: MiroliConfiguration,
): boolean {
  return (
    !isDeepStrictEqual(candidate.device, current.device) ||
    !isDeepStrictEqual(candidate.display, current.display)
  );
}

interface WidgetIssue {
  code: string;
  path: string;
}

/**
 * Validates widget instances of a candidate document against the
 * built-in registry:
 *
 * - an instance whose id, type and settingsVersion are unchanged from
 *   the saved document is preserved as-is (unknown future types and
 *   versions survive untouched, together with their opaque settings);
 * - a changed or brand-new instance must name a known built-in type at
 *   its registry settingsVersion, and its known settings fields must
 *   satisfy the widget's schema (unknown settings keys stay allowed —
 *   they are preserved opaquely, exactly as in storage).
 */
export function validateCandidateWidgets(
  current: MiroliConfiguration,
  candidate: MiroliConfiguration,
): WidgetIssue[] {
  const currentById = new Map<string, WidgetInstance>();
  for (const page of current.pages) {
    for (const widget of page.widgets) currentById.set(widget.id, widget);
  }
  const issues: WidgetIssue[] = [];
  for (let pageIndex = 0; pageIndex < candidate.pages.length; pageIndex++) {
    const page = candidate.pages[pageIndex] as MiroliConfiguration["pages"][number];
    for (let widgetIndex = 0; widgetIndex < page.widgets.length; widgetIndex++) {
      const widget = page.widgets[widgetIndex] as WidgetInstance;
      const path = `pages[${pageIndex}].widgets[${widgetIndex}]`;
      const existing = currentById.get(widget.id);
      if (
        existing !== undefined &&
        existing.type === widget.type &&
        existing.settingsVersion === widget.settingsVersion
      ) {
        // Preservation path: known types still get their settings
        // checked so a panel cannot smuggle invalid known values, but
        // unknown/future instances pass through untouched.
        const record = builtinWidgetRegistry.get(widget.type);
        if (record !== undefined && record.manifest.settingsVersion === widget.settingsVersion) {
          const resolved = resolveSettings(record.settings, widget.settings);
          if (!resolved.success) {
            for (const issue of resolved.issues) {
              issues.push({ code: issue.code, path: `${path}.settings.${issue.path}` });
            }
          }
        }
        continue;
      }
      const record = builtinWidgetRegistry.get(widget.type);
      if (record === undefined) {
        issues.push({ code: "unknown_widget_type", path: `${path}.type` });
        continue;
      }
      if (record.manifest.settingsVersion !== widget.settingsVersion) {
        issues.push({ code: "unsupported_settings_version", path: `${path}.settingsVersion` });
        continue;
      }
      const resolved = resolveSettings(record.settings, widget.settings);
      if (!resolved.success) {
        for (const issue of resolved.issues) {
          issues.push({ code: issue.code, path: `${path}.settings.${issue.path}` });
        }
      }
    }
  }
  return issues;
}
