/**
 * Internal Display Runtime for built-in widget instances (MC-003D, D4/D8).
 *
 * This is an internal module of the Display application, not a public SDK:
 * built-in widgets are authored in-tree and receive only the contracts in
 * `contracts.ts`. The Runtime owns instance lifecycle:
 *
 * - one independent record per visible instance UUID; two instances of the
 *   same type run side by side with separate DOM, signal, timers and health;
 * - a record exists only while the instance is shown. Removal and Runtime
 *   shutdown release every resource and drop the record, so a later show of
 *   the same UUID creates a fresh instance;
 * - before any asynchronous loader call the input is snapshotted and
 *   validated (`resolveSettings`); only known fields with defaults reach a
 *   widget, as a frozen copy. Unknown stored keys stay with the caller;
 * - each generation is guarded by a counter plus record identity, so a late
 *   loader settlement after removal, type change, UUID reuse or shutdown
 *   can neither mount nor resurrect an instance, and rejections are always
 *   handled;
 * - lifecycle failures are contained per instance: the failing instance is
 *   torn down into `error` (or `unavailable` when it never became runnable)
 *   while neighbours keep working. Diagnostics are safe codes only — never
 *   settings values, exception text or external data.
 *
 * Retries after failures and health delivery over Socket.IO belong to
 * MC-003H; this stage only guarantees that re-upserting an identical input
 * after a failure does not implicitly retry the widget.
 *
 * Example:
 *
 * ```ts
 * const runtime = createWidgetRuntime();
 * runtime.upsert({
 *   instanceId: instance.id,
 *   type: instance.type,
 *   settingsVersion: instance.settingsVersion,
 *   settings: instance.settings,
 *   locale: device.language,
 *   timeZone: device.timeZone,
 *   size: { width: place.width, height: place.height },
 *   host: hostElement,
 * });
 * runtime.getState(instance.id); // loading until the loader settles
 * runtime.remove(instance.id); // hide / leave page / delete
 * runtime.destroy(); // Display shutdown
 * ```
 */
import { builtinWidgetRegistry, resolveSettings, type BuiltinWidgetRegistry } from "@miroli/shared";
import { getBuiltinWidgetLoader, type BuiltinWidgetLoader } from "../generated/widgetLoaders";
import type {
  DeepReadonly,
  WidgetContext,
  WidgetController,
  WidgetDefinition,
  WidgetHealth,
  WidgetLogger,
  WidgetSize,
  WidgetTimers,
} from "./contracts";

type SettingsSnapshot = { readonly [key: string]: boolean | number | string };

export type WidgetLifecycleState =
  "idle" | "loading" | "mounting" | "active" | "destroying" | "error" | "unavailable";

export type WidgetHealthState = "ok" | "warning" | "error";

/** Snapshot of one instance as reported by {@link WidgetRuntime.getState}. */
export interface WidgetRuntimeInstanceState {
  readonly instanceId: string;
  readonly state: WidgetLifecycleState;
  readonly health: WidgetHealthState;
  /** Safe diagnostic code for `unavailable`/`error` states; no details. */
  readonly code?: string;
}

/** One visible widget instance, fully selected by the caller. */
export interface WidgetRuntimeInstanceInput {
  readonly instanceId: string;
  readonly type: string;
  readonly settingsVersion: number;
  /** Stored settings object; read once synchronously, never written back. */
  readonly settings: unknown;
  readonly locale: string;
  readonly timeZone: string;
  /** Available logical size of the host; ignored in `scale` mode. */
  readonly size: WidgetSize;
  /** Caller-owned element the Runtime mounts its own node into. */
  readonly host: HTMLElement;
}

export interface WidgetRuntimeDependencies {
  /** Type registry; defaults to the generated built-in registry. */
  readonly registry?: Pick<BuiltinWidgetRegistry, "get">;
  /** Lazy code loader lookup; defaults to the generated loaders. */
  readonly getLoader?: (type: string) => BuiltinWidgetLoader | undefined;
  /** Root logger receiving safe diagnostic codes only. Defaults to no-op. */
  readonly logger?: WidgetLogger;
}

export interface WidgetRuntime {
  /** Create the instance or apply the latest input to it. */
  upsert(input: WidgetRuntimeInstanceInput): void;
  /** Remove the instance by UUID; safe to call repeatedly. */
  remove(instanceId: string): void;
  /** Current in-memory state, or `undefined` when not shown. */
  getState(instanceId: string): WidgetRuntimeInstanceState | undefined;
  /** Tear down every instance; the Runtime cannot be reused afterwards. */
  destroy(): void;
}

const CODE_TYPE_UNAVAILABLE = "widget-type-unavailable";
const CODE_LOADER_UNAVAILABLE = "widget-loader-unavailable";
const CODE_VERSION_MISMATCH = "widget-settings-version-mismatch";
const CODE_SETTINGS_INVALID = "widget-settings-invalid";
const CODE_LOAD_FAILED = "widget-load-failed";
const CODE_MOUNT_FAILED = "widget-mount-failed";
const CODE_UPDATE_FAILED = "widget-update-failed";
const CODE_RESIZE_FAILED = "widget-resize-failed";
const CODE_HANDLER_FAILED = "widget-handler-failed";
const CODE_DESTROY_FAILED = "widget-destroy-failed";

const NOOP_LOGGER: WidgetLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** Validated input that still needs a (possibly pending) load to run. */
interface EffectiveInput {
  readonly type: string;
  readonly settingsVersion: number;
  readonly settings: SettingsSnapshot;
  readonly locale: string;
  readonly timeZone: string;
  readonly size: WidgetSize;
  readonly host: HTMLElement;
}

type TimeoutId = ReturnType<typeof setTimeout>;
type IntervalId = ReturnType<typeof setInterval>;
type FrameId = ReturnType<typeof requestAnimationFrame>;

/** Resources owned by one mounted generation; stale references stay inert. */
interface GenerationScope {
  active: boolean;
  readonly abortController: AbortController;
  readonly timeouts: Set<TimeoutId>;
  readonly intervals: Set<IntervalId>;
  timers: WidgetTimers;
  logger: WidgetLogger;
  health: WidgetHealth;
}

interface InstanceRecord {
  readonly id: string;
  state: WidgetLifecycleState;
  health: WidgetHealthState;
  code: string | undefined;
  /** Bumped on every teardown/recreate so late async work is discarded. */
  generation: number;
  /** Latest validated input (pending while loading, applied while active). */
  effective: EffectiveInput | undefined;
  /** Input whose run failed; an identical re-upsert must not retry. */
  failedEffective: EffectiveInput | undefined;
  scope: GenerationScope | undefined;
  controller: WidgetController<never> | undefined;
  definition: WidgetDefinition<never> | undefined;
  wrapper: HTMLElement | undefined;
  container: HTMLElement | undefined;
  lastNotifiedSize: WidgetSize | undefined;
  frameId: FrameId | undefined;
  pendingResizeSize: WidgetSize | undefined;
}

function cloneSize(size: WidgetSize): WidgetSize {
  return Object.freeze({ width: size.width, height: size.height });
}

function sameSize(a: WidgetSize, b: WidgetSize): boolean {
  return Object.is(a.width, b.width) && Object.is(a.height, b.height);
}

function sameSettings(a: SettingsSnapshot, b: SettingsSnapshot): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

/** Effective equality; unknown stored keys never reach this comparison. */
function sameEffective(a: EffectiveInput, b: EffectiveInput, ignoreSize = false): boolean {
  return (
    a.type === b.type &&
    a.settingsVersion === b.settingsVersion &&
    a.locale === b.locale &&
    a.timeZone === b.timeZone &&
    a.host === b.host &&
    sameSettings(a.settings, b.settings) &&
    (ignoreSize || sameSize(a.size, b.size))
  );
}

/** Settings/locale/timeZone changed (size alone is a resize, not an update). */
function sameContent(a: EffectiveInput, b: EffectiveInput): boolean {
  return sameEffective(a, b, true);
}

function isUsableSize(size: WidgetSize): boolean {
  return (
    typeof size?.width === "number" &&
    typeof size?.height === "number" &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  );
}

export function createWidgetRuntime(dependencies: WidgetRuntimeDependencies = {}): WidgetRuntime {
  const registry = dependencies.registry ?? builtinWidgetRegistry;
  const getLoader = dependencies.getLoader ?? getBuiltinWidgetLoader;
  const rootLogger = dependencies.logger ?? NOOP_LOGGER;

  const records = new Map<string, InstanceRecord>();
  let destroyed = false;

  function logError(code: string): void {
    invoke(
      () => rootLogger.error(code),
      () => {},
    );
  }

  function isCurrentGeneration(record: InstanceRecord, generation: number): boolean {
    return !destroyed && records.get(record.id) === record && record.generation === generation;
  }

  // A void callback can still be an async function in TypeScript. Observe its
  // rejection without awaiting it or delaying synchronous lifecycle work.
  function invoke(callback: () => void, onFailure: () => void): void {
    try {
      const result: unknown = callback();
      if (result !== undefined) void Promise.resolve(result).catch(onFailure);
    } catch {
      onFailure();
    }
  }

  function releaseController(controller: WidgetController<never> | undefined): void {
    invoke(
      () => controller?.destroy?.(),
      () => logError(CODE_DESTROY_FAILED),
    );
  }

  function createScope(record: InstanceRecord, generation: number): GenerationScope {
    const scope: GenerationScope = {
      active: true,
      abortController: new AbortController(),
      timeouts: new Set(),
      intervals: new Set(),
      timers: undefined as unknown as WidgetTimers,
      logger: undefined as unknown as WidgetLogger,
      health: undefined as unknown as WidgetHealth,
    };
    const isCurrent = (): boolean => scope.active && isCurrentGeneration(record, generation);
    const handlerFailed = () => failInstance(record, generation, CODE_HANDLER_FAILED);

    scope.timers = {
      setTimeout(handler, delay) {
        if (!isCurrent()) return 0 as unknown as TimeoutId;
        const id = globalThis.setTimeout(() => {
          scope.timeouts.delete(id);
          if (!isCurrent()) return;
          invoke(handler, handlerFailed);
        }, delay);
        scope.timeouts.add(id);
        return id;
      },
      clearTimeout(id) {
        // Only a timeout registered by this still-current generation may be
        // cancelled; foreign/repeated/stale identifiers are safe no-ops and
        // never touch another instance's accounting.
        if (!isCurrent() || !scope.timeouts.has(id)) return;
        scope.timeouts.delete(id);
        try {
          globalThis.clearTimeout(id);
        } catch {
          // Best-effort cancellation; the handler re-checks the generation.
        }
      },
      setInterval(handler, delay) {
        if (!isCurrent()) return 0 as unknown as IntervalId;
        const id = globalThis.setInterval(() => {
          if (!isCurrent()) return;
          invoke(handler, handlerFailed);
        }, delay);
        scope.intervals.add(id);
        return id;
      },
    };

    const forward = (level: "debug" | "info" | "warn" | "error") => (): void => {
      if (!isCurrent()) return;
      try {
        // Never forward free-form widget text, even if it looks like a code.
        rootLogger[level](`widget-${level}`);
      } catch {
        // Logger failures are contained like widget failures would be hidden.
      }
    };
    scope.logger = {
      debug: forward("debug"),
      info: forward("info"),
      warn: forward("warn"),
      error: forward("error"),
    };

    scope.health = {
      setOk() {
        if (!isCurrent()) return;
        record.health = "ok";
      },
      setWarning() {
        if (!isCurrent()) return;
        record.health = "warning";
      },
      setError() {
        if (!isCurrent()) return;
        // Health alone never restarts or tears down the instance.
        record.health = "error";
      },
    };
    return scope;
  }

  function buildContext(
    record: InstanceRecord,
    effective: EffectiveInput,
    scope: GenerationScope,
  ): WidgetContext<never> {
    return Object.freeze({
      instanceId: record.id,
      type: effective.type,
      container: record.container as HTMLElement,
      settings: Object.freeze({ ...effective.settings }) as DeepReadonly<never>,
      locale: effective.locale,
      timeZone: effective.timeZone,
      size: cloneSize(effective.size),
      signal: scope.abortController.signal,
      logger: scope.logger,
      timers: scope.timers,
      health: scope.health,
    });
  }

  function cancelFrame(record: InstanceRecord): void {
    if (record.frameId !== undefined) {
      try {
        globalThis.cancelAnimationFrame(record.frameId);
      } catch {
        // Cancellation is best-effort; the generation guard is authoritative.
      }
      record.frameId = undefined;
    }
    record.pendingResizeSize = undefined;
  }

  /**
   * Invalidate the current generation, then release its resources in the
   * D8 order: mark inactive, abort, cancel timers/frames, destroy once,
   * and always drop the owned DOM node and references.
   */
  function teardownGeneration(record: InstanceRecord): boolean {
    const generation = ++record.generation;
    record.state = "destroying";
    const scope = record.scope;
    const controller = record.controller;
    const wrapper = record.wrapper;
    record.scope = undefined;
    record.controller = undefined;
    record.definition = undefined;
    record.effective = undefined;
    record.failedEffective = undefined;
    record.wrapper = undefined;
    record.container = undefined;
    record.lastNotifiedSize = undefined;
    cancelFrame(record);

    if (scope !== undefined) {
      scope.active = false;
      try {
        scope.abortController.abort();
      } catch {
        // Abort signalling must not block guaranteed cleanup.
      }
      for (const id of scope.timeouts) {
        try {
          globalThis.clearTimeout(id);
        } catch {
          // Best-effort cancellation; handlers re-check the generation.
        }
      }
      scope.timeouts.clear();
      for (const id of scope.intervals) {
        try {
          globalThis.clearInterval(id);
        } catch {
          // Best-effort cancellation; handlers re-check the generation.
        }
      }
      scope.intervals.clear();
    }

    releaseController(controller);

    try {
      wrapper?.remove();
    } catch {
      // DOM release is guaranteed on our side regardless of host behaviour.
    }
    // abort, destroy and DOM callbacks can synchronously replace this record.
    // Only the operation that still owns it may publish the next state.
    return isCurrentGeneration(record, generation);
  }

  /** Transition a record to `error`: teardown plus a safe code, no details. */
  function failInstance(record: InstanceRecord, generation: number, code: string): void {
    if (!isCurrentGeneration(record, generation)) return;
    if (record.state === "error" || record.state === "unavailable") return;
    const failed = record.effective;
    if (!teardownGeneration(record)) return;
    record.failedEffective = failed;
    record.state = "error";
    record.code = code;
    record.health = "error";
    logError(code);
  }

  function markUnavailable(
    record: InstanceRecord,
    code: string,
    attempted: EffectiveInput | undefined,
  ): void {
    if (!teardownGeneration(record)) return;
    record.effective = attempted;
    record.failedEffective = attempted;
    record.state = "unavailable";
    record.code = code;
    record.health = "ok";
    logError(code);
  }

  function scheduleResize(record: InstanceRecord): void {
    const effective = record.effective;
    const scope = record.scope;
    if (effective === undefined || scope === undefined) return;
    record.pendingResizeSize = cloneSize(effective.size);
    if (record.frameId !== undefined) return; // coalesce to the latest size
    const generation = record.generation;
    const requestFrame =
      typeof globalThis.requestAnimationFrame === "function"
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : undefined;
    if (requestFrame === undefined) return;
    record.frameId = requestFrame(() => {
      if (!isCurrentGeneration(record, generation) || record.state !== "active") return;
      record.frameId = undefined;
      const pending = record.pendingResizeSize;
      record.pendingResizeSize = undefined;
      if (pending === undefined) return;
      // Returning to the already-notified size before the frame: no call.
      if (record.lastNotifiedSize !== undefined && sameSize(pending, record.lastNotifiedSize)) {
        return;
      }
      const controller = record.controller;
      record.lastNotifiedSize = pending;
      invoke(
        () => controller?.resize?.(cloneSize(pending)),
        () => failInstance(record, generation, CODE_RESIZE_FAILED),
      );
    });
  }

  function mountLoaded(
    record: InstanceRecord,
    generation: number,
    definition: WidgetDefinition<never>,
    css: string | undefined,
  ): void {
    const effective = record.effective;
    if (effective === undefined) return;
    const doc = effective.host.ownerDocument;
    const wrapper = doc.createElement("div");
    const shadow = wrapper.attachShadow({ mode: "open" });
    if (css !== undefined && css !== "") {
      const style = doc.createElement("style");
      style.textContent = css;
      shadow.append(style);
    }
    const container = doc.createElement("div");
    // Establish the size before mount and initial resize. No external
    // observer needs to retain old shadow roots or rewrite widget styles.
    wrapper.style.width = wrapper.style.height = "100%";
    container.style.width = container.style.height = "100%";
    shadow.append(container);
    effective.host.append(wrapper);

    const scope = createScope(record, generation);
    record.scope = scope;
    record.wrapper = wrapper;
    record.container = container;
    record.definition = definition;
    record.lastNotifiedSize = cloneSize(effective.size);

    record.state = "mounting";
    let mounted: WidgetController<never> | void;
    try {
      mounted = definition.mount(buildContext(record, effective, scope));
    } catch {
      failInstance(record, generation, CODE_MOUNT_FAILED);
      return;
    }
    // A synchronous event during mount may already have removed this instance.
    // Its controller was not yet visible to teardown in that case.
    const controller = mounted !== null && typeof mounted === "object" ? mounted : undefined;
    if (!isCurrentGeneration(record, generation)) {
      releaseController(controller);
      return;
    }
    record.controller = controller;
    record.state = "active";
    record.code = undefined;
    record.failedEffective = undefined;

    // Initial size notification happens in responsive mode only; in scale
    // mode the widget works at the manifest size from the context.
    const manifest = registry.get(effective.type)?.manifest;
    if (manifest?.layout.resizeMode === "responsive") {
      invoke(
        () => controller?.resize?.(cloneSize(effective.size)),
        () => failInstance(record, generation, CODE_RESIZE_FAILED),
      );
    }
  }

  function startLoad(record: InstanceRecord): void {
    const effective = record.effective;
    if (effective === undefined) return;
    const loader = getLoader(effective.type);
    if (loader === undefined) {
      markUnavailable(record, CODE_LOADER_UNAVAILABLE, effective);
      return;
    }
    const generation = record.generation;
    record.state = "loading";
    record.code = undefined;
    record.health = "ok";

    let pending: Promise<{ definition: WidgetDefinition<never>; css: string | undefined }>;
    try {
      pending = loader();
    } catch {
      pending = Promise.reject(new Error("loader-threw"));
    }
    const isStale = (): boolean =>
      destroyed || records.get(record.id) !== record || record.generation !== generation;

    // Handlers are attached immediately: a late rejection after removal or
    // shutdown is always handled and simply discarded.
    pending.then(
      (loaded) => {
        if (isStale() || record.state !== "loading") return;
        try {
          const definition = loaded?.definition;
          if (!definition || typeof definition.mount !== "function") {
            failInstance(record, generation, CODE_LOAD_FAILED);
            return;
          }
          const css = typeof loaded.css === "string" ? loaded.css : undefined;
          if (!isStale()) mountLoaded(record, generation, definition, css);
        } catch {
          failInstance(record, generation, CODE_MOUNT_FAILED);
        }
      },
      () => {
        if (isStale() || record.state !== "loading") return;
        failInstance(record, generation, CODE_LOAD_FAILED);
      },
    );
  }

  function startFresh(record: InstanceRecord, effective: EffectiveInput): void {
    if (!teardownGeneration(record)) return;
    record.effective = effective;
    record.failedEffective = undefined;
    record.code = undefined;
    record.health = "ok";
    startLoad(record);
  }

  function upsert(input: WidgetRuntimeInstanceInput): void {
    if (destroyed) return;

    let record = records.get(input.instanceId);
    if (record === undefined) {
      record = {
        id: input.instanceId,
        state: "idle",
        health: "ok",
        code: undefined,
        generation: 0,
        effective: undefined,
        failedEffective: undefined,
        scope: undefined,
        controller: undefined,
        definition: undefined,
        wrapper: undefined,
        container: undefined,
        lastNotifiedSize: undefined,
        frameId: undefined,
        pendingResizeSize: undefined,
      };
      records.set(record.id, record);
    }

    // --- Synchronous snapshot before any asynchronous pause. -------------
    let type: string;
    let effective: EffectiveInput;
    try {
      type = input.type;
      const entry = registry.get(type);
      if (entry === undefined) {
        markUnavailable(record, CODE_TYPE_UNAVAILABLE, undefined);
        return;
      }
      if (input.settingsVersion !== entry.manifest.settingsVersion) {
        markUnavailable(record, CODE_VERSION_MISMATCH, undefined);
        return;
      }
      if (getLoader(type) === undefined) {
        markUnavailable(record, CODE_LOADER_UNAVAILABLE, undefined);
        return;
      }
      const resolved = resolveSettings(entry.settings, input.settings);
      if (!resolved.success) {
        markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
        return;
      }
      const mode = entry.manifest.layout.resizeMode;
      const size =
        mode === "scale"
          ? {
              width: entry.manifest.layout.defaultWidth,
              height: entry.manifest.layout.defaultHeight,
            }
          : input.size;
      if (mode === "responsive" && !isUsableSize(size)) {
        markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
        return;
      }
      effective = {
        type,
        settingsVersion: entry.manifest.settingsVersion,
        settings: Object.freeze({ ...(resolved.value as SettingsSnapshot) }),
        locale: input.locale,
        timeZone: input.timeZone,
        size: cloneSize(size),
        host: input.host,
      };
    } catch {
      markUnavailable(record, CODE_SETTINGS_INVALID, undefined);
      return;
    }

    const previous = record.effective;

    // --- Identical input after a failure: never implicitly retry. -------
    if (
      (record.state === "error" || record.state === "unavailable") &&
      record.failedEffective !== undefined &&
      sameEffective(record.failedEffective, effective)
    ) {
      return;
    }

    // --- Loading: keep only the latest input, mount with it once. -------
    if (record.state === "mounting" && previous && sameEffective(previous, effective)) return;
    if (record.state === "loading") {
      if (previous !== undefined && sameEffective(previous, effective)) return;
      if (previous !== undefined && previous.type !== effective.type) {
        // The pending load belongs to the old type; discard it.
        startFresh(record, effective);
        return;
      }
      if (previous !== undefined && previous.host !== effective.host) {
        startFresh(record, effective);
        return;
      }
      record.effective = effective;
      return;
    }

    // --- Active instance. -------------------------------------------------
    if (record.state === "active" && previous !== undefined) {
      if (previous.type !== effective.type || previous.host !== effective.host) {
        startFresh(record, effective);
        return;
      }
      if (record.scope === undefined || record.container === undefined) {
        startFresh(record, effective);
        return;
      }
      const sizeChanged = !sameSize(previous.size, effective.size);
      const contentChanged = !sameContent(previous, effective);
      record.effective = effective;
      if (!contentChanged) {
        // Equivalent repeat, or a pure size change handled via resize.
        if (sizeChanged) scheduleResize(record);
        return;
      }
      const controller = record.controller;
      const generation = record.generation;
      const scope = record.scope;
      let update: WidgetController<never>["update"];
      try {
        update = controller?.update;
      } catch {
        failInstance(record, generation, CODE_UPDATE_FAILED);
        return;
      }
      if (!isCurrentGeneration(record, generation)) return;
      if (update !== undefined) {
        invoke(
          () => update.call(controller, buildContext(record, effective, scope)),
          () => failInstance(record, generation, CODE_UPDATE_FAILED),
        );
        if (isCurrentGeneration(record, generation) && sizeChanged) scheduleResize(record);
        return;
      }
      // No update method: recreate only this instance.
      startFresh(record, effective);
      return;
    }

    // Changed input during mount or teardown supersedes the older request.
    startFresh(record, effective);
  }

  function remove(instanceId: string): void {
    const record = records.get(instanceId);
    if (record === undefined) return;
    records.delete(instanceId);
    record.state = "destroying";
    teardownGeneration(record);
    record.state = "idle";
  }

  function getState(instanceId: string): WidgetRuntimeInstanceState | undefined {
    const record = records.get(instanceId);
    if (record === undefined) return undefined;
    return Object.freeze({
      instanceId: record.id,
      state: record.state,
      health: record.health,
      ...(record.code !== undefined ? { code: record.code } : {}),
    });
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    for (const record of [...records.values()]) {
      record.state = "destroying";
      teardownGeneration(record);
    }
    records.clear();
  }

  return { upsert, remove, getState, destroy };
}
