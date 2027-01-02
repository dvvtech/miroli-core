import type {
  DisplayRotation,
  LayoutOrientation,
  MiroliConfiguration,
  PageConfiguration,
} from "@miroli/shared";
import { randomUuid } from "./uuid.js";

export const ROTATION_MIN = 5;
export const ROTATION_MAX = 86400;

export function cloneConfig(config: MiroliConfiguration): MiroliConfiguration {
  return JSON.parse(JSON.stringify(config)) as MiroliConfiguration;
}

export function splitSeconds(total: number): { h: number; m: number; s: number } {
  const t = Math.max(0, Math.floor(total));
  return { h: Math.floor(t / 3600), m: Math.floor((t % 3600) / 60), s: t % 60 };
}

export function joinSeconds(h: number, m: number, s: number): number | null {
  if (![h, m, s].every((v) => Number.isInteger(v) && v >= 0)) return null;
  if (m > 59 || s > 59) return null;
  return h * 3600 + m * 60 + s;
}

export function validInterval(v: number): boolean {
  return Number.isInteger(v) && v >= ROTATION_MIN && v <= ROTATION_MAX;
}

/** Assumed main-screen size until MC-004C delivers real geometry (B spec). */
export function referenceViewport(rotation: DisplayRotation): { width: number; height: number } {
  return rotation === 90 || rotation === 270
    ? { width: 1080, height: 1920 }
    : { width: 1920, height: 1080 };
}

export function orientationFor(rotation: DisplayRotation): LayoutOrientation {
  return rotation === 90 || rotation === 270 ? "portrait" : "landscape";
}

export function newPage(name: string, uuid: () => string = randomUuid): PageConfiguration {
  return {
    id: uuid(),
    name,
    background: { color: "#000000" },
    autoRotation: { enabled: true, intervalSeconds: null },
    widgets: [],
  };
}

export function duplicatePage(
  source: PageConfiguration,
  name: string,
  uuid: () => string = randomUuid,
): PageConfiguration {
  const copy = JSON.parse(JSON.stringify(source)) as PageConfiguration;
  copy.id = uuid();
  copy.name = name;
  for (const widget of copy.widgets) widget.id = uuid();
  return copy;
}

export function movePage(
  pages: PageConfiguration[],
  from: number,
  to: number,
): PageConfiguration[] {
  if (from < 0 || from >= pages.length || to < 0 || to >= pages.length || from === to) return pages;
  const next = [...pages];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** Returns new page list after deleting id, or null when id is last/unknown. */
export function removePage(pages: PageConfiguration[], id: string): PageConfiguration[] | null {
  if (pages.length <= 1 || !pages.some((p) => p.id === id)) return null;
  return pages.filter((p) => p.id !== id);
}

export function participatingCount(config: MiroliConfiguration): number {
  return config.pages.filter((p) => p.autoRotation.enabled).length;
}
