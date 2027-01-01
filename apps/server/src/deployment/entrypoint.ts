import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * True when this module is the process entry point, resolving symlinks
 * on both sides (MC-003J5B-R1 F2): launching through
 * `<core>/current -> releases/<sha>` must still run `main`.
 */
export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
