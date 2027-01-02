import type { MiroliConfiguration } from "@miroli/shared";
import type { ConfirmedDoc, PanelFetch } from "../stores/panel.js";

export interface MergeConflict {
  path: string;
  ours: unknown;
  theirs: unknown;
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (isPlain(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out.set(prefix, value);
  }
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!;
    if (!isPlain(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three-way merge at leaf level: our changed leaves win, their changed
 * leaves are kept, leaves changed by both sides differently are reported
 * as conflicts (merged value defaults to ours until the user confirms).
 */
export function threeWayMerge<T extends Record<string, unknown>>(
  base: T,
  theirs: T,
  ours: T,
): { merged: T; conflicts: MergeConflict[] } {
  const b = new Map<string, unknown>();
  const th = new Map<string, unknown>();
  const ou = new Map<string, unknown>();
  flatten(base, "", b);
  flatten(theirs, "", th);
  flatten(ours, "", ou);
  const merged: Record<string, unknown> = JSON.parse(JSON.stringify(theirs)) as Record<
    string,
    unknown
  >;
  const conflicts: MergeConflict[] = [];
  const paths = new Set<string>([...b.keys(), ...th.keys(), ...ou.keys()]);
  for (const path of paths) {
    const oursChanged = !eq(ou.get(path), b.get(path));
    const theirsChanged = !eq(th.get(path), b.get(path));
    if (oursChanged && theirsChanged && !eq(ou.get(path), th.get(path))) {
      conflicts.push({ path, ours: ou.get(path), theirs: th.get(path) });
      setPath(merged, path, ou.get(path));
    } else if (oursChanged) {
      setPath(merged, path, ou.get(path));
    }
    // theirs-only changes are already present in the merged clone.
  }
  return { merged: merged as T, conflicts };
}

export function displayValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null) return "null";
  return JSON.stringify(v) ?? String(v);
}

/** Fresh confirmed document from the server; null on any failure. */
export async function fetchFreshDoc(fetchFn: PanelFetch): Promise<ConfirmedDoc | null> {
  try {
    const res = await fetchFn("/api/v1/configuration", { cache: "no-store" });
    if (!res.ok) return null;
    const body: unknown = await res.json().catch(() => null);
    if (typeof body !== "object" || body === null) return null;
    const b = body as Partial<ConfirmedDoc>;
    if (typeof b.generationId !== "string" || typeof b.revision !== "number") return null;
    if (typeof b.configuration !== "object" || b.configuration === null) return null;
    return b as ConfirmedDoc;
  } catch {
    return null;
  }
}

export type { MiroliConfiguration };
