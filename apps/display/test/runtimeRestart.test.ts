import { createBuiltinWidgetRegistry, parseWidgetManifest } from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WidgetContext, WidgetDefinition } from "../src/runtime/contracts";
import { createWidgetRuntime, type WidgetRuntimeInstanceInput } from "../src/runtime/runtime";

type Settings = { label: string; showSeconds: boolean; opacity: number };
type Ctx = WidgetContext<Settings>;

const CLOCK_SCHEMA = {
  label: { type: "string", label: "Label", default: "Clock" },
  showSeconds: { type: "boolean", label: "Seconds", default: false },
  opacity: { type: "number", label: "Opacity", default: 1, min: 0, max: 1 },
} as const;

function manifest(id: string) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1 });
  if (!parsed.success) throw new Error("bad test manifest");
  return parsed.value;
}

function makeRegistry() {
  return createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: CLOCK_SCHEMA },
  ]);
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
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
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

function definition(events: {
  contexts: Ctx[];
  destroys: number;
  onDestroy?: () => void;
  throwOnDestroy?: boolean;
  onMount?: (ctx: Ctx) => void;
}): WidgetDefinition<Settings> {
  return {
    mount(context) {
      events.contexts.push(context);
      context.container.textContent = context.settings.label;
      events.onMount?.(context);
      return {
        destroy() {
          events.destroys += 1;
          events.onDestroy?.();
          if (events.throwOnDestroy) throw new Error("destroy boom");
        },
      };
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("MC-003H4 Runtime.restartInstance", () => {
  it("restarts an active instance once: old generation destroyed, new load starts immediately", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    const gates = [deferred<ReturnType<typeof loaded>>(), deferred<ReturnType<typeof loaded>>()];
    function loaded() {
      return { definition: definition(events), css: undefined };
    }
    let call = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gates[call++]!.promise,
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    gates[0]!.resolve(loaded());
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active" });
    const firstCtx = events.contexts[0]!;

    expect(runtime.restartInstance("instance-1")).toBe(true);
    // Started means the new load began: state is already loading, the old
    // generation is gone, and no budget was spent for the manual start.
    expect(runtime.getState("instance-1")).toMatchObject({ state: "loading" });
    expect(events.destroys).toBe(1);
    expect(firstCtx.signal.aborted).toBe(true);
    expect(host.childNodes).toHaveLength(0);
    expect(
      runtime.getDiagnosticsSnapshot().find((d) => d.instanceId === "instance-1"),
    ).toMatchObject({ state: "loading", retryAttempt: null, retryAt: null, code: null });

    gates[1]!.resolve(loaded());
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active" });
    expect(events.contexts).toHaveLength(2);
    expect(events.contexts[1]!.signal).not.toBe(firstCtx.signal);
    runtime.destroy();
  });

  it("refuses loading, unavailable and missing instances without changing anything", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    const gate = deferred<ReturnType<typeof loaded>>();
    let loaderCalls = 0;
    function loaded() {
      return { definition: definition(events), css: undefined };
    }
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) =>
        type === "miroli.clock"
          ? () => {
              loaderCalls += 1;
              return gate.promise;
            }
          : undefined,
    });
    runtime.upsert(input());
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    expect(runtime.restartInstance("instance-1")).toBe(false);
    expect(runtime.restartInstance("missing")).toBe(false);
    expect(loaderCalls).toBe(1); // generation untouched

    gate.resolve(loaded());
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(events.contexts).toHaveLength(1); // the original load mounts once

    runtime.upsert(input({ instanceId: "unknown-1", type: "miroli.nope" }));
    expect(runtime.getState("unknown-1")?.state).toBe("unavailable");
    expect(runtime.restartInstance("unknown-1")).toBe(false);
    expect(runtime.getState("unknown-1")?.state).toBe("unavailable");
    runtime.destroy();
    expect(runtime.restartInstance("instance-1")).toBe(false);
  });

  it("refuses a restart re-entered from mount and from destroy", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    const ref: { current?: ReturnType<typeof createWidgetRuntime> } = {};
    const seen: boolean[] = [];
    const def = definition({
      ...events,
      onMount: () => {
        seen.push(ref.current!.restartInstance("instance-1"));
      },
      onDestroy: () => {
        seen.push(ref.current!.restartInstance("instance-1"));
      },
    });
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({ definition: def, css: undefined }),
    });
    ref.current = runtime;
    runtime.upsert(input());
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(runtime.restartInstance("instance-1")).toBe(true);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(seen).toEqual([false, false, false]); // mount, destroy, mount
    expect(events.contexts).toHaveLength(2);
    runtime.destroy();
  });

  it("cancels a pending automatic retry and starts for free from error", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    const gate = deferred<ReturnType<typeof loaded>>();
    let calls = 0;
    function loaded() {
      return { definition: definition(events), css: undefined };
    }
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("load boom")) : gate.promise;
      },
    });
    runtime.upsert(input());
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(runtime.getDiagnosticsSnapshot()[0]).toMatchObject({
      state: "error",
      retryAttempt: 1,
    });
    expect(vi.getTimerCount()).toBe(1);

    expect(runtime.restartInstance("instance-1")).toBe(true);
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    expect(runtime.getDiagnosticsSnapshot()[0]).toMatchObject({
      state: "loading",
      retryAttempt: null,
      retryAt: null,
      code: null,
    });
    // The cancelled H1 wait must never fire a second start.
    vi.advanceTimersByTime(60_000);
    expect(calls).toBe(2);
    gate.resolve(loaded());
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
  });

  it("restores the full automatic budget: a failing manual restart retries at attempt 1 after 5 s", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        return Promise.reject(new Error("always boom"));
      },
    });
    runtime.upsert(input());
    await flush();
    for (const wait of [5_000, 30_000, 120_000]) {
      vi.advanceTimersByTime(wait);
      await flush();
    }
    expect(calls).toBe(4); // initial + 3 automatic attempts, budget exhausted
    expect(runtime.getDiagnosticsSnapshot()[0]).toMatchObject({
      state: "error",
      retryAttempt: null,
      retryAt: null,
    });

    expect(runtime.restartInstance("instance-1")).toBe(true);
    await flush(); // the manual load fails for free
    expect(calls).toBe(5);
    expect(runtime.getDiagnosticsSnapshot()[0]).toMatchObject({
      state: "error",
      retryAttempt: 1, // a brand-new budget, not an exhausted one
    });
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(calls).toBe(5);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls).toBe(6); // first automatic retry of the new budget
    runtime.destroy();
  });

  it("resets stability accounting: a long active run no longer matters after a manual restart", async () => {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(frames.size + 1, cb);
      return frames.size;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    let resizeBoom = false;
    const contexts: Ctx[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({
        definition: {
          mount(ctx: Ctx) {
            contexts.push(ctx);
            return {
              resize() {
                if (resizeBoom) throw new Error("resize boom");
              },
            };
          },
        },
        css: undefined,
      }),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    // Spend one automatic attempt, then run actively for >10 minutes.
    resizeBoom = true;
    runtime.upsert(input({ host, size: { width: 500, height: 200 } }));
    for (const cb of [...frames.values()]) cb(0);
    resizeBoom = false;
    expect(runtime.getState("instance-1")?.state).toBe("error");
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");

    // Manual restart clears the stability clock (and the spent attempt).
    expect(runtime.restartInstance("instance-1")).toBe(true);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    resizeBoom = true;
    runtime.upsert(input({ host, size: { width: 600, height: 200 } }));
    for (const cb of [...frames.values()]) cb(0);
    resizeBoom = false;
    // New budget: the next wait is the 5 s first attempt again.
    expect(runtime.getDiagnosticsSnapshot()[0]).toMatchObject({ state: "error", retryAttempt: 1 });
    runtime.destroy();
    vi.unstubAllGlobals();
  });

  it("does not resurrect a record removed re-entrantly during destroy", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    let loaderCalls = 0;
    const ref: { current?: ReturnType<typeof createWidgetRuntime> } = {};
    const def = definition({
      ...events,
      onDestroy: () => ref.current!.remove("instance-1"),
    });
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => {
        loaderCalls += 1;
        return { definition: def, css: undefined };
      },
    });
    ref.current = runtime;
    runtime.upsert(input());
    await flush();
    expect(runtime.restartInstance("instance-1")).toBe(false);
    expect(runtime.getState("instance-1")).toBeUndefined();
    expect(loaderCalls).toBe(1);
    runtime.destroy();
  });

  it("lets a re-entrant upsert during teardown win over the manual restart", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    let loaderCalls = 0;
    const ref: { current?: ReturnType<typeof createWidgetRuntime> } = {};
    let reentered = false;
    const def = definition({
      ...events,
      onDestroy: () => {
        if (reentered) return;
        reentered = true;
        ref.current!.upsert(input({ settings: { label: "Replacement" } }));
      },
    });
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => {
        loaderCalls += 1;
        return { definition: def, css: undefined };
      },
    });
    ref.current = runtime;
    runtime.upsert(input());
    await flush();
    expect(runtime.restartInstance("instance-1")).toBe(false);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(loaderCalls).toBe(2); // only the replacement load ran
    expect(events.contexts.at(-1)?.settings.label).toBe("Replacement");
    runtime.destroy();
  });

  it("still restarts when destroy throws, and never touches neighbours", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0, throwOnDestroy: true };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => ({ definition: definition(events), css: undefined }),
    });
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    runtime.upsert(input({ instanceId: "a", host: hostA, settings: { label: "A" } }));
    runtime.upsert(input({ instanceId: "b", host: hostB, settings: { label: "B" } }));
    await flush();
    const ctxB = events.contexts[1]!;

    expect(runtime.restartInstance("a")).toBe(true);
    await flush();
    expect(runtime.getState("a")?.state).toBe("active");
    expect(events.destroys).toBe(1);
    expect(runtime.getState("b")?.state).toBe("active");
    expect(ctxB.signal.aborted).toBe(false);
    expect(events.contexts).toHaveLength(3); // a, b, a-again
    runtime.destroy();
  });

  it("reports false when the load cannot start because the loader vanished", async () => {
    vi.useFakeTimers();
    const events = { contexts: [] as Ctx[], destroys: 0 };
    let loaderAvailable = true;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () =>
        loaderAvailable
          ? async () => ({ definition: definition(events), css: undefined })
          : undefined,
    });
    runtime.upsert(input());
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    loaderAvailable = false;
    expect(runtime.restartInstance("instance-1")).toBe(false);
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "unavailable",
      code: "widget-loader-unavailable",
    });
    runtime.destroy();
  });
});
