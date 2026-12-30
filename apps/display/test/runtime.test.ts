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
    // MC-003H1: the generation's own timers are gone; the single pending
    // timer is the Runtime-owned automatic-recovery wait (5s).
    expect(vi.getTimerCount()).toBe(1);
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

describe("automatic recovery (MC-003H1)", () => {
  /** Loader that always rejects; `calls` counts actual loader invocations. */
  function rejectingRuntime(calls: { n: number }) {
    return createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls.n += 1;
        return Promise.reject(new Error("load boom"));
      },
    });
  }

  it("retries at 5s/30s/120s boundaries, four starts total, then stays in error", async () => {
    vi.useFakeTimers();
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(calls.n).toBe(1);
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "error",
      code: "widget-load-failed",
    });
    expect(vi.getTimerCount()).toBe(1);

    // Identical upsert neither accelerates nor duplicates the pending retry.
    runtime.upsert(input({ host }));
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(calls.n).toBe(1);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(2);

    vi.advanceTimersByTime(29_999);
    await flush();
    expect(calls.n).toBe(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(3);

    vi.advanceTimersByTime(119_999);
    await flush();
    expect(calls.n).toBe(3);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(4);
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(vi.getTimerCount()).toBe(0);

    // No fifth start: neither huge time travel nor an identical upsert.
    vi.advanceTimersByTime(100_000_000);
    runtime.upsert(input({ host }));
    await flush();
    expect(calls.n).toBe(4);
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not burst missed attempts when the event loop is delayed", async () => {
    vi.useFakeTimers();
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    runtime.upsert(input({}));
    await flush();
    expect(calls.n).toBe(1);
    // One huge jump fires only the single pending 5s attempt; the next wait
    // is measured from that attempt's failure, not caught up in a burst.
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(calls.n).toBe(2);
    vi.advanceTimersByTime(29_999);
    await flush();
    expect(calls.n).toBe(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(3);
    runtime.destroy();
  });

  it("runs no parallel retry while loading is pending; the delay counts from the rejection", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gates: Deferred<LoadedWidget>[] = [];
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        const gate = deferred<LoadedWidget>();
        gates.push(gate);
        return gate.promise;
      },
    });
    runtime.upsert(input({}));
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(calls).toBe(1); // still the same pending load, nothing parallel
    expect(vi.getTimerCount()).toBe(0);

    (gates[0] as Deferred<LoadedWidget>).reject(new Error("late load failure"));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    vi.advanceTimersByTime(4_999);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(1);
    expect(calls).toBe(2);
    (gates[1] as Deferred<LoadedWidget>).resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active" });
    expect(runtime.getState("instance-1")?.code).toBeUndefined();
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(calls).toBe(2);
    runtime.destroy();
  });

  it("recovers from a partially throwing mount with fresh signal and DOM; neighbour untouched", async () => {
    vi.useFakeTimers();
    const bad = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
      throwOnMount: true,
    };
    const good = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    let failingLoads = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () => {
        failingLoads += 1;
        return loaded(failingLoads === 1 ? recordingDefinition(bad) : recordingDefinition(good));
      },
    });
    const host = document.createElement("div");
    const neighbourHost = document.createElement("div");
    document.body.append(host, neighbourHost);
    runtime.upsert(input({ host }));
    runtime.upsert(
      input({ instanceId: "neighbour", host: neighbourHost, settings: { label: "B" } }),
    );
    await flush();
    // Neighbour loaded second (succeeds), failing instance is in error with clean host.
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(runtime.getState("neighbour")?.state).toBe("active");
    expect(host.childNodes).toHaveLength(0);
    const failedCtx = bad.contexts[0] as unknown as Ctx;
    expect(failedCtx.signal.aborted).toBe(true);
    const neighbourCtx = good.contexts[0] as unknown as Ctx;

    vi.advanceTimersByTime(5_000);
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active" });
    expect(runtime.getState("instance-1")?.code).toBeUndefined();
    const recoveredCtx = good.contexts[1] as unknown as Ctx;
    expect(recoveredCtx).toBeDefined();
    expect(recoveredCtx.signal).not.toBe(failedCtx.signal);
    expect(recoveredCtx.signal.aborted).toBe(false);
    expect(recoveredCtx.container).not.toBe(failedCtx.container);
    expect(host.childNodes).toHaveLength(1);
    // Neighbour kept its generation, DOM and signal throughout.
    expect(runtime.getState("neighbour")?.state).toBe("active");
    expect(neighbourCtx.signal.aborted).toBe(false);
    expect(neighbourHost.contains((neighbourCtx.container.getRootNode() as ShadowRoot).host)).toBe(
      true,
    );
    runtime.destroy();
    expect(good.destroys).toBe(2); // recovered + neighbour, once each
  });

  it("recovers from throwing update, resize and managed handler with one destroy per generation", async () => {
    vi.useFakeTimers();
    const frames = installFrames();
    let throwUpdate = true;
    let throwResize = false;
    let throwHandler = false;
    const generations: { updates: number; destroys: number }[] = [];
    const contexts: Ctx[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            contexts.push(ctx);
            const gen = { updates: 0, destroys: 0 };
            generations.push(gen);
            if (throwHandler) {
              ctx.timers.setTimeout(() => {
                throw new Error("handler boom");
              }, 10);
            }
            return {
              update() {
                gen.updates += 1;
                if (throwUpdate) throw new Error("update boom");
              },
              resize() {
                if (throwResize) throw new Error("resize boom");
              },
              destroy() {
                gen.destroys += 1;
              },
            };
          },
        }),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");

    // update failure -> one destroy, retry after 5s into a fresh generation.
    runtime.upsert(input({ host, settings: { label: "Boom" } }));
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "error",
      code: "widget-update-failed",
    });
    expect((generations[0] as (typeof generations)[number]).destroys).toBe(1);
    throwUpdate = false;
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(contexts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(contexts).toHaveLength(2);
    expect((contexts[1] as Ctx).signal).not.toBe((contexts[0] as Ctx).signal);

    // resize failure -> retry after 5s.
    throwResize = true;
    runtime.upsert(input({ host, settings: { label: "Boom" }, size: { width: 500, height: 200 } }));
    frames.runFrames();
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "error",
      code: "widget-resize-failed",
    });
    expect((generations[1] as (typeof generations)[number]).destroys).toBe(1);
    throwResize = false;
    // One automatic attempt was already spent reaching this generation, so
    // the resize failure's wait is the second delay (30s), not 5s.
    vi.advanceTimersByTime(29_999);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    vi.advanceTimersByTime(1);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");

    // managed handler failure -> retry after 5s.
    throwHandler = true;
    runtime.upsert(input({ host, settings: { label: "Boom" }, size: { width: 600, height: 200 } }));
    frames.runFrames();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    throwHandler = false;
    // Re-mount via remove/show so the handler-throwing generation loads.
    const host2 = document.createElement("div");
    runtime.remove("instance-1");
    throwHandler = true;
    runtime.upsert(input({ host: host2, settings: { label: "Boom" } }));
    await flush();
    throwHandler = false;
    vi.advanceTimersByTime(10);
    await flush();
    expect(runtime.getState("instance-1")).toMatchObject({
      state: "error",
      code: "widget-handler-failed",
    });
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    // Each failed generation was destroyed exactly once.
    for (const gen of generations.slice(0, -1)) expect(gen.destroys).toBe(1);
    runtime.destroy();
  });

  it("a throwing destroy neither blocks cleanup nor duplicates the scheduled retry", async () => {
    vi.useFakeTimers();
    let mounts = 0;
    let destroys = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            mounts += 1;
            ctx.container.textContent = "x";
            return {
              update() {
                throw new Error("update boom");
              },
              destroy() {
                destroys += 1;
                throw new Error("destroy boom");
              },
            };
          },
        }),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    runtime.upsert(input({ host, settings: { label: "Next" } }));
    expect(runtime.getState("instance-1")).toMatchObject({ state: "error" });
    expect(destroys).toBe(1);
    expect(host.childNodes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1); // exactly one recovery wait
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(mounts).toBe(2); // not doubled by the destroy failure
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
    expect(destroys).toBe(2);
  });

  /** Sets up: mount gen1, spend one auto attempt via resize failure, mount gen2. */
  async function stableSetup() {
    vi.useFakeTimers();
    const frames = installFrames();
    let resizeBoom = false;
    const contexts: Ctx[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            contexts.push(ctx);
            return {
              resize() {
                if (resizeBoom) throw new Error("resize boom");
              },
            };
          },
        }),
    });
    const host = document.createElement("div");
    const triggerResizeFailure = (width: number, locale = "ru-RU") => {
      resizeBoom = true;
      runtime.upsert(input({ host, locale, size: { width, height: 200 } }));
      frames.runFrames();
      resizeBoom = false;
      expect(runtime.getState("instance-1")?.state).toBe("error");
    };
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    vi.advanceTimersByTime(1_000);
    triggerResizeFailure(500);
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("active");
    expect(contexts).toHaveLength(2); // one auto attempt spent
    return { runtime, contexts, triggerResizeFailure, host };
  }

  it("599999ms of active time does not restore the budget; short generations do not sum", async () => {
    const { runtime, contexts, triggerResizeFailure } = await stableSetup();
    vi.advanceTimersByTime(599_999);
    triggerResizeFailure(600);
    // Budget still has the first attempt spent: next wait is 30s, not 5s.
    vi.advanceTimersByTime(29_999);
    await flush();
    expect(contexts).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(contexts).toHaveLength(3);

    // Another 400s generation: 400k + (previous ~600k) must not sum into a reset.
    vi.advanceTimersByTime(400_000);
    triggerResizeFailure(700);
    vi.advanceTimersByTime(119_999);
    await flush();
    expect(contexts).toHaveLength(3);
    vi.advanceTimersByTime(1);
    await flush();
    expect(contexts).toHaveLength(4);
    runtime.destroy();
  });

  it("exactly 600000ms of continuous active time restores the full budget", async () => {
    const { runtime, contexts, triggerResizeFailure } = await stableSetup();
    vi.advanceTimersByTime(600_000);
    triggerResizeFailure(600);
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(contexts).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(contexts).toHaveLength(3);
    runtime.destroy();
  });

  it.each([
    [599_999, 30_000],
    [600_000, 5_000],
  ] as const)(
    "preserves the budget earned over %i ms across a clean remount",
    async (elapsed, delay) => {
      const { runtime, contexts, triggerResizeFailure, host } = await stableSetup();
      vi.advanceTimersByTime(elapsed);
      // No update method: a locale change recreates this same instance.
      runtime.upsert(input({ host, locale: "fr-FR" }));
      await flush();
      expect(contexts).toHaveLength(3);
      triggerResizeFailure(600, "fr-FR");
      vi.advanceTimersByTime(delay - 1);
      await flush();
      expect(contexts).toHaveLength(3);
      vi.advanceTimersByTime(1);
      await flush();
      expect(contexts).toHaveLength(4);
      runtime.destroy();
    },
  );

  it("changed own settings reset the budget immediately, even after exhaustion", async () => {
    vi.useFakeTimers();
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    for (const wait of [5_000, 30_000, 120_000]) {
      vi.advanceTimersByTime(wait);
      await flush();
    }
    expect(calls.n).toBe(4);
    // Equivalent resolved settings (explicit defaults) do not reset anything.
    runtime.upsert(input({ host, settings: { label: "One", showSeconds: false, opacity: 1 } }));
    await flush();
    expect(calls.n).toBe(4);
    runtime.upsert(input({ host, settings: { label: "One", unknownFuture: 1 } as never }));
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(calls.n).toBe(4);
    expect(vi.getTimerCount()).toBe(0);

    // A real settings change starts at once and re-arms the 5s first delay.
    runtime.upsert(input({ host, settings: { label: "Two" } }));
    await flush();
    expect(calls.n).toBe(5);
    expect(runtime.getState("instance-1")?.state).toBe("error");
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(calls.n).toBe(5);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(6);
    runtime.destroy();
  });

  it("a failing update on new settings uses the freshly reset budget", async () => {
    vi.useFakeTimers();
    const frames = installFrames();
    let resizeBoom = false;
    let updateBoom = false;
    const contexts: Ctx[] = [];
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            contexts.push(ctx);
            return {
              update() {
                if (updateBoom) throw new Error("update boom");
              },
              resize() {
                if (resizeBoom) throw new Error("resize boom");
              },
            };
          },
        }),
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    // Spend one attempt via a size-only failure (no budget reset).
    resizeBoom = true;
    runtime.upsert(input({ host, size: { width: 500, height: 200 } }));
    frames.runFrames();
    resizeBoom = false;
    vi.advanceTimersByTime(5_000);
    await flush();
    expect(contexts).toHaveLength(2); // autoAttemptsUsed = 1

    // New settings: update throws. Reset happens before the call, so the
    // next wait is 5s (first delay), not 30s.
    updateBoom = true;
    runtime.upsert(input({ host, settings: { label: "New" }, size: { width: 500, height: 200 } }));
    expect(runtime.getState("instance-1")?.state).toBe("error");
    updateBoom = false;
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(contexts).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(contexts).toHaveLength(3);
    runtime.destroy();
  });

  it("size/locale-only changes start immediately without spending or resetting the budget", async () => {
    vi.useFakeTimers();
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(calls.n).toBe(1);
    vi.advanceTimersByTime(5_000); // auto attempt 1 starts and fails
    await flush();
    expect(calls.n).toBe(2);
    // Locale-only change: immediate start (not an automatic attempt); the
    // next scheduled wait stays 30s because one attempt remains spent.
    runtime.upsert(input({ host, locale: "en-US" }));
    await flush();
    expect(calls.n).toBe(3);
    vi.advanceTimersByTime(29_999);
    await flush();
    expect(calls.n).toBe(3);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(4);
    // Size-only change after that is likewise immediate and uncounted; the
    // following wait is the third delay, 120s.
    runtime.upsert(input({ host, locale: "en-US", size: { width: 999, height: 200 } }));
    await flush();
    expect(calls.n).toBe(5);
    vi.advanceTimersByTime(119_999);
    await flush();
    expect(calls.n).toBe(5);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(6);
    runtime.destroy();
  });

  it("a settings change during loading resets the budget at once", async () => {
    vi.useFakeTimers();
    const gates: Deferred<LoadedWidget>[] = [];
    let calls = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("first load fails"));
        const gate = deferred<LoadedWidget>();
        gates.push(gate);
        return gate.promise;
      },
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    vi.advanceTimersByTime(5_000); // auto attempt 1 starts loading (spent)
    expect(calls).toBe(2);
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    // New settings while loading: latest input wins and budget resets.
    runtime.upsert(input({ host, settings: { label: "DuringLoad" } }));
    (gates[0] as Deferred<LoadedWidget>).reject(new Error("second load fails"));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    // Reset budget => first delay 5s again (loader call 1 rejects too).
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(calls).toBe(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls).toBe(3);
    runtime.destroy();
  });

  it("unavailable branches and health signals never schedule automatic starts", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) =>
        type === "miroli.clock" ? async () => loaded(recordingDefinition(events)) : undefined,
    });
    const host = document.createElement("div");
    runtime.upsert(input({ instanceId: "unknown", type: "miroli.nope", host }));
    runtime.upsert(input({ instanceId: "no-loader", type: "miroli.scaled", host }));
    runtime.upsert(input({ instanceId: "version", settingsVersion: 99, host }));
    runtime.upsert(input({ instanceId: "invalid", settings: { opacity: 42 }, host }));
    for (const id of ["unknown", "no-loader", "version", "invalid"]) {
      expect(runtime.getState(id)?.state).toBe("unavailable");
    }
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(events.contexts).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    // Health alone never restarts a running instance.
    runtime.upsert(input({ host }));
    await flush();
    const ctx = events.contexts[0] as unknown as Ctx;
    ctx.health.setWarning("data-stale");
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active", health: "warning" });
    ctx.health.setError("service-unavailable");
    expect(runtime.getState("instance-1")).toMatchObject({ state: "active", health: "error" });
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(events.contexts).toHaveLength(1);
    expect(events.destroys).toBe(0);
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
  });

  it("error -> unavailable cancels the wait; a corrected input restarts normally", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    let loads = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        loads += 1;
        return loads === 1
          ? Promise.reject(new Error("first fails"))
          : Promise.resolve(loaded(recordingDefinition(events)));
      },
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    expect(runtime.getState("instance-1")?.state).toBe("error");
    expect(vi.getTimerCount()).toBe(1);
    runtime.upsert(input({ host, settings: { opacity: 42 } }));
    expect(runtime.getState("instance-1")?.state).toBe("unavailable");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(loads).toBe(1);
    runtime.upsert(input({ host }));
    await flush();
    expect(loads).toBe(2);
    expect(runtime.getState("instance-1")?.state).toBe("active");
    runtime.destroy();
  });

  it("remove, destroy and replacement cancel the wait; re-show starts a fresh record", async () => {
    vi.useFakeTimers();
    // remove during the wait, then show the same UUID again.
    const a = { n: 0 };
    const ra = rejectingRuntime(a);
    const hostA = document.createElement("div");
    ra.upsert(input({ host: hostA }));
    await flush();
    ra.remove("instance-1");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(a.n).toBe(1);
    expect(ra.getState("instance-1")).toBeUndefined();
    expect(hostA.childNodes).toHaveLength(0);
    ra.upsert(input({ host: hostA }));
    await flush();
    expect(a.n).toBe(2); // fresh record, immediate first start
    expect(ra.getState("instance-1")?.state).toBe("error");
    ra.destroy();
    expect(vi.getTimerCount()).toBe(0);

    // destroy() during the wait leaves no timers behind.
    const b = { n: 0 };
    const rb = rejectingRuntime(b);
    rb.upsert(input({}));
    await flush();
    rb.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(b.n).toBe(1);
    rb.upsert(input({}));
    await flush();
    expect(b.n).toBe(1);

    // Replacement by changed settings cancels the old wait (no double fire),
    // and a type change does not inherit the old type's timer.
    const c = { n: 0 };
    const rc = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: (type) => () => {
        c.n += 1;
        return type === "miroli.clock"
          ? Promise.reject(new Error("clock fails"))
          : Promise.resolve(
              loaded({
                mount() {
                  return {};
                },
              }),
            );
      },
    });
    const hostC = document.createElement("div");
    rc.upsert(input({ host: hostC }));
    await flush();
    expect(c.n).toBe(1);
    rc.upsert(input({ host: hostC, type: "miroli.scaled" }));
    await flush();
    expect(c.n).toBe(2);
    expect(rc.getState("instance-1")?.state).toBe("active");
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(c.n).toBe(2);
    rc.destroy();
  });

  it("a stale timer callback invoked manually cannot start an instance or cancel the newer wait", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    const stale = setTimeoutSpy.mock.calls.find(([, delay]) => delay === 5_000)?.[0] as
      TimerHandler | undefined;
    expect(typeof stale).toBe("function");

    // Size change replaces the wait immediately (new start, new wait).
    runtime.upsert(input({ host, size: { width: 999, height: 200 } }));
    await flush();
    expect(calls.n).toBe(2);
    (stale as () => void)(); // forced invocation after clearTimeout
    await flush();
    expect(calls.n).toBe(2);
    expect(runtime.getState("instance-1")?.state).toBe("error");
    // The newer wait is intact and fires exactly once at its deadline.
    vi.advanceTimersByTime(4_999);
    await flush();
    expect(calls.n).toBe(2);
    vi.advanceTimersByTime(1);
    await flush();
    expect(calls.n).toBe(3);
    setTimeoutSpy.mockRestore();
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a late loader settlement after removal during a retry does not resurrect the instance", async () => {
    vi.useFakeTimers();
    const events = {
      contexts: [] as Ctx[],
      updates: [] as Ctx[],
      resizes: [] as WidgetSize[],
      destroys: 0,
    };
    const gate = deferred<LoadedWidget>();
    let loads = 0;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => () => {
        loads += 1;
        return loads === 1 ? Promise.reject(new Error("first fails")) : gate.promise;
      },
    });
    const host = document.createElement("div");
    runtime.upsert(input({ host }));
    await flush();
    vi.advanceTimersByTime(5_000);
    expect(runtime.getState("instance-1")?.state).toBe("loading");
    runtime.remove("instance-1");
    gate.resolve(loaded(recordingDefinition(events)));
    await flush();
    expect(events.contexts).toHaveLength(0);
    expect(host.childNodes).toHaveLength(0);
    expect(runtime.getState("instance-1")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    runtime.destroy();
  });

  it("re-entrant upsert from destroy during failure teardown wins over the scheduled retry", async () => {
    vi.useFakeTimers();
    const labels: string[] = [];
    let replaced = false;
    const runtime = createWidgetRuntime({
      registry: makeRegistry(),
      getLoader: () => async () =>
        loaded({
          mount(ctx) {
            labels.push(ctx.settings.label);
            return {
              update() {
                throw new Error("update boom");
              },
              destroy() {
                if (!replaced) {
                  replaced = true;
                  runtime.upsert(input({ settings: { label: "Replacement" } }));
                }
              },
            };
          },
        }),
    });
    runtime.upsert(input({ settings: { label: "First" } }));
    await flush();
    runtime.upsert(input({ settings: { label: "Second" } }));
    await flush();
    expect(labels).toEqual(["First", "Replacement"]);
    expect(runtime.getState("instance-1")?.state).toBe("active");
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(labels).toEqual(["First", "Replacement"]); // no stray retry fired
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("100 fail/remove cycles leave no timers, frames or DOM behind", async () => {
    vi.useFakeTimers();
    const frames = installFrames();
    const calls = { n: 0 };
    const runtime = rejectingRuntime(calls);
    const host = document.createElement("div");
    document.body.append(host);
    for (let i = 0; i < 100; i += 1) {
      runtime.upsert(input({ host }));
      await flush();
      expect(runtime.getState("instance-1")?.state).toBe("error");
      runtime.remove("instance-1");
      expect(runtime.getState("instance-1")).toBeUndefined();
    }
    expect(calls.n).toBe(100);
    vi.advanceTimersByTime(100_000_000);
    await flush();
    expect(calls.n).toBe(100);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.pending()).toBe(0);
    expect(host.childNodes).toHaveLength(0);
    runtime.destroy();
  });
});
