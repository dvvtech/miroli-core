/**
 * DOM placement layer for one already-selected page (MC-003E, D3).
 *
 * The layer owns only placement: canvas geometry/rotation, per-widget
 * outer rectangles and `WidgetStyle`, and forwarding effective inputs to
 * the existing widget Runtime from MC-003D. Loading, settings validation,
 * Shadow DOM creation and the instance lifecycle stay in the Runtime;
 * this module never chooses the active page and never invents layouts.
 *
 * Example:
 *
 * ```ts
 * const layer = createWidgetPlacementLayer(container);
 * layer.apply({
 *   page,
 *   locale: device.language,
 *   timeZone: device.timeZone,
 *   rotation: config.display.rotation, // available size is measured
 * });
 * // or with an explicit available size (CSS px, before rotation):
 * layer.apply({ page, locale, timeZone, rotation, size: { width: 1920, height: 1080 } });
 * layer.resize(); // re-measure the container, applies the last input
 * layer.destroy(); // idempotent: Runtime, DOM, observers are released
 * ```
 *
 * A zero/invalid available size (hidden container) defers recalculation:
 * nothing invalid reaches the Runtime and the last applied state is kept
 * until a usable size arrives.
 */
import { builtinWidgetRegistry } from "@miroli/shared";
import type {
  BuiltinWidgetRegistry,
  DisplayRotation,
  PageConfiguration,
  WidgetInstance,
  WidgetManifest,
  WidgetStyle,
} from "@miroli/shared";
import {
  createWidgetRuntime,
  type WidgetRuntime,
  type WidgetRuntimeDependencies,
} from "../runtime/runtime";
import {
  computeCanvasGeometry,
  innerSize,
  scaleFactorFor,
  selectWidgetLayout,
  type AvailableSize,
  type CanvasGeometry,
} from "./geometry";

export type { AvailableSize, CanvasGeometry } from "./geometry";
export {
  canvasPointToScreen,
  computeCanvasGeometry,
  innerSize,
  scaleFactorFor,
  selectWidgetLayout,
} from "./geometry";

export interface WidgetPlacementInput {
  /** The one page to show; already validated by Core. Never mutated here. */
  readonly page: PageConfiguration;
  /** Device language, forwarded to every instance. */
  readonly locale: string;
  /** Device IANA time zone, forwarded to every instance. */
  readonly timeZone: string;
  /** Software clockwise screen rotation from `display.rotation`. */
  readonly rotation: DisplayRotation;
  /**
   * Available area in CSS pixels before the software rotation. Optional:
   * when omitted the container is measured (and observed, if
   * `ResizeObserver` is available).
   */
  readonly size?: AvailableSize;
}

export interface WidgetPlacementDependencies {
  /** Runtime factory; defaults to `createWidgetRuntime(runtimeDependencies)`. */
  readonly createRuntime?: () => WidgetRuntime;
  /** Dependencies forwarded to the default Runtime factory. */
  readonly runtimeDependencies?: WidgetRuntimeDependencies;
  /**
   * Manifest lookup used only to size `scale`-mode content. Defaults to
   * `runtimeDependencies.registry`, then the built-in registry. An unknown
   * type resolves to `undefined` and is treated as `responsive` here; the
   * Runtime independently marks it unavailable.
   */
  readonly registry?: Pick<BuiltinWidgetRegistry, "get">;
  /** Observe the container with `ResizeObserver` when available. Default true. */
  readonly observeResize?: boolean;
}

export interface WidgetPlacementLayer {
  /** Apply (or re-apply) the selected page at the given/current size. */
  apply(input: WidgetPlacementInput): void;
  /** Re-apply the last input with a new size, or the measured container size. */
  resize(size?: AvailableSize): void;
  /** Release Runtime, owned DOM and observers. Safe to call repeatedly. */
  destroy(): void;
}

interface DesiredWidget {
  readonly instance: WidgetInstance;
  readonly index: number;
  readonly layout: NonNullable<ReturnType<typeof selectWidgetLayout>>;
}

interface PlacementEntry {
  readonly id: string;
  /** Outer styled rectangle in logical canvas coordinates. */
  readonly outer: HTMLElement;
  /** Element handed to the Runtime as `host`; sized to the content area. */
  readonly runtimeHost: HTMLElement;
  /** True while this entry has a live Runtime record (upserted). */
  runtimeActive: boolean;
  /** Watches for the Runtime wrapper/container so their sizes stay 100%. */
  observer: MutationObserver | undefined;
  readonly observedShadows: Set<ShadowRoot>;
}

function isUsableSize(size: AvailableSize | undefined): size is AvailableSize {
  return (
    size !== undefined &&
    typeof size.width === "number" &&
    typeof size.height === "number" &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  );
}

function px(value: number): string {
  return `${value}px`;
}

/**
 * CSS transform placing the logical canvas: centre it on the available
 * area centre, rotate clockwise once, then scale. Mirrors
 * `canvasPointToScreen` in geometry.ts.
 */
function canvasTransform(geometry: CanvasGeometry): string {
  const cx = geometry.availableWidth / 2;
  const cy = geometry.availableHeight / 2;
  return (
    `translate(${px(cx)}, ${px(cy)}) rotate(${geometry.rotation}deg) ` +
    `scale(${geometry.scale}) translate(${px(-geometry.logicalWidth / 2)}, ${px(-geometry.logicalHeight / 2)})`
  );
}

export function createWidgetPlacementLayer(
  container: HTMLElement,
  dependencies: WidgetPlacementDependencies = {},
): WidgetPlacementLayer {
  const doc = container.ownerDocument ?? document;
  const runtime: WidgetRuntime =
    dependencies.createRuntime?.() ?? createWidgetRuntime(dependencies.runtimeDependencies ?? {});
  const registry =
    dependencies.registry ?? dependencies.runtimeDependencies?.registry ?? builtinWidgetRegistry;

  let destroyed = false;
  let lastInput: WidgetPlacementInput | undefined;
  let lastValidSize: AvailableSize | undefined;
  let applying = false;

  // --- Owned DOM: stage > canvas > per-widget outer rectangles. ---------
  const hadPosition = container.style.position !== "";
  if (!hadPosition) container.style.position = "relative";

  const stage = doc.createElement("div");
  stage.style.position = "absolute";
  stage.style.left = "0";
  stage.style.top = "0";
  stage.style.right = "0";
  stage.style.bottom = "0";
  stage.style.overflow = "hidden";
  container.append(stage);

  const canvas = doc.createElement("div");
  canvas.style.position = "absolute";
  canvas.style.left = "0";
  canvas.style.top = "0";
  canvas.style.overflow = "hidden";
  canvas.style.transformOrigin = "0 0";
  stage.append(canvas);

  const entries = new Map<string, PlacementEntry>();

  function measure(): AvailableSize | undefined {
    const size = { width: container.clientWidth, height: container.clientHeight };
    return isUsableSize(size) ? size : undefined;
  }

  function lookupManifest(type: string): WidgetManifest | undefined {
    // An unavailable/unknown type must never break its neighbours here;
    // the Runtime reports it as unavailable on its own.
    try {
      return registry.get(type)?.manifest;
    } catch {
      return undefined;
    }
  }

  /** Keep Runtime wrapper and Shadow-DOM container at 100% of the host. */
  function syncRuntimeNodes(entry: PlacementEntry): void {
    for (const child of [...entry.runtimeHost.children]) {
      const wrapper = child as HTMLElement;
      wrapper.style.width = "100%";
      wrapper.style.height = "100%";
      wrapper.style.display = "block";
      const shadow = wrapper.shadowRoot;
      if (shadow === null) continue;
      if (!entry.observedShadows.has(shadow) && entry.observer !== undefined) {
        entry.observedShadows.add(shadow);
        try {
          entry.observer.observe(shadow, { childList: true });
        } catch {
          // Observing a shadow root is best-effort; sizes are re-synced on apply.
        }
      }
      for (const node of [...shadow.children]) {
        if (node.tagName !== "DIV") continue; // skip the Runtime <style> node
        const el = node as HTMLElement;
        el.style.width = "100%";
        el.style.height = "100%";
        el.style.display = "block";
      }
    }
  }

  function createEntry(id: string): PlacementEntry {
    const outer = doc.createElement("div");
    outer.dataset.instanceId = id;
    outer.style.position = "absolute";
    outer.style.overflow = "hidden";
    outer.style.boxSizing = "border-box";
    outer.style.display = "flex";
    outer.style.alignItems = "center";
    outer.style.justifyContent = "center";

    const runtimeHost = doc.createElement("div");
    runtimeHost.style.display = "block";
    runtimeHost.style.flex = "0 0 auto";
    runtimeHost.style.boxSizing = "border-box";
    outer.append(runtimeHost);

    const entry: PlacementEntry = {
      id,
      outer,
      runtimeHost,
      runtimeActive: false,
      observer: undefined,
      observedShadows: new Set(),
    };
    if (typeof MutationObserver === "function") {
      const observer = new MutationObserver(() => syncRuntimeNodes(entry));
      entry.observer = observer;
      try {
        observer.observe(runtimeHost, { childList: true });
      } catch {
        // Best-effort: apply() also syncs sizes synchronously.
      }
    }
    return entry;
  }

  function releaseEntry(entry: PlacementEntry): void {
    if (entry.runtimeActive) {
      runtime.remove(entry.id);
      entry.runtimeActive = false;
    }
    try {
      entry.observer?.disconnect();
    } catch {
      // Disconnect is best-effort; the entry is dropped regardless.
    }
    entry.observedShadows.clear();
    entry.outer.remove();
  }

  function applyOuterStyle(entry: PlacementEntry, desired: DesiredWidget): void {
    const { style } = desired.instance;
    const place = desired.layout;
    const outer = entry.outer;
    outer.style.left = px(place.x);
    outer.style.top = px(place.y);
    outer.style.width = px(place.width);
    outer.style.height = px(place.height);
    outer.style.opacity = String(style.opacity);
    outer.style.backgroundColor = style.backgroundColor;
    outer.style.borderRadius = px(style.borderRadius);
    outer.style.borderWidth = px(style.borderWidth);
    outer.style.borderStyle = "solid";
    outer.style.borderColor = style.borderColor;
    outer.style.padding = px(style.padding);
    // Widget rotation is around its own centre, independent of the screen.
    outer.style.transform = `rotate(${style.rotation}deg)`;
    outer.style.transformOrigin = "center center";
    outer.style.zIndex = String(place.zIndex);
  }

  function render(input: WidgetPlacementInput, geometry: CanvasGeometry): void {
    canvas.style.width = px(geometry.logicalWidth);
    canvas.style.height = px(geometry.logicalHeight);
    canvas.style.backgroundColor = input.page.background.color;
    canvas.style.transform = canvasTransform(geometry);

    // Only visible instances, only with a layout for this orientation.
    const desired: DesiredWidget[] = [];
    input.page.widgets.forEach((instance, index) => {
      if (!instance.visible) return;
      const layout = selectWidgetLayout(instance.layouts, geometry.width, geometry.height);
      if (layout === undefined) return;
      desired.push({ instance, index, layout });
    });
    // Larger zIndex above; ties: later in the page array above. DOM order
    // encodes the tie-break, zIndex the primary key.
    desired.sort((a, b) => a.layout.zIndex - b.layout.zIndex || a.index - b.index);

    const desiredIds = new Set(desired.map((d) => d.instance.id));
    for (const entry of [...entries.values()]) {
      if (!desiredIds.has(entry.id)) {
        entries.delete(entry.id);
        releaseEntry(entry);
      }
    }

    for (const item of desired) {
      const instance = item.instance;
      let entry = entries.get(instance.id);
      if (entry === undefined) {
        entry = createEntry(instance.id);
        entries.set(instance.id, entry);
      }
      // Appending in sorted order both inserts new nodes and re-orders
      // existing ones in place, without recreating Runtime instances.
      canvas.append(entry.outer);
      applyOuterStyle(entry, item);

      const style: WidgetStyle = instance.style;
      const inner = innerSize(item.layout.width, item.layout.height, style);
      if (!(inner.width > 0) || !(inner.height > 0)) {
        // No room for content: free the instance, restore it when a later
        // style/size leaves a positive inner size again.
        if (entry.runtimeActive) {
          runtime.remove(instance.id);
          entry.runtimeActive = false;
        }
        entry.runtimeHost.style.width = "0px";
        entry.runtimeHost.style.height = "0px";
        continue;
      }

      const manifest = lookupManifest(instance.type);
      const host = entry.runtimeHost;
      let contentSize: AvailableSize;
      if (manifest?.layout.resizeMode === "scale") {
        const baseWidth = manifest.layout.defaultWidth;
        const baseHeight = manifest.layout.defaultHeight;
        const factor = scaleFactorFor(inner, baseWidth, baseHeight);
        host.style.width = px(baseWidth);
        host.style.height = px(baseHeight);
        host.style.transform = `scale(${factor})`;
        host.style.transformOrigin = "center center";
        // The Runtime substitutes the manifest size itself in scale mode;
        // the laid-out host box is the base rectangle, visually scaled.
        contentSize = { width: baseWidth, height: baseHeight };
      } else {
        host.style.width = px(inner.width);
        host.style.height = px(inner.height);
        host.style.transform = "";
        contentSize = inner;
      }

      // Same host element per UUID: repeats, moves and style-only changes
      // are deduplicated by the Runtime (no widget method calls), while a
      // genuine settings/locale/timeZone change reaches `update`.
      runtime.upsert({
        instanceId: instance.id,
        type: instance.type,
        settingsVersion: instance.settingsVersion,
        settings: instance.settings,
        locale: input.locale,
        timeZone: input.timeZone,
        size: contentSize,
        host,
      });
      entry.runtimeActive = true;
      syncRuntimeNodes(entry);
    }
  }

  function applyResolved(input: WidgetPlacementInput, size: AvailableSize | undefined): void {
    const geometry = computeCanvasGeometry(size ?? { width: 0, height: 0 }, input.rotation);
    if (geometry === undefined) {
      // Zero/invalid area: defer. Keep the last applied state untouched
      // and do not pass invalid sizes to the Runtime.
      return;
    }
    lastValidSize = { width: size?.width as number, height: size?.height as number };
    if (applying) return;
    applying = true;
    try {
      render(input, geometry);
    } finally {
      applying = false;
    }
  }

  // --- Resize observation (never creates a measurement loop: the stage ---
  // --- is absolutely positioned and the canvas transform is paint-only). -
  let resizeObserver: ResizeObserver | undefined;
  if (dependencies.observeResize !== false && typeof globalThis.ResizeObserver === "function") {
    try {
      resizeObserver = new globalThis.ResizeObserver((observed) => {
        if (destroyed || lastInput === undefined || applying) return;
        const entry = observed[0];
        const rect = entry?.contentRect;
        const size: AvailableSize =
          rect !== undefined && Number.isFinite(rect.width) && Number.isFinite(rect.height)
            ? { width: rect.width, height: rect.height }
            : (measure() ?? { width: 0, height: 0 });
        if (
          lastValidSize !== undefined &&
          size.width === lastValidSize.width &&
          size.height === lastValidSize.height
        ) {
          return; // unchanged: applying again would be a no-op anyway
        }
        applyResolved(lastInput, size);
      });
      resizeObserver.observe(container);
    } catch {
      resizeObserver = undefined;
    }
  }

  function apply(input: WidgetPlacementInput): void {
    if (destroyed) return;
    lastInput = input;
    const size = input.size ?? measure();
    if (input.size !== undefined && isUsableSize(input.size)) {
      lastValidSize = { width: input.size.width, height: input.size.height };
    }
    applyResolved(input, size);
  }

  function resize(size?: AvailableSize): void {
    if (destroyed || lastInput === undefined) return;
    applyResolved(lastInput, size ?? measure());
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    try {
      resizeObserver?.disconnect();
    } catch {
      // Best-effort disconnect during shutdown.
    }
    resizeObserver = undefined;
    for (const entry of [...entries.values()]) {
      try {
        entry.observer?.disconnect();
      } catch {
        // Best-effort per-entry cleanup.
      }
      entry.observedShadows.clear();
    }
    entries.clear();
    try {
      runtime.destroy();
    } catch {
      // The Runtime contains per-instance failures; never block cleanup.
    }
    stage.remove();
    if (!hadPosition) container.style.position = "";
  }

  return { apply, resize, destroy };
}
