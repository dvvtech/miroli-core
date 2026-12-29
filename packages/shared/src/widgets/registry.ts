/**
 * In-memory access to the generated built-in widget type registry (MC-003C).
 *
 * The data itself is produced at build time by `tools/widgets/generate.ts`
 * and lives in the generated `widgets/generated/registry.ts` module, which
 * re-exports the helpers from here. This module is pure and browser-safe:
 * importing it never executes a widget client module, touches the DOM or
 * reads the filesystem.
 *
 * Records are deep-cloned and deeply frozen at creation, so no consumer can
 * mutate the shared structure for the others. Lookup uses a `Map`, so
 * unknown identifiers — including inherited names such as `toString` —
 * simply return `undefined`. The registry describes built-in types only; it
 * does not change configuration v1 and never rejects a stored unknown
 * `WidgetInstance.type`.
 */

import type { WidgetManifest } from "./manifest.js";
import type { SettingsSchema } from "./settings.js";

export interface BuiltinWidgetTypeRecord {
  readonly manifest: WidgetManifest;
  readonly settings: SettingsSchema;
}

export interface BuiltinWidgetRegistry {
  /** All records, frozen, in registry order (sorted by manifest id). */
  list(): readonly BuiltinWidgetTypeRecord[];
  /** The record for a widget type id, or `undefined` when unknown. */
  get(id: string): BuiltinWidgetTypeRecord | undefined;
}

type RecordValue = { [key: string]: unknown };

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-freezes plain JSON-shaped data in place. Own keys are visited via
 * `Reflect.ownKeys`, so an own `__proto__` data property (from JSON) is
 * treated as data and never as a prototype assignment.
 */
function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(Reflect.get(value, key));
  }
  Object.freeze(value);
}

/**
 * Builds an immutable registry from generated records. The input is cloned
 * through JSON so later mutation of the source objects cannot leak in, and
 * so an own `__proto__` key survives exactly as data.
 */
export function createBuiltinWidgetRegistry(
  records: readonly BuiltinWidgetTypeRecord[],
): BuiltinWidgetRegistry {
  if (!Array.isArray(records)) {
    throw new TypeError("Widget registry records must be an array");
  }
  const cloned: unknown = JSON.parse(JSON.stringify(records));
  if (!Array.isArray(cloned)) {
    throw new TypeError("Widget registry records must be an array");
  }
  const byId = new Map<string, BuiltinWidgetTypeRecord>();
  for (const raw of cloned as unknown[]) {
    if (!isPlainObject(raw) || !isPlainObject(raw.manifest) || !isPlainObject(raw.settings)) {
      throw new TypeError("Widget registry record must contain manifest and settings objects");
    }
    const id: unknown = raw.manifest.id;
    if (typeof id !== "string") {
      throw new TypeError("Widget registry manifest id must be a string");
    }
    if (byId.has(id)) {
      throw new TypeError("Duplicate widget type id in registry");
    }
    const record = raw as unknown as BuiltinWidgetTypeRecord;
    deepFreeze(record);
    byId.set(id, record);
  }
  const list: readonly BuiltinWidgetTypeRecord[] = Object.freeze([...byId.values()]);
  return Object.freeze({
    list(): readonly BuiltinWidgetTypeRecord[] {
      return list;
    },
    get(id: string): BuiltinWidgetTypeRecord | undefined {
      return byId.get(id);
    },
  });
}
