import type { SaveOutcome } from "../stores/panel.js";

export function outcomeMessageKey(outcome: SaveOutcome): string | null {
  switch (outcome) {
    case "saved":
      return null;
    case "conflict":
      return "errors.conflict";
    case "forbidden":
      return "errors.forbidden";
    case "invalid":
      return "errors.invalid";
    case "uncertain":
      return "errors.uncertain";
    case "busy":
      return "errors.busy";
    case "not-ready":
      return "errors.notReady";
    case "write-blocked":
      return "errors.writeBlocked";
    case "revision-overflow":
      return "errors.revisionOverflow";
    case "not-committed":
      return "errors.notCommitted";
    case "page-not-found":
      return "errors.pageNotFound";
    default:
      return "errors.generic";
  }
}

export function isDuplicateSupported(page: {
  widgets: Array<{ type: string; settingsVersion: number }>;
}): boolean {
  return page.widgets.every((w) => w.type === "miroli.clock" && w.settingsVersion === 1);
}
