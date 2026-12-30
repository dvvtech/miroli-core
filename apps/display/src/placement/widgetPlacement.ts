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
  DisplayPage,
  DisplayRestartRejectReason,
  DisplayRotation,
  DisplayWidget,
  WidgetManifest,
  WidgetStyle,
} from "@miroli/shared";
import {
  createWidgetRuntime,
  type WidgetDiagnostic,
  type WidgetDiagnosticsChange,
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
  /**
   * The one page to show; already validated by Core. Never mutated here.
   * Only the fields the Display projection carries are required, so a
   * full v1 `PageConfiguration` is also accepted structurally.
   */
  readonly page: DisplayPage;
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
  /**
   * Synchronous H2 diagnostics snapshot of this layer's Runtime
   * (MC-003H3 narrow interface); empty after `destroy()`.
   */
  getDiagnosticsSnapshot(): readonly WidgetDiagnostic[];
  /** Subscribe to further Runtime diagnostics changes; idempotent unsubscribe. */
  subscribeDiagnostics(listener: (change: WidgetDiagnosticsChange) => void): () => void;
  /**
   * Read-only restart eligibility of an instance in the currently placed
   * page (MC-003H4): `null` when a manual restart may be requested, else
   * the safe reason it may not. Never changes any state.
   */
  checkRestartInstance(instanceId: string): DisplayRestartRejectReason | null;
  /**
   * Addressed manual restart of a placed instance via the Runtime
   * (MC-003H4). Returns true only when a new generation actually began
   * loading; neighbours are never touched.
   */
  restartInstance(instanceId: string): boolean;
}

interface DesiredWidget {
  readonly instance: DisplayWidget;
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
}

function px(value: number): string {
  return `${value}px`;
}

/**
 * CSS transform placing the logical canvas: centre it on the available
 * area centre, rotate clockwise once, then scale. Mirrors
 * `canvasPointToScreen` in geometry.ts.
 */
export function canvasTransform(geometry: CanvasGeometry): string {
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
  let appliedPageId: string | undefined;
  let lastInput: WidgetPlacementInput | undefined;
  let lastValidSize: AvailableSize | undefined;
  let applying = false;
  type RenderRequest = { input: WidgetPlacementInput; geometry: CanvasGeometry };
  let pending: RenderRequest | undefined;

  // --- Owned DOM: stage > canvas > per-widget outer rectangles. ---------
  const originalPosition = container.style.getPropertyValue("position");
  const priority = container.style.getPropertyPriority("position");
  const position = doc.defaultView?.getComputedStyle(container).position || originalPosition;
  const needsPosition = !position || position === "static";
  if (needsPosition) container.style.setProperty("position", "relative", priority);

  const stage = doc.createElement("div");
  stage.style.position = "absolute";
  stage.style.left = "0";
  stage.style.top = "0";
  stage.style.right = "0";
  stage.style.bottom = "0";
  stage.style.overflow = "hidden";
  container.append(stage);

  // moveBefore is optional on older Chromium and absent in the current DOM typings.
  const canvas: HTMLDivElement & { moveBefore?(node: Node, before: Node | null): void } =
    doc.createElement("div");
  canvas.style.position = "absolute";
  canvas.style.left = "0";
  canvas.style.top = "0";
  canvas.style.overflow = "hidden";
  canvas.style.transformOrigin = "0 0";
  stage.append(canvas);

  const entries = new Map<string, PlacementEntry>();
  /** Instances the last completed render actually handed to the Runtime. */
  const placedIds = new Set<string>();

  function measure(): AvailableSize {
    return { width: container.clientWidth, height: container.clientHeight };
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

    return { id, outer, runtimeHost, runtimeActive: false };
  }

  function releaseEntry(entry: PlacementEntry): void {
    placedIds.delete(entry.id);
    if (entry.runtimeActive) {
      runtime.remove(entry.id);
      entry.runtimeActive = false;
    }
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
    // Border-box cannot shrink below its border + padding. Limit painted
    // decoration when it would grow the rectangle beyond the saved layout.
    // Content eligibility still uses the original (unclamped) values.
    const limit = Math.min(place.width, place.height) / 2;
    const border = Math.min(style.borderWidth, Math.floor(limit));
    outer.style.borderWidth = px(border);
    outer.style.borderStyle = "solid";
    outer.style.borderColor = style.borderColor;
    outer.style.padding = px(Math.min(style.padding, limit - Math.ceil(border)));
    // Widget rotation is around its own centre, independent of the screen.
    outer.style.transform = `rotate(${style.rotation}deg)`;
    outer.style.transformOrigin = "center center";
    outer.style.zIndex = String(place.zIndex);
  }

  function render(input: WidgetPlacementInput, geometry: CanvasGeometry): void {
    // Page boundary (G5): instances are matched by UUID only within one
    // page. A different page id releases every previous entry first, even
    // when the next page reuses the same widget UUIDs, so no controller,
    // host or timer is carried across pages. The same layer (and its
    // ResizeObserver) is kept; only the entries change.
    if (input.page.id !== appliedPageId) {
      placedIds.clear();
      // An abort handler can queue a newer snapshot of the destination.
      // Finish the old page before its remaining UUIDs can be reconciled.
      for (const entry of [...entries.values()]) {
        entries.delete(entry.id);
        releaseEntry(entry);
        if (destroyed) return;
      }
      appliedPageId = input.page.id;
      if (pending) return;
    }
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
        if (destroyed || pending) return;
      }
    }

    let cursor = canvas.firstElementChild;
    for (const item of desired) {
      if (destroyed || pending) return;
      const instance = item.instance;
      let entry = entries.get(instance.id);
      if (entry === undefined) {
        entry = createEntry(instance.id);
        entries.set(instance.id, entry);
      }
      // Re-appending an unchanged element disconnects its entire subtree.
      // Move only out-of-order nodes and preserve browser state where possible.
      if (entry.outer !== cursor) {
        if (entry.outer.parentNode === canvas && typeof canvas.moveBefore === "function") {
          canvas.moveBefore(entry.outer, cursor);
        } else {
          canvas.insertBefore(entry.outer, cursor);
        }
      }
      cursor = entry.outer.nextElementSibling;
      applyOuterStyle(entry, item);

      const style: WidgetStyle = instance.style;
      const inner = innerSize(item.layout.width, item.layout.height, style);
      if (!(inner.width > 0) || !(inner.height > 0)) {
        // No room for content: free the instance, restore it when a later
        // style/size leaves a positive inner size again.
        placedIds.delete(instance.id);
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
      placedIds.add(instance.id);
    }
  }

  function applyResolved(input: WidgetPlacementInput, size: AvailableSize): void {
    const geometry = computeCanvasGeometry(size, input.rotation);
    if (!geometry) {
      // The next non-zero observation must apply the latest page even if
      // the container returns to exactly its old dimensions.
      lastValidSize = undefined;
      pending = undefined;
      return;
    }
    // A widget's abort/destroy/update can synchronously request another page.
    // Drain only the latest request once the running operation yields.
    pending = { input, geometry };
    if (applying) return;
    applying = true;
    try {
      while (pending && !destroyed) {
        const job: RenderRequest = pending;
        pending = undefined;
        lastValidSize = {
          width: job.geometry.availableWidth,
          height: job.geometry.availableHeight,
        };
        render(job.input, job.geometry);
      }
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
            : measure();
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
    applyResolved(input, size);
  }

  function resize(size?: AvailableSize): void {
    if (destroyed || lastInput === undefined) return;
    applyResolved(lastInput, size ?? measure());
  }

  function getDiagnosticsSnapshot(): readonly WidgetDiagnostic[] {
    if (destroyed) return Object.freeze([]);
    try {
      return runtime.getDiagnosticsSnapshot();
    } catch {
      return Object.freeze([]);
    }
  }

  function subscribeDiagnostics(listener: (change: WidgetDiagnosticsChange) => void): () => void {
    if (destroyed) return () => undefined;
    try {
      return runtime.subscribeDiagnostics(listener);
    } catch {
      return () => undefined;
    }
  }

  function checkRestartInstance(instanceId: string): DisplayRestartRejectReason | null {
    if (destroyed || appliedPageId === undefined) return "instance-not-visible";
    const entry = entries.get(instanceId);
    if (entry === undefined || !entry.runtimeActive || !placedIds.has(instanceId)) {
      return "instance-not-visible";
    }
    let state: string | undefined;
    try {
      state = runtime.getState(instanceId)?.state;
    } catch {
      return "instance-not-found";
    }
    if (state === undefined) return "instance-not-found";
    return state === "active" || state === "error" ? null : "unsupported-state";
  }

  function restartInstance(instanceId: string): boolean {
    // The Runtime re-checks authoritatively; this layer only proves the
    // instance is the one currently placed (never a hidden/removed one).
    if (checkRestartInstance(instanceId) !== null) return false;
    try {
      return runtime.restartInstance(instanceId) === true;
    } catch {
      return false;
    }
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    placedIds.clear();
    try {
      resizeObserver?.disconnect();
    } catch {
      // Best-effort disconnect during shutdown.
    }
    resizeObserver = undefined;
    lastInput = undefined;
    pending = undefined;
    entries.clear();
    try {
      runtime.destroy();
    } catch {
      // The Runtime contains per-instance failures; never block cleanup.
    }
    stage.remove();
    if (needsPosition && container.style.position === "relative") {
      container.style.setProperty("position", originalPosition, priority);
    }
  }

  return {
    apply,
    resize,
    destroy,
    getDiagnosticsSnapshot,
    subscribeDiagnostics,
    checkRestartInstance,
    restartInstance,
  };
}
