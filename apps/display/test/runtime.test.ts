import { createBuiltinWidgetRegistry, parseWidgetManifest } from "@miroli/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WidgetContext, WidgetDefinition, WidgetSize } from "../src/runtime/contracts";
import { createWidgetRuntime, type WidgetRuntimeInstanceInput } from "../src/runtime/runtime";

type Settings = { label: string; showSeconds: boolean; opacity: number };
type Ctx = WidgetContext<Settings>;

const CLOCK_SCHEMA = {
  label: { type: "string", label: "Label", default: "Clock" },
  showSeconds: { type: "boolean", label: "Seconds", default: false },
  opacity: { type: "number", label: "Opacity", default: 1, min: 0, max: 1 },
} as const;

function manifest(id: string, overrides: Record<string, unknown> = {}) {
  const parsed = parseWidgetManifest({ id, name: id, settingsVersion: 1, ...overrides });
  if (!parsed.success) throw new Error("bad test manifest");
  return parsed.value;
}

function makeRegistry() {
  return createBuiltinWidgetRegistry([
    { manifest: manifest("miroli.clock"), settings: CLOCK_SCHEMA },
    {
      manifest: manifest("miroli.scaled", {
        layout: { resizeMode: "scale", defaultWidth: 400, defaultHeight: 150 },
      }),
      settings: CLOCK_SCHEMA,
    },
    {
      manifest: manifest("miroli.future", { settingsVersion: 2 }),
      settings: CLOCK_SCHEMA,
    },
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

/** Controllable requestAnimationFrame queue. */
function installFrames() {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queue.delete(id);
  });
  return {
    runFrames() {
      const callbacks = [...queue.values()];
      queue.clear();
      for (const cb of callbacks) cb(0);
    },
    pending() {
      return queue.size;
    },
  };
}

function recordingDefinition(events: {
  contexts: Ctx[];
  updates: Ctx[];
  resizes: WidgetSize[];
  destroys: number;
  withController?: boolean;
  onMount?: (ctx: Ctx) => void;
  throwOnMount?: boolean;
  throwOnUpdate?: boolean;
  throwOnResize?: () => boolean;
  throwOnDestroy?: boolean;
}): WidgetDefinition<Settings> {
  return {
    mount(context) {
      events.contexts.push(context);
      context.container.textContent = context.settings.label;
      events.onMount?.(context);
      if (events.throwOnMount) throw new Error("mount boom");
      if (events.withController === false) return;
      return {
        update(next) {
          events.updates.push(next);
          if (events.throwOnUpdate) throw new Error("secret settings leak");
        },
        resize(size) {
          events.resizes.push(size);
          if (events.throwOnResize?.()) throw new Error("resize boom");
        },
        destroy() {
          events.destroys += 1;
          if (events.throwOnDestroy) throw new Error("destroy boom");
        },
      };
    },
  };
}

function loaded(definition: WidgetDefinition<Settings>, css?: string) {
  return { definition, css };
}

type LoadedWidget = ReturnType<typeof loaded>;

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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("independent instances", () => {
  it("runs two UUIDs of one type independently and removes only the first", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const definition = recordingDefinition(events);
    const loader = vi.fn(async () => loaded(definition, ".x{color:red}"));
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) => (type === "miroli.clock" ? loader : undefined),
    });

    const host1 = document.createElement("div");
    const host2 = document.createElement("div");
    const foreign = document.createElement("span");
    foreign.textContent = "keep me";
    host1.append(foreign);
    document.body.append(host1, host2);

    runtime.upsert(input({ instanceId: "a", host: host1, settings: { label: "A" } }));
    runtime.upsert(input({ instanceId: "b", host: host2, settings: { label: "B" } }));
    await flush();

    expect(runtime.getState("a")).toMatchObject({ state: "active", health: "ok" });
    expect(runtime.getState("b")).toMatchObject({ state: "active", health: "ok" });
    expect(events.contexts).toHaveLength(2);
    const [ctxA, ctxB] = events.contexts as unknown as [Ctx, Ctx];
    expect(ctxA.container).not.toBe(ctxB.container);
    expect(ctxA.signal).not.toBe(ctxB.signal);
    expect(ctxA.signal.aborted).toBe(false);

    const wrapperA = (ctxA.container.getRootNode() as ShadowRoot).host as HTMLElement;
    const shadowA = wrapperA.shadowRoot;
    expect(shadowA).not.toBeNull();
    const style = shadowA?.querySelector("style");
    expect(style?.textContent).toBe(".x{color:red}");
    expect(shadowA?.contains(ctxA.container)).toBe(true);

    const fired: string[] = [];
    ctxA.timers.setTimeout(() => fired.push("a"), 100);
    ctxB.timers.setTimeout(() => fired.push("b"), 100);
    ctxA.health.setWarning("data-stale");
    ctxB.health.setError("service-unavailable");
    expect(runtime.getState("a")).toMatchObject({ state: "active", health: "warning" });
    expect(runtime.getState("b")).toMatchObject({ state: "active", health: "error" });

    runtime.remove("a");
    runtime.remove("a"); // idempotent
    expect(runtime.getState("a")).toBeUndefined();
    expect(ctxA.signal.aborted).toBe(true);
    expect(events.destroys).toBe(1);
    expect(host1.contains(foreign)).toBe(true);
    expect(host1.contains(wrapperA)).toBe(false);
    expect(runtime.getState("b")).toMatchObject({ state: "active", health: "error" });
    expect(ctxB.signal.aborted).toBe(false);

    vi.advanceTimersByTime(100);
    expect(fired).toEqual(["b"]);

    runtime.destroy();
    expect(runtime.getState("b")).toBeUndefined();
    expect(ctxB.signal.aborted).toBe(true);
  });
});

describe("settings snapshot and unavailable states", () => {
  it("applies defaults, isolates the snapshot during loading and drops unknown keys", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gate = deferred<LoadedWidget>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });

    const stored = JSON.parse(
      '{"label":"Original","unknown":42,"__proto__":{"polluted":true}}',
    ) as Record<string, unknown>;
    const host = document.createElement("div");
    runtime.upsert(input({ host, settings: stored }));
    // Caller mutates its object while the code is still loading.
    stored.label = "Mutated";
    stored.extra = "late";

    gate.resolve(loaded(recordingDefinition(events)));
    await flush();

    expect(events.contexts).toHaveLength(1);
    const ctx = events.contexts[0] as unknown as Ctx;
    expect(ctx.settings).toEqual({ label: "Original", showSeconds: false, opacity: 1 });
    expect(Object.hasOwn(ctx.settings, "unknown")).toBe(false);
    expect(Object.hasOwn(ctx.settings, "__proto__")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // The caller's document is untouched by the Runtime.
    expect(Object.hasOwn(stored, "unknown")).toBe(true);
    expect(Object.hasOwn(stored, "__proto__")).toBe(true);
    runtime.destroy();
  });

  it("marks unknown type, missing loader, version mismatch and bad values unavailable", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const definition = recordingDefinition(events);
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) => (type === "miroli.clock" ? async () => loaded(definition) : undefined),
    });
    const host = document.createElement("div");

    runtime.upsert(input({ instanceId: "unknown-type", type: "miroli.nope", host }));
    expect(runtime.getState("unknown-type")).toMatchObject({ state: "unavailable" });

    runtime.upsert(input({ instanceId: "no-loader", type: "miroli.scaled", host }));
    expect(runtime.getState("no-loader")).toMatchObject({ state: "unavailable" });

    runtime.upsert(input({ instanceId: "future-version", settingsVersion: 99, host }));
    expect(runtime.getState("future-version")).toMatchObject({ state: "unavailable" });

    // Manifest is version 2, instance carries version 1.
    runtime.upsert(
      input({ instanceId: "old-version", type: "miroli.future", settingsVersion: 1, host }),
    );
    expect(runtime.getState("old-version")).toMatchObject({ state: "unavailable" });

    runtime.upsert(input({ instanceId: "bad-value", settings: { opacity: 42 }, host }));
    expect(runtime.getState("bad-value")).toMatchObject({ state: "unavailable" });

    runtime.upsert(input({ instanceId: "bad-settings", settings: "nope", host }));
    expect(runtime.getState("bad-settings")).toMatchObject({ state: "unavailable" });

    await flush();
    expect(events.contexts).toHaveLength(0);
    runtime.destroy();
  });

  it("tears down a running instance when it becomes unavailable", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    const wrapper = host.firstElementChild;

    runtime.upsert(input({ host, settings: { opacity: -1 } }));
    expect(runtime.getState("instance-1")).toMatchObject({ state: "unavailable" });
    expect(events.destroys).toBe(1);
    expect(host.contains(wrapper as Node)).toBe(false);
    runtime.destroy();
  });
});

describe("lifecycle updates and resize", () => {
  it("ignores equivalent repeats and unknown-key-only changes", async () => {
    const frames = installFrames();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    const base = input({ host, settings: { label: "Same" } });
    runtime.upsert(base);
    await flush();
    frames.runFrames();

    runtime.upsert(input({ host, settings: { label: "Same" } })); // new objects, same values
    runtime.upsert(
      input({ host, settings: JSON.parse('{"label":"Same","futureKey":1}') as unknown }),
    );
    frames.runFrames();

    expect(events.contexts).toHaveLength(1);
    expect(events.updates).toHaveLength(0);
    expect(events.destroys).toBe(0);
    // Exactly the initial responsive notification.
    expect(events.resizes).toEqual([{ width: 300, height: 200 }]);
    runtime.destroy();
  });

  it("updates settings, locale and timeZone in place, preserving container and signal", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const first = events.contexts[0] as unknown as Ctx;

    runtime.upsert(
      input({
        host,
        settings: { label: "Changed", showSeconds: true },
        locale: "en-US",
        timeZone: "Pacific/Auckland",
      }),
    );
    expect(events.updates).toHaveLength(1);
    expect(events.destroys).toBe(0);
    const next = events.updates[0] as unknown as Ctx;
    expect(next.container).toBe(first.container);
    expect(next.signal).toBe(first.signal);
    expect(next.settings).toEqual({ label: "Changed", showSeconds: true, opacity: 1 });
    expect(next.locale).toBe("en-US");
    expect(next.timeZone).toBe("Pacific/Auckland");
    runtime.destroy();
  });

  it("recreates only the instance when update is missing, and supports void controllers", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded(recordingDefinition({ ...events, withController: false })),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    runtime.upsert(input({ host, settings: { label: "Again" } }));
    await flush();

    expect(events.contexts).toHaveLength(2);
    expect(events.destroys).toBe(0); // void controller: nothing to destroy
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect((events.contexts[1] as unknown as Ctx).settings.label).toBe("Again");
    runtime.destroy();
  });

  it("recreates an instance without update via destroy and a fresh mount", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const definition: WidgetDefinition<Settings> = {
      mount(context) {
        events.contexts.push(context);
        return {
          destroy() {
            events.destroys += 1;
          },
        };
      },
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(definition),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    runtime.upsert(input({ host, settings: { label: "New" } }));
    await flush();
    expect(events.destroys).toBe(1);
    expect(events.contexts).toHaveLength(2);
    runtime.destroy();
  });

  it("destroys the old type before mounting the new type", async () => {
    const order: string[] = [];
    const make = (name: string): WidgetDefinition<Settings> => ({
      mount() {
        order.push(`mount:${name}`);
        return {
          destroy() {
            order.push(`destroy:${name}`);
          },
        };
      },
    });
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) => async () => loaded(make(type)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    runtime.upsert(input({ host, type: "miroli.scaled" }));
    await flush();
    expect(order).toEqual(["mount:miroli.clock", "destroy:miroli.clock", "mount:miroli.scaled"]);
    runtime.destroy();
  });

  it("coalesces responsive resizes through frames and honours a return to the original size", async () => {
    const frames = installFrames();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host, size: { width: 300, height: 200 } }));
    await flush();
    expect(events.resizes).toEqual([{ width: 300, height: 200 }]); // initial

    runtime.upsert(input({ host, size: { width: 310, height: 200 } }));
    runtime.upsert(input({ host, size: { width: 320, height: 210 } }));
    expect(events.resizes).toHaveLength(1);
    frames.runFrames();
    expect(events.resizes).toEqual([
      { width: 300, height: 200 },
      { width: 320, height: 210 },
    ]);

    // Away and back before the frame fires: no call at all.
    runtime.upsert(input({ host, size: { width: 999, height: 999 } }));
    runtime.upsert(input({ host, size: { width: 320, height: 210 } }));
    frames.runFrames();
    expect(events.resizes).toHaveLength(2);
    expect(events.updates).toHaveLength(0);
    runtime.destroy();
  });

  it("uses manifest size in scale mode and never calls resize for external size", async () => {
    const frames = installFrames();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host, type: "miroli.scaled", size: { width: 999, height: 999 } }));
    await flush();
    const ctx = events.contexts[0] as unknown as Ctx;
    expect(ctx.size).toEqual({ width: 400, height: 150 });
    expect(events.resizes).toHaveLength(0);

    runtime.upsert(input({ host, type: "miroli.scaled", size: { width: 10, height: 10 } }));
    frames.runFrames();
    expect(events.resizes).toHaveLength(0);
    expect(events.updates).toHaveLength(0);
    expect(events.contexts).toHaveLength(1);
    runtime.destroy();
  });
});

describe("loading races", () => {
  it("mounts once with the latest input supplied during loading", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gate = deferred<LoadedWidget>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host, settings: { label: "First" } }));
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    runtime.upsert(input({ host, settings: { label: "Latest" }, locale: "de-DE" }));
    runtime.upsert(input({ host, settings: { label: "Latest" }, locale: "de-DE" }));

    gate.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(events.contexts).toHaveLength(1);
    const ctx = events.contexts[0] as unknown as Ctx;
    expect(ctx.settings.label).toBe("Latest");
    expect(ctx.locale).toBe("de-DE");
    runtime.destroy();
  });

  it("discards late success and late rejection after removal and UUID reuse", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gates = [deferred<LoadedWidget>(), deferred<LoadedWidget>(), deferred<LoadedWidget>()];
    let call = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gates[call++]?.promise as Promise<LoadedWidget>,
    });
    const host = document.createElement("div");

    runtime.upsert(input({ host, settings: { label: "Ghost" } }));
    runtime.remove("instance-1");
    expect(runtime.getState("instance-1")).toBeUndefined();
    gates[0]?.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(events.contexts).toHaveLength(0);

    // Reuse the same UUID; the new load is a different generation.
    runtime.upsert(input({ host, settings: { label: "Alive" } }));
    runtime.upsert(input({ host, settings: { label: "Alive" } }));
    gates[1]?.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(events.contexts).toHaveLength(1);
    expect(runtime.getState("instance-1")?.state).toBe("active");

    // A stale rejection must not kill the current generation either.
    runtime.remove("instance-1");
    runtime.upsert(input({ host, settings: { label: "Third" } }));
    gates[2]?.reject(new Error("late failure"));
    runtime.upsert(input({ host, settings: { label: "Third" } }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    runtime.destroy();
  });

  it("does not mount when the Runtime is destroyed during loading", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gate = deferred<LoadedWidget>();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => gate.promise,
    });
    runtime.upsert(input({}));
    runtime.destroy();
    gate.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(events.contexts).toHaveLength(0);
    expect(runtime.getState("instance-1")).toBeUndefined();
    // Reuse after shutdown is refused.
    runtime.upsert(input({}));
    await flush();
    expect(events.contexts).toHaveLength(0);
  });

  it("does not let a pending load for one instance block its neighbour", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gate = deferred<LoadedWidget>();
    let first = true;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () =>
        first ? gate.promise : Promise.resolve(loaded(recordingDefinition(events))),
    });
    const slowHost = document.createElement("div");
    const fastHost = document.createElement("div");
    runtime.upsert(input({ instanceId: "slow", host: slowHost }));
    const savedFirst = first;
    first = false;
    void savedFirst;
    runtime.upsert(input({ instanceId: "fast", host: fastHost }));
    await flush();
    expect(runtime.getState("slow")?.state).toBe("loading");
    expect(runtime.getState("fast")?.state).toBe("active");
    gate.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(runtime.getState("slow")?.state).toBe("active");
    runtime.destroy();
  });
});

describe("failure containment", () => {
  it("contains a loader rejection, does not retry identical input, retries on change", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    let attempts = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error("load boom"))
          : Promise.resolve(loaded(recordingDefinition(events)));
      },
    });
    const host = document.createElement("div");
    const neighbourHost = document.createElement("div");
    runtime.upsert(input({ host }));
    runtime.upsert(input({ instanceId: "neighbour", host: neighbourHost }));
    await flush();

    expect(runtime.getState("instance-1")).toMatchObject({ state: "error" });
    expect(runtime.getState("neighbour")?.state).toBe("active");
    expect(host.childNodes).toHaveLength(0);

    // Identical input after the failure must not implicitly retry.
    runtime.upsert(input({ host }));
    await flush();
    expect(attempts).toBe(2); // instance-1 attempt + neighbour attempt

    // Changed settings are a new, explicit attempt.
    runtime.upsert(input({ host, settings: { label: "Retry" } }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
  });

  it("cleans up after a partially throwing mount", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition({ ...events, throwOnMount: true })),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(host.childNodes).toHaveLength(0);
    const ctx = events.contexts[0] as unknown as Ctx;
    expect(ctx.signal.aborted).toBe(true);
    runtime.destroy();
  });

  it("contains throwing update and resize", async () => {
    const frames = installFrames();
    const throwing = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
      throwOnUpdate: true,
    };
    const r = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(throwing)),
    });
    const host = document.createElement("div");
    r.upsert(input({ host }));
    await flush();
    r.upsert(input({ host, settings: { label: "Boom" } }));
    expect(r.getState("instance-1")?.state).toBe("error");
    expect(throwing.destroys).toBe(1);
    expect(host.childNodes).toHaveLength(0);
    r.destroy();

    let resizeShouldThrow = false;
    const resizeEvents = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
      throwOnResize: () => resizeShouldThrow,
    };
    const r2 = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(resizeEvents)),
    });
    const host2 = document.createElement("div");
    r2.upsert(input({ host: host2 }));
    await flush();
    resizeShouldThrow = true;
    r2.upsert(input({ host: host2, size: { width: 500, height: 200 } }));
    frames.runFrames();
    expect(r2.getState("instance-1")?.state).toBe("error");
    expect(host2.childNodes).toHaveLength(0);
    r2.destroy();
  });

  it("contains a throwing timer handler and leaves no delayed effects after cleanup", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const fired: string[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded(
          recordingDefinition({
            ...events,
            onMount(ctx) {
              ctx.timers.setTimeout(() => {
                throw new Error("timer boom");
              }, 50);
            },
          }),
        ),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const ctx = events.contexts[0] as unknown as Ctx;
    ctx.timers.setTimeout(() => fired.push("late"), 500);

    expect(() => vi.advanceTimersByTime(50)).not.toThrow();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(ctx.signal.aborted).toBe(true);

    vi.advanceTimersByTime(1000);
    expect(fired).toEqual([]); // cancelled with the instance

    // Stale context references cannot schedule or mutate a new generation.
    ctx.timers.setTimeout(() => fired.push("stale"), 10);
    ctx.health.setOk();
    vi.advanceTimersByTime(100);
    expect(fired).toEqual([]);
    runtime.destroy();
  });

  it("survives a throwing destroy during removal and type change", async () => {
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition({ ...events, throwOnDestroy: true })),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(() => runtime.remove("instance-1")).not.toThrow();
    expect(runtime.getState("instance-1")).toBeUndefined();
    expect(host.childNodes).toHaveLength(0);

    runtime.upsert(input({ host }));
    await flush();
    expect(() => runtime.upsert(input({ host, type: "miroli.scaled" }))).not.toThrow();
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
  });

  it("keeps stale health and timer references inert across UUID reuse", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => loaded(recordingDefinition(events)),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const stale = events.contexts[0] as unknown as Ctx;

    runtime.remove("instance-1");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active", health: "ok" });

    stale.health.setError("stale-error");
    stale.logger.error("stale");
    let staleFired = false;
    stale.timers.setTimeout(() => {
      staleFired = true;
    }, 10);
    vi.advanceTimersByTime(100);
    expect(staleFired).toBe(false);
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active", health: "ok" });
    runtime.destroy();
  });
});

describe("Runtime isolation regressions (MC-003D-R1)", () => {
  it("never forwards widget-controlled strings to the root logger", async () => {
    const sink = vi.fn();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      logger: { debug: sink, info: sink, warn: sink, error: sink },
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            ctx.logger.debug(ctx.settings.label);
            ctx.logger.info("response body");
            ctx.logger.warn("private-token");
            ctx.logger.error("raw exception");
          },
        }),
    });
    runtime.upsert(input({ settings: { label: "private-label" } }));
    await flush();
    expect(sink.mock.calls).toEqual([
      ["widget-debug"],
      ["widget-info"],
      ["widget-warn"],
      ["widget-error"],
    ]);
    runtime.destroy();
  });

  it("keeps the newest request when abort synchronously replaces the same UUID", async () => {
    const first = input();
    const calls: string[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) => async () =>
        loaded({
          mount(ctx) {
            calls.push(type + "/" + ctx.type + "/" + ctx.settings.label);
            if (calls.length === 1) {
              ctx.signal.addEventListener("abort", () => {
                runtime.upsert({ ...first, settings: { label: "Latest" } });
              });
            }
          },
        }),
    });
    runtime.upsert(first);
    await flush();
    runtime.upsert({ ...first, type: "miroli.scaled" });
    await flush();
    expect(calls).toEqual(["miroli.clock/miroli.clock/One", "miroli.clock/miroli.clock/Latest"]);
    expect(first.host.childElementCount).toBe(1);
    runtime.destroy();
  });

  it("releases the controller returned after synchronous removal during mount", async () => {
    const cleanup = vi.fn();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            runtime.remove(ctx.instanceId);
            return { destroy: cleanup };
          },
        }),
    });
    const first = input();
    runtime.upsert(first);
    await flush();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(runtime.getState(first.instanceId)).toBeUndefined();
    expect(first.host.childElementCount).toBe(0);
  });

  it("ignores an old update failure after it starts a replacement", async () => {
    const first = input();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            ctx.container.textContent = ctx.type;
            return {
              update() {
                runtime.upsert({ ...first, type: "miroli.scaled" });
                throw new Error("old generation");
              },
            };
          },
        }),
    });
    runtime.upsert(first);
    await flush();
    runtime.upsert({ ...first, locale: "en-US" });
    await flush();
    expect(runtime.getState(first.instanceId)?.state).toBe("active");
    expect(first.host.firstElementChild?.shadowRoot?.textContent).toBe("miroli.scaled");
    runtime.destroy();
  });

  it("contains rejected managed callbacks and ignores stale rejections", async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const first = input();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            if (ctx.type !== "miroli.clock") return;
            ctx.timers.setTimeout(async () => {
              await pending.promise;
            }, 1);
            ctx.timers.setInterval(async () => {
              throw new Error("private timer failure");
            }, 5);
          },
        }),
    });
    runtime.upsert(first);
    await flush();
    vi.advanceTimersByTime(5);
    await flush();
    expect(runtime.getState(first.instanceId)?.code).toBe("widget-handler-failed");
    expect(vi.getTimerCount()).toBe(0);
    runtime.upsert({ ...first, type: "miroli.scaled" });
    await flush();
    pending.reject(new Error("stale timer"));
    await flush();
    expect(runtime.getState(first.instanceId)?.state).toBe("active");
    runtime.destroy();
  });

  it("isolates throwing controller accessors and completes shutdown of neighbours", async () => {
    const first = input();
    const second = input({ instanceId: "instance-2" });
    const cleanup = vi.fn();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            if (ctx.instanceId === second.instanceId) return { destroy: cleanup };
            return {
              get destroy(): () => void {
                throw new Error("private destroy failure");
              },
            };
          },
        }),
    });
    runtime.upsert(first);
    runtime.upsert(second);
    await flush();
    expect(() => runtime.destroy()).not.toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(first.host.childElementCount + second.host.childElementCount).toBe(0);
  });

  it("discards the delayed loader of a previous type on the same record", async () => {
    const first = input();
    const delayed = deferred<LoadedWidget>();
    const stale = vi.fn();
    const current = vi.fn();
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) =>
        type === "miroli.clock" ? () => delayed.promise : async () => loaded({ mount: current }),
    });
    runtime.upsert(first);
    runtime.upsert({ ...first, type: "miroli.scaled" });
    await flush();
    delayed.resolve(loaded({ mount: stale }));
    await flush();
    expect(stale).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(1);
    expect(runtime.getState(first.instanceId)?.state).toBe("active");
    runtime.destroy();
  });
});
