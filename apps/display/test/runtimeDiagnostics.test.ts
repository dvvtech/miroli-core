import {
  WIDGET_HEALTH_DIAGNOSTIC_CODES,
  createBuiltinWidgetRegistry,
  parseWidgetManifest,
  type PageConfiguration,
  type WidgetInstance,
  type WidgetLayout,
  type WidgetStyle,
} from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WidgetContext, WidgetDefinition } from "../src/runtime/contracts";
import { createWidgetPlacementLayer } from "../src/placement/widgetPlacement";
import {
  createWidgetRuntime,
  type WidgetDiagnostic,
  type WidgetDiagnosticsChange,
  type WidgetRuntime,
  type WidgetRuntimeInstanceInput,
} from "../src/runtime/runtime";

type Settings = { label: string };
type Ctx = WidgetContext<Settings>;

const SCHEMA = { label: { type: "string", label: "Label", default: "Widget" } } as const;
const T0 = new Date("2026-01-15T10:00:00.000Z");

function manifest(id: string) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1 });
  if (!parsed.success) throw new Error("bad test manifest");
  return parsed.value;
}

function makeRegistry() {
  return createBuiltinWidgetRegistry([{ manifest: manifest("miroli.clock"), settings: SCHEMA }]);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function input(overrides: Partial<WidgetRuntimeInstanceInput> = {}): WidgetRuntimeInstanceInput {
  return {
    instanceId: "instance-1",
    type: "miroli.clock",
    settingsVersion: 1,
    settings: { label: "One" },
    locale: "ru-RU",
    timeZone: "Europe/Moscow",
    size: { width: 300, height: 200 },
    host: document.createElement("div"),
    ...overrides,
  };
}

interface Recorded {
  contexts: Ctx[];
  destroys: number;
}

function plainDefinition(rec: Recorded, onMount?: (ctx: Ctx) => void): WidgetDefinition<Settings> {
  return {
    mount(ctx) {
      rec.contexts.push(ctx);
      ctx.container.textContent = ctx.settings.label;
      onMount?.(ctx);
      return {
        destroy() {
          rec.destroys += 1;
        },
      };
    },
  };
}

function okRuntime(rec: Recorded, onMount?: (ctx: Ctx) => void) {
  const definition = plainDefinition(rec, onMount);
  return createWidgetRuntime({
    registry: makeRegistry(),
    getLoader: () => async () => ({ definition, css: undefined }),
  });
}

function byId(diagnostics: Iterable<WidgetDiagnostic>): WidgetDiagnostic[] {
  return [...diagnostics].sort((a, b) => a.instanceId.localeCompare(b.instanceId));
}

function diagOf(runtime: WidgetRuntime, id: string): WidgetDiagnostic {
  const found = runtime.getDiagnosticsSnapshot().find((d) => d.instanceId === id);
  if (!found) throw new Error(`no diagnostic for ${id}`);
  return found;
}

/** Test consumer: snapshot first, then apply every delivered package. */
function consumer(runtime: WidgetRuntime) {
  const map = new Map<string, WidgetDiagnostic>();
  for (const diagnostic of runtime.getDiagnosticsSnapshot()) {
    map.set(diagnostic.instanceId, diagnostic);
  }
  const packages: WidgetDiagnosticsChange[] = [];
  const unsubscribe = runtime.subscribeDiagnostics((change) => {
    packages.push(change);
    for (const diagnostic of change.upserted) map.set(diagnostic.instanceId, diagnostic);
    for (const id of change.removed) map.delete(id);
  });
  return {
    map,
    packages,
    unsubscribe,
    expectInSync() {
      expect(byId(map.values())).toEqual(byId(runtime.getDiagnosticsSnapshot()));
    },
  };
}

const EIGHT_FIELDS = [
  "code",
  "health",
  "instanceId",
  "retryAt",
  "retryAttempt",
  "state",
  "stateChangedAt",
  "type",
];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("diagnostics snapshot (MC-003H2, D1/D2)", () => {
  it("starts empty and publishes exactly eight fields per record", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const rec: Recorded = { contexts: [], destroys: 0 };
    const gate = deferred<{ definition: WidgetDefinition<Settings>; css: string | undefined }>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    expect(runtime.getDiagnosticsSnapshot()).toEqual([]);

    runtime.upsert(input({ instanceId: "unknown-type", type: "miroli.nope" }));
    runtime.upsert(input());
    // Synchronous snapshot, before any delivery or loader settlement.
    expect(runtime.getDiagnosticsSnapshot()).toHaveLength(2);
    const loading = diagOf(runtime, "instance-1");
    expect(Object.keys(loading).sort()).toEqual(EIGHT_FIELDS);
    expect(loading).toEqual({
      instanceId: "instance-1",
      type: "miroli.clock",
      state: "loading",
      health: null,
      code: null,
      retryAttempt: null,
      retryAt: null,
      stateChangedAt: T0.toISOString(),
    });
    // Unknown type keeps the factual input type even without `effective`.
    expect(diagOf(runtime, "unknown-type")).toEqual({
      instanceId: "unknown-type",
      type: "miroli.nope",
      state: "unavailable",
      health: null,
      code: "widget-type-unavailable",
      retryAttempt: null,
      retryAt: null,
      stateChangedAt: T0.toISOString(),
    });
    for (const diagnostic of runtime.getDiagnosticsSnapshot()) {
      expect(Object.values(diagnostic)).not.toContain(undefined);
    }
    // getState keeps its previous shape beside the new projection.
    expect(runtime.getState("instance-1")).toEqual({
      instanceId: "instance-1",
      state: "loading",
      health: "ok",
    });
    expect(runtime.getState("unknown-type")).toEqual({
      instanceId: "unknown-type",
      state: "unavailable",
      health: "ok",
      code: "widget-type-unavailable",
    });

    gate.resolve({ definition: plainDefinition(rec), css: undefined });
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "ok",
      code: null,
      retryAttempt: null,
      retryAt: null,
    });
    runtime.destroy();
    expect(runtime.getDiagnosticsSnapshot()).toEqual([]);
  });

  it("covers every row of the state/health/code/retry table", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const rec: Recorded = { contexts: [], destroys: 0 };
    let mode: "ok" | "reject" = "reject";
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () =>
        mode === "reject"
          ? Promise.reject(new Error("load boom"))
          : Promise.resolve({ definition: plainDefinition(rec), css: undefined }),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    // error + pending retry
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      health: null,
      code: "widget-load-failed",
      retryAttempt: 1,
      retryAt: "2026-01-15T10:00:05.000Z",
    });
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "error",
      code: "widget-load-failed",
    });

    // Exhaust the budget: error with both retry fields null.
    for (const wait of [5_000, 30_000, 120_000]) {
      vi.advanceTimersByTime(wait);
      await flush();
    }
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      health: null,
      code: "widget-load-failed",
      retryAttempt: null,
      retryAt: null,
    });
    expect(vi.getTimerCount()).toBe(0);

    // A changed input starts over; success is active/ok with nulls.
    mode = "ok";
    runtime.upsert(input({ host, settings: { label: "Back" } }));
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "ok",
      code: null,
      retryAttempt: null,
      retryAt: null,
    });
    const ctx = rec.contexts[0] as unknown as Ctx;
    ctx.health.setWarning("data-stale");
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "warning",
      code: "data-stale",
    });
    expect(runtime.getState("instance-1")).toEqual({
      instanceId: "instance-1",
      state: "active",
      health: "warning",
    });
    ctx.health.setError("service-unavailable");
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "error",
      code: "service-unavailable",
    });
    ctx.health.setOk();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "ok",
      code: null,
    });
    runtime.destroy();
  });

  it("keeps instances of one type and separate Runtimes independent", async () => {
    vi.useFakeTimers();
    const recA: Recorded = { contexts: [], destroys: 0 };
    const recB: Recorded = { contexts: [], destroys: 0 };
    const defA = plainDefinition(recA);
    const defB = plainDefinition(recB);
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({ definition: defA, css: undefined }),
    });
    const other = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({ definition: defB, css: undefined }),
    });
    runtime.upsert(input({ instanceId: "a" }));
    runtime.upsert(input({ instanceId: "b", settings: { label: "B" } }));
    other.upsert(input({ instanceId: "a" }));
    await flush();
    (recA.contexts[0] as unknown as Ctx).health.setWarning("data-stale");
    expect(diagOf(runtime, "a")).toMatchObject({
      state: "active",
      health: "warning",
      code: "data-stale",
    });
    expect(diagOf(runtime, "b")).toMatchObject({ state: "active", health: "ok", code: null });
    expect(diagOf(other, "a")).toMatchObject({ state: "active", health: "ok", code: null });

    runtime.remove("a");
    expect(runtime.getDiagnosticsSnapshot().map((d) => d.instanceId)).toEqual(["b"]);
    expect(diagOf(other, "a")).toMatchObject({ state: "active" });
    runtime.destroy();
    expect(other.getDiagnosticsSnapshot()).toHaveLength(1);
    other.destroy();
  });
});

describe("health code safety (MC-003H2, D3/D5)", () => {
  it("accepts every dictionary health code at both levels without restarting", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const ctx = rec.contexts[0] as unknown as Ctx;
    for (const code of WIDGET_HEALTH_DIAGNOSTIC_CODES) {
      ctx.health.setWarning(code);
      expect(diagOf(runtime, "instance-1")).toMatchObject({ health: "warning", code });
      ctx.health.setError(code);
      expect(diagOf(runtime, "instance-1")).toMatchObject({ health: "error", code });
    }
    // Health problems never restart or tear down the widget.
    expect(rec.contexts).toHaveLength(1);
    expect(rec.destroys).toBe(0);
    expect(host.childNodes).toHaveLength(1);
    expect(ctx.signal.aborted).toBe(false);
    runtime.destroy();
  });

  it("maps forbidden widget codes to level defaults and never leaks raw values", async () => {
    vi.useFakeTimers();
    const SECRET = "SECRET-TOKEN-XYZ-987";
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({ definition: plainDefinition(rec), css: undefined }),
      logger,
    });
    runtime.upsert(input({}));
    await flush();
    const seen = consumer(runtime);
    const ctx = rec.contexts[0] as unknown as Ctx;

    const forbidden: unknown[] = [
      SECRET,
      "widget-load-failed", // a runtime code offered by a widget
      "widget-type-unavailable",
      "",
      "__proto__",
      "constructor",
      " data-stale",
      "data-stale ",
      42,
      null,
      undefined,
      { toString: () => SECRET },
      [SECRET],
    ];
    for (const value of forbidden) {
      ctx.health.setWarning(value as string);
      expect(diagOf(runtime, "instance-1")).toMatchObject({
        health: "warning",
        code: "widget-warning",
      });
      ctx.health.setError(value as string);
      expect(diagOf(runtime, "instance-1")).toMatchObject({
        health: "error",
        code: "widget-error",
      });
      ctx.health.setOk();
      expect(diagOf(runtime, "instance-1")).toMatchObject({ health: "ok", code: null });
    }
    await flush();
    const exposed = JSON.stringify({
      snapshot: runtime.getDiagnosticsSnapshot(),
      packages: seen.packages,
      logs: logger.error.mock.calls.concat(logger.warn.mock.calls),
      state: runtime.getState("instance-1"),
    });
    expect(exposed).not.toContain(SECRET);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    // The health code never enters the legacy getState `code` field.
    ctx.health.setWarning("data-stale");
    expect(runtime.getState("instance-1")).toEqual({
      instanceId: "instance-1",
      state: "active",
      health: "warning",
    });
    expect(diagOf(runtime, "instance-1").code).toBe("data-stale");
    runtime.destroy();
  });

  it("captures health set during mount, but a mount failure publishes the runtime cause", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec, (ctx) => ctx.health.setWarning("rate-limited"));
    runtime.upsert(input({}));
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "warning",
      code: "rate-limited",
    });
    runtime.destroy();

    const bad: Recorded = { contexts: [], destroys: 0 };
    const failing = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({
        definition: {
          mount(ctx: Ctx) {
            bad.contexts.push(ctx);
            ctx.health.setWarning("data-stale");
            throw new Error("mount boom");
          },
        } as WidgetDefinition<Settings>,
        css: undefined,
      }),
    });
    failing.upsert(input({}));
    await flush();
    expect(diagOf(failing, "instance-1")).toMatchObject({
      state: "error",
      health: null,
      code: "widget-mount-failed",
      retryAttempt: 1,
    });
    failing.destroy();
  });

  it("ignores health calls from a stale generation context", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const stale = rec.contexts[0] as unknown as Ctx;
    runtime.remove("instance-1");
    runtime.upsert(input({ host }));
    await flush();
    stale.health.setError("data-invalid");
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "ok",
      code: null,
    });
    runtime.destroy();
  });

  it("keeps the original failure code when destroy also fails, logging the destroy code", async () => {
    vi.useFakeTimers();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({
        definition: {
          mount() {
            return {
              update() {
                throw new Error("update boom");
              },
              destroy() {
                throw new Error("destroy boom");
              },
            };
          },
        } as unknown as WidgetDefinition<Settings>,
        css: undefined,
      }),
      logger,
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    runtime.upsert(input({ host, settings: { label: "Next" } }));
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      code: "widget-update-failed",
    });
    const logged = logger.error.mock.calls.map((call) => call[0]);
    expect(logged).toContain("widget-update-failed");
    expect(logged).toContain("widget-destroy-failed");
    expect(JSON.stringify(logged)).not.toContain("boom");
    runtime.destroy();
  });
});

describe("runtime failure codes in the projection (MC-003H2, D3)", () => {
  it("maps unavailable branches and lifecycle failures to their dictionary codes", async () => {
    vi.useFakeTimers();
    const registry = makeRegistry();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const definition = plainDefinition(rec);

    const noLoader = createWidgetRuntime({ registry, getLoader: () => undefined });
    noLoader.upsert(input({}));
    expect(diagOf(noLoader, "instance-1")).toMatchObject({
      state: "unavailable",
      health: null,
      code: "widget-loader-unavailable",
      retryAttempt: null,
    });
    noLoader.destroy();

    const withLoader = createWidgetRuntime({
      registry,
      getLoader: () => async () => ({ definition, css: undefined }),
    });
    withLoader.upsert(input({ instanceId: "version", settingsVersion: 99 }));
    expect(diagOf(withLoader, "version")).toMatchObject({
      state: "unavailable",
      code: "widget-settings-version-mismatch",
      type: "miroli.clock",
    });
    withLoader.upsert(input({ instanceId: "invalid", settings: { label: 42 } }));
    expect(diagOf(withLoader, "invalid")).toMatchObject({
      state: "unavailable",
      code: "widget-settings-invalid",
    });
    withLoader.destroy();

    // Initial responsive resize throwing fails the mount generation.
    const resizeRuntime = createWidgetRuntime({
      registry,
      getLoader: () => async () => ({
        definition: {
          mount() {
            return {
              resize() {
                throw new Error("resize boom");
              },
            };
          },
        } as unknown as WidgetDefinition<Settings>,
        css: undefined,
      }),
    });
    resizeRuntime.upsert(input({}));
    await flush();
    expect(diagOf(resizeRuntime, "instance-1")).toMatchObject({
      state: "error",
      code: "widget-resize-failed",
      retryAttempt: 1,
    });
    resizeRuntime.destroy();

    // A throwing managed-timer handler fails its generation the same way.
    const handlerRuntime = createWidgetRuntime({
      registry,
      getLoader: () => async () => ({
        definition: {
          mount(ctx: Ctx) {
            ctx.timers.setTimeout(() => {
              throw new Error("handler boom");
            }, 10);
            return {};
          },
        } as WidgetDefinition<Settings>,
        css: undefined,
      }),
    });
    handlerRuntime.upsert(input({}));
    await flush();
    vi.advanceTimersByTime(10);
    await flush();
    expect(diagOf(handlerRuntime, "instance-1")).toMatchObject({
      state: "error",
      code: "widget-handler-failed",
      retryAttempt: 1,
    });
    handlerRuntime.destroy();
  });
});

describe("retry projection (MC-003H2, D2/D5 over H1)", () => {
  it("fixes retryAttempt/retryAt at scheduling: 5s, 30s, 120s, no drift on read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return Promise.reject(new Error("load boom"));
      },
    });
    runtime.upsert(input({}));
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      retryAttempt: 1,
      retryAt: "2026-01-15T10:00:05.000Z",
      stateChangedAt: "2026-01-15T10:00:00.000Z",
    });
    // Reading and seconds passing never recompute the planned start.
    vi.advanceTimersByTime(4_999);
    expect(diagOf(runtime, "instance-1").retryAt).toBe("2026-01-15T10:00:05.000Z");
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe("2026-01-15T10:00:00.000Z");

    vi.advanceTimersByTime(1);
    // The attempt has started: loading carries no retry fields.
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "loading",
      retryAttempt: null,
      retryAt: null,
    });
    await flush();
    expect(calls).toBe(2);
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      retryAttempt: 2,
      retryAt: "2026-01-15T10:00:35.000Z",
    });

    vi.advanceTimersByTime(30_000);
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      retryAttempt: 3,
      retryAt: "2026-01-15T10:02:35.000Z",
    });

    vi.advanceTimersByTime(120_000);
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "error",
      retryAttempt: null,
      retryAt: null,
    });
    expect(calls).toBe(4);
    runtime.destroy();
  });

  it("a wall-clock jump neither retimes nor cancels the pending H1 wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return Promise.reject(new Error("load boom"));
      },
    });
    runtime.upsert(input({}));
    await flush();
    const before = diagOf(runtime, "instance-1");
    vi.setSystemTime(new Date(T0.getTime() + 3_600_000));
    expect(diagOf(runtime, "instance-1")).toEqual(before); // stored, not recomputed
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(calls).toBe(2); // fired once, at the H1 deadline
    expect(diagOf(runtime, "instance-1")).toMatchObject({ retryAttempt: 2 });
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancellation and re-scheduling rebind the projection to the new wait only", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return Promise.reject(new Error("load boom"));
      },
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const stale = setTimeoutSpy.mock.calls.find(([, delay]) => delay === 5_000)?.[0] as
      (() => void) | undefined;
    expect(typeof stale).toBe("function");

    // Changed input cancels the wait and starts at once; the new failure
    // schedules its own first wait from its own failure time.
    vi.setSystemTime(new Date("2026-01-15T10:10:00.000Z"));
    runtime.upsert(input({ host, settings: { label: "Two" } }));
    await flush();
    expect(calls).toBe(2);
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      retryAttempt: 1,
      retryAt: "2026-01-15T10:10:05.000Z",
    });

    // A stale callback forced to run changes neither the record nor the wait.
    (stale as () => void)();
    await flush();
    expect(calls).toBe(2);
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      retryAttempt: 1,
      retryAt: "2026-01-15T10:10:05.000Z",
    });
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(calls).toBe(3);
    setTimeoutSpy.mockRestore();
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("slow loading shows no retry fields and no parallel wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const gate = deferred<{ definition: WidgetDefinition<Settings>; css: string | undefined }>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    runtime.upsert(input({}));
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "loading",
      retryAttempt: null,
      retryAt: null,
    });
    expect(vi.getTimerCount()).toBe(0);
    gate.reject(new Error("late failure"));
    await flush();
    // The wait counts from the failure, at the then-current wall time.
    expect(diagOf(runtime, "instance-1")).toMatchObject({ state: "error", retryAttempt: 1 });
    expect(diagOf(runtime, "instance-1").retryAt).not.toBe(T0.toISOString());
    runtime.destroy();
  });
});

describe("stateChangedAt semantics (MC-003H2, D2)", () => {
  it("moves only on meaningful changes, including a code-only change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe(T0.toISOString());
    await flush();
    const activeAt = diagOf(runtime, "instance-1").stateChangedAt;

    // Identical upsert, snapshot reads and passing seconds change nothing.
    vi.setSystemTime(new Date("2026-01-15T10:01:00.000Z"));
    runtime.upsert(input({ host }));
    vi.advanceTimersByTime(10_000);
    runtime.getDiagnosticsSnapshot();
    runtime.getDiagnosticsSnapshot();
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe(activeAt);

    const ctx = rec.contexts[0] as unknown as Ctx;
    ctx.health.setWarning("data-stale");
    const warnedAt = diagOf(runtime, "instance-1").stateChangedAt;
    expect(warnedAt).toBe("2026-01-15T10:01:10.000Z");

    // Repeating the same normalized code is not a change.
    vi.setSystemTime(new Date("2026-01-15T10:02:00.000Z"));
    ctx.health.setWarning("data-stale");
    ctx.health.setWarning("unknown-value"); // normalizes to widget-warning: a code change
    const normalizedAt = diagOf(runtime, "instance-1").stateChangedAt;
    expect(normalizedAt).toBe("2026-01-15T10:02:00.000Z");
    expect(diagOf(runtime, "instance-1").code).toBe("widget-warning");
    vi.setSystemTime(new Date("2026-01-15T10:03:00.000Z"));
    ctx.health.setWarning("another-unknown"); // same normalized code: no change
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe(normalizedAt);

    // Code-only change at the same level is meaningful.
    ctx.health.setWarning("data-invalid");
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      health: "warning",
      code: "data-invalid",
    });
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe("2026-01-15T10:03:00.000Z");
    ctx.health.setOk();
    expect(diagOf(runtime, "instance-1").stateChangedAt).toBe("2026-01-15T10:03:00.000Z");
    runtime.destroy();
  });

  it("does not move stateChangedAt for a pure position/size-only repeat", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const frames = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const seen = consumer(runtime);
    const before = diagOf(runtime, "instance-1");
    vi.setSystemTime(new Date("2026-01-15T11:00:00.000Z"));
    runtime.upsert(input({ host, size: { width: 640, height: 200 } }));
    for (const cb of [...frames.values()]) cb(0);
    frames.clear();
    await flush();
    expect(diagOf(runtime, "instance-1")).toEqual(before);
    expect(seen.packages).toHaveLength(0);
    runtime.destroy();
  });
});

describe("subscription delivery (MC-003H2, D4)", () => {
  it("consumer snapshot plus packages always equals a direct snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const seen = consumer(runtime);
    const host = document.createElement("div");
    runtime.upsert(input({ instanceId: "a", host }));
    runtime.upsert(input({ instanceId: "b", host, settings: { label: "B" } }));
    await flush();
    seen.expectInSync();
    // Loading/active transitions of the two instances may split across
    // packages, but no package is empty and the end state is fully active.
    expect(seen.packages.length).toBeGreaterThan(0);
    for (const pkg of seen.packages) {
      expect(pkg.upserted.length + pkg.removed.length).toBeGreaterThan(0);
    }
    expect(byId(seen.map.values()).map((d) => d.state)).toEqual(["active", "active"]);

    const ctxA = rec.contexts.find((c) => c.instanceId === "a") as unknown as Ctx;
    ctxA.health.setError("data-unavailable");
    await flush();
    seen.expectInSync();

    runtime.remove("a");
    runtime.upsert(input({ instanceId: "c", host, settings: { label: "C" } }));
    await flush();
    seen.expectInSync();
    expect(
      runtime
        .getDiagnosticsSnapshot()
        .map((d) => d.instanceId)
        .sort(),
    ).toEqual(["b", "c"]);
    runtime.destroy();
  });

  it("subscribing in the same stack as the snapshot delivers no duplicates", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const gate = deferred<{ definition: WidgetDefinition<Settings>; css: string | undefined }>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    // Snapshot + subscribe synchronously, while delivery is still pending
    // and the loader has not settled: the loading record is the baseline.
    const seen = consumer(runtime);
    expect(seen.map.get("instance-1")).toMatchObject({ state: "loading" });
    await flush();
    expect(seen.packages).toHaveLength(0);
    gate.resolve({ definition: plainDefinition(rec), css: undefined });
    await flush();
    expect(seen.packages).toHaveLength(1);
    expect(seen.packages[0]?.upserted[0]).toMatchObject({ state: "active" });
    runtime.remove("instance-1");
    await flush();
    expect(seen.packages).toHaveLength(2);
    expect(seen.packages[1]).toEqual({ upserted: [], removed: ["instance-1"] });
    runtime.destroy();
  });

  it("coalesces add+remove before delivery and remove+re-add into one result", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const seen = consumer(runtime);
    const host = document.createElement("div");

    runtime.upsert(input({ host }));
    runtime.remove("instance-1");
    await flush();
    expect(seen.packages).toHaveLength(0); // never a fictitious removal
    seen.expectInSync();

    // Remove + re-add of a delivered instance in one stack: the consumer
    // never sees a removal for it, only the latest upserted result.
    runtime.upsert(input({ host }));
    await flush();
    seen.expectInSync();
    const delivered = seen.packages.length;
    const host2 = document.createElement("div");
    runtime.remove("instance-1");
    runtime.upsert(input({ host: host2, settings: { label: "Second" } }));
    await flush();
    const tail = seen.packages.slice(delivered);
    expect(tail.length).toBeGreaterThan(0);
    for (const pkg of tail) expect(pkg.removed).toEqual([]);
    expect(tail.at(-1)?.upserted.at(-1)).toMatchObject({ state: "active" });
    seen.expectInSync();
    runtime.destroy();
  });

  it("never sends empty packages or repeats identical signals (1000x)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec, (ctx) => ctx.health.setWarning("data-stale"));
    runtime.upsert(input({}));
    await flush();
    const seen = consumer(runtime);
    const ctx = rec.contexts[0] as unknown as Ctx;
    const first = diagOf(runtime, "instance-1");
    for (let i = 0; i < 1000; i += 1) ctx.health.setWarning("data-stale");
    await flush();
    expect(seen.packages).toHaveLength(0);
    expect(diagOf(runtime, "instance-1")).toBe(first);
    runtime.destroy();
  });

  it("ordinary timer ticks and DOM updates produce no diagnostics events", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec, (ctx) => {
      let tick = 0;
      ctx.timers.setInterval(() => {
        tick += 1;
        ctx.container.textContent = `tick ${tick}`;
      }, 1_000);
    });
    runtime.upsert(input({}));
    await flush();
    const seen = consumer(runtime);
    vi.advanceTimersByTime(60_000);
    await flush();
    const ctx = rec.contexts[0] as unknown as Ctx;
    expect(ctx.container.textContent).toBe("tick 60");
    expect(seen.packages).toHaveLength(0);
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hands out frozen snapshots and packages immune to later changes", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    runtime.upsert(input({}));
    await flush();
    const snapshot = runtime.getDiagnosticsSnapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0])).toBe(true);
    expect(() => {
      (snapshot[0] as { health: string }).health = "error";
    }).toThrow(TypeError);

    const seen = consumer(runtime);
    const ctx = rec.contexts[0] as unknown as Ctx;
    ctx.health.setWarning("data-stale");
    await flush();
    const package0 = seen.packages[0] as WidgetDiagnosticsChange;
    expect(Object.isFrozen(package0)).toBe(true);
    expect(Object.isFrozen(package0.upserted)).toBe(true);
    expect(Object.isFrozen(package0.upserted[0])).toBe(true);
    // Earlier hand-outs are untouched by later changes.
    expect(snapshot[0]).toMatchObject({ state: "active", health: "ok", code: null });
    ctx.health.setOk();
    await flush();
    expect(package0.upserted[0]).toMatchObject({ health: "warning", code: "data-stale" });
    expect(runtime.getDiagnosticsSnapshot()).not.toBe(snapshot);
    runtime.destroy();
  });

  it("isolates throwing and rejecting listeners from Runtime and peers", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const good: WidgetDiagnosticsChange[] = [];
    runtime.subscribeDiagnostics(() => {
      throw new Error("listener boom");
    });
    runtime.subscribeDiagnostics(async () => {
      throw new Error("async listener boom");
    });
    runtime.subscribeDiagnostics((change) => good.push(change));
    runtime.upsert(input({}));
    await flush();
    expect(good).toHaveLength(1);
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.remove("instance-1");
    await flush();
    expect(good).toHaveLength(2);
    expect(good[1]?.removed).toEqual(["instance-1"]);
    runtime.destroy();
  });

  it("delivers listener re-entry as a separate follow-up package", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    runtime.upsert(input({}));
    await flush();
    const ctx = rec.contexts[0] as unknown as Ctx;
    const packages: WidgetDiagnosticsChange[] = [];
    let reentered = false;
    runtime.subscribeDiagnostics((change) => {
      packages.push(change);
      if (!reentered) {
        reentered = true;
        ctx.health.setWarning("data-stale"); // synchronously re-enter the Runtime
      }
    });
    ctx.health.setError("data-invalid");
    await flush();
    expect(packages).toHaveLength(2);
    expect(packages[0]?.upserted[0]).toMatchObject({ health: "error", code: "data-invalid" });
    expect(packages[1]?.upserted[0]).toMatchObject({ health: "warning", code: "data-stale" });
    runtime.destroy();
  });

  it("unsubscribe before delivery, inside a handler, and mid-delivery all win", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = okRuntime(rec);
    const host = document.createElement("div");

    // Before delivery.
    const early: WidgetDiagnosticsChange[] = [];
    const unsubEarly = runtime.subscribeDiagnostics((c) => early.push(c));
    runtime.upsert(input({ host }));
    unsubEarly();
    unsubEarly(); // idempotent
    await flush();
    expect(early).toHaveLength(0);

    // Inside its own handler: no further packages.
    const selfPackages: WidgetDiagnosticsChange[] = [];
    const unsubSelf = runtime.subscribeDiagnostics((c) => {
      selfPackages.push(c);
      unsubSelf();
    });
    runtime.remove("instance-1");
    await flush();
    expect(selfPackages).toHaveLength(1);
    runtime.upsert(input({ host }));
    await flush();
    expect(selfPackages).toHaveLength(1);

    // Mid-delivery: listener A (subscribed first) unsubscribes B before
    // B's turn in this package.
    const bPackages: WidgetDiagnosticsChange[] = [];
    let unsubB = () => {};
    runtime.subscribeDiagnostics(() => unsubB());
    unsubB = runtime.subscribeDiagnostics((c) => bPackages.push(c));
    runtime.remove("instance-1");
    await flush();
    expect(bPackages).toHaveLength(0);
    runtime.destroy();
  });

  it("destroy cancels pending delivery, empties the snapshot and stays inert", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => Promise.reject(new Error("load boom")),
    });
    runtime.subscribeDiagnostics(() => {
      calls += 1;
    });
    runtime.upsert(input({}));
    runtime.destroy(); // before the microtask runs
    runtime.destroy(); // safe repeat
    await flush();
    expect(calls).toBe(0);
    expect(runtime.getDiagnosticsSnapshot()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    const late = runtime.subscribeDiagnostics(() => {
      calls += 1;
    });
    late();
    runtime.upsert(input({}));
    await flush();
    expect(calls).toBe(0);
    expect(runtime.getDiagnosticsSnapshot()).toEqual([]);
  });

  it("real asynchronous loading is observable in snapshot and packages", async () => {
    vi.useFakeTimers();
    const gate = deferred<{ definition: WidgetDefinition<Settings>; css: string | undefined }>();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    const seen = consumer(runtime);
    runtime.upsert(input({}));
    expect(diagOf(runtime, "instance-1").state).toBe("loading");
    await flush();
    expect(seen.packages).toHaveLength(1);
    expect(seen.packages[0]?.upserted[0]).toMatchObject({
      state: "loading",
      health: null,
      code: null,
    });
    gate.resolve({ definition: plainDefinition(rec), css: undefined });
    await flush();
    expect(seen.packages).toHaveLength(2);
    expect(seen.packages[1]?.upserted[0]).toMatchObject({ state: "active", health: "ok" });
    seen.expectInSync();
    runtime.destroy();
  });

  it("a mounting widget is not published half-filled", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    let duringMount: readonly WidgetDiagnostic[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({
        definition: {
          mount(ctx: Ctx) {
            rec.contexts.push(ctx);
            ctx.health.setWarning("data-stale");
            duringMount = runtime.getDiagnosticsSnapshot();
            return {};
          },
        } as WidgetDefinition<Settings>,
        css: undefined,
      }),
    });
    runtime.upsert(input({}));
    await flush();
    expect(duringMount).toEqual([]);
    expect(diagOf(runtime, "instance-1")).toMatchObject({
      state: "active",
      health: "warning",
      code: "data-stale",
    });
    runtime.destroy();
  });

  it("repeated create/remove cycles leave no diagnostics or timers behind", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return Promise.reject(new Error("load boom"));
      },
    });
    const seen = consumer(runtime);
    const host = document.createElement("div");
    for (let i = 0; i < 100; i += 1) {
      runtime.upsert(input({ host }));
      await flush();
      expect(runtime.getDiagnosticsSnapshot()).toHaveLength(1);
      runtime.remove("instance-1");
      expect(runtime.getDiagnosticsSnapshot()).toEqual([]);
      await flush();
      seen.expectInSync();
    }
    expect(calls).toBe(100);
    expect(vi.getTimerCount()).toBe(0);
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("placement-level diagnostics (MC-003H2, D1)", () => {
  const BASE_STYLE: WidgetStyle = {
    opacity: 1,
    backgroundColor: "transparent",
    borderRadius: 0,
    borderWidth: 0,
    borderColor: "#FFFFFF",
    padding: 0,
    rotation: 0,
  };

  function layout(overrides: Partial<WidgetLayout> = {}): WidgetLayout {
    return {
      x: 10,
      y: 20,
      width: 440,
      height: 240,
      zIndex: 0,
      locked: false,
      source: "user",
      ...overrides,
    };
  }

  function widget(id: string, overrides: Partial<WidgetInstance> = {}): WidgetInstance {
    return {
      id,
      type: "miroli.clock",
      settingsVersion: 1,
      name: "Widget",
      visible: true,
      layouts: {
        landscape: layout(),
        portrait: layout({ x: 30, y: 40, width: 240, height: 440 }),
      },
      style: { ...BASE_STYLE },
      settings: { label: "One" },
      ...overrides,
    };
  }

  function page(id: string, widgets: WidgetInstance[]): PageConfiguration {
    return {
      id,
      name: "Page",
      background: { color: "#112233" },
      autoRotation: { enabled: true, intervalSeconds: null },
      widgets,
    };
  }

  it("excludes hidden, removed, other-page and layout-less instances; keeps the neighbour", async () => {
    vi.useFakeTimers();
    const rec: Recorded = { contexts: [], destroys: 0 };
    const container = document.createElement("div");
    document.body.append(container);
    let runtime: WidgetRuntime | undefined;
    const layer = createWidgetPlacementLayer(container, {
      observeResize: false,
      registry: makeRegistry(),
      createRuntime: () => {
        runtime = createWidgetRuntime({
          registry: makeRegistry(),
          getLoader: () => async () => ({ definition: plainDefinition(rec), css: undefined }),
        });
        return runtime;
      },
    });
    const apply = (p: PageConfiguration) =>
      layer.apply({
        page: p,
        locale: "ru-RU",
        timeZone: "Europe/Moscow",
        rotation: 0,
        size: { width: 1920, height: 1080 },
      });
    const ids = () =>
      runtime
        ?.getDiagnosticsSnapshot()
        .map((d) => d.instanceId)
        .sort() ?? [];
    const A = widget("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const B = widget("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

    apply(page("page-1", [A, B]));
    await flush();
    expect(ids()).toEqual([A.id, B.id].sort());

    // Hidden instance leaves diagnostics; the neighbour stays.
    const hiddenA = { ...A, visible: false };
    apply(page("page-1", [hiddenA, B]));
    await flush();
    expect(ids()).toEqual([B.id]);

    // Page change: only the new page's instances are published.
    apply(page("page-2", [A]));
    await flush();
    expect(ids()).toEqual([A.id]);

    // No applicable layout for this orientation: no record at all.
    const portraitOnly = widget("cccccccc-cccc-4ccc-8ccc-cccccccccccc", {
      layouts: { portrait: layout({ width: 240, height: 440 }) },
    });
    apply(page("page-2", [A, portraitOnly]));
    await flush();
    expect(ids()).toEqual([A.id]);
    expect(runtime?.getState(portraitOnly.id)).toBeUndefined();

    // Removal of the last one empties the snapshot.
    apply(page("page-2", []));
    await flush();
    expect(ids()).toEqual([]);
    layer.destroy();
    expect(runtime?.getDiagnosticsSnapshot()).toEqual([]);
  });
});

describe("diagnostic publication boundaries", () => {
  it("reading a snapshot from the logger cannot consume a pending change", async () => {
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {
          runtime.getDiagnosticsSnapshot();
        },
      },
    });
    const view = consumer(runtime);
    runtime.upsert(input({ type: "unknown.widget" }));
    await flush();
    expect(runtime.getDiagnosticsSnapshot()[0]?.state).toBe("unavailable");
    view.expectInSync();
    runtime.destroy();
  });

  it("removal during mount still reaches a consumer that observed loading", async () => {
    const gate = deferred<void>();
    const definition = plainDefinition({ contexts: [], destroys: 0 }, (ctx) => {
      runtime.getDiagnosticsSnapshot();
      runtime.remove(ctx.instanceId);
    });
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => {
        await gate.promise;
        return { definition, css: undefined };
      },
    });
    runtime.upsert(input());
    const view = consumer(runtime);
    await flush();
    expect(view.map.get("instance-1")?.state).toBe("loading");
    gate.resolve();
    await flush();
    expect(runtime.getDiagnosticsSnapshot()).toEqual([]);
    view.expectInSync();
    runtime.destroy();
  });

  it("contains a throwing type getter and reads the type only once", () => {
    const runtime = okRuntime({ contexts: [], destroys: 0 });
    const bad = input();
    Object.defineProperty(bad, "type", {
      get() {
        throw new Error("private");
      },
    });
    expect(() => runtime.upsert(bad)).not.toThrow();
    expect(runtime.getDiagnosticsSnapshot()[0]?.state).toBe("unavailable");
    const next = input();
    const readType = vi.fn(() => "unknown.widget");
    Object.defineProperty(next, "type", { get: readType });
    runtime.upsert(next);
    expect(readType).toHaveBeenCalledTimes(1);
    expect(runtime.getDiagnosticsSnapshot()[0]?.type).toBe("unknown.widget");
    runtime.destroy();
  });
});
