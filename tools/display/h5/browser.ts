/**
 * MC-003H5 test-only Display entry (never shipped: buildApp serves the
 * production `apps/display/dist` bundle; this entry is compiled by Vite
 * into a temp directory by the Node H5 runner and served through a
 * Playwright route on the test page only).
 *
 * It uses the real `mountDisplay`, sync client, Placement and Runtime.
 * Only the widget *definition* behind the existing
 * `placementDependencies.runtimeDependencies.getLoader` seam is replaced:
 * for the real `miroli.clock` type (real manifest, real demo settings) the
 * loader returns a controllable definition whose mount/destroy/tick/health
 * behaviour the Node runner drives per instance, and only in this page.
 * Outgoing socket traffic passes through a wrapper around the real socket
 * created by `syncOptions.createSocket` so single messages can be dropped
 * or held; everything else is untouched. The automatic-recovery timer of
 * the Runtime is identified by its stack at call time and, only when the
 * runner arms it, fired early — the requested (product) delay is recorded.
 */
import { io, type Socket } from "socket.io-client";
import { SOCKET_EVENTS } from "@miroli/shared";
import { mountDisplay } from "../../../apps/display/src/displayApp";
import type {
  DisplaySyncSocketLike,
  DisplaySyncSocketOptions,
} from "../../../apps/display/src/sync/displaySyncClient";
import type { WidgetContext, WidgetDefinition } from "../../../apps/display/src/runtime/contracts";
import "../../../apps/display/src/style.css";

interface GenRecord {
  gen: number;
  ticks: number;
  destroyed: boolean;
  signalAbortedAtDestroy: boolean | null;
}
interface InstanceRecord {
  mountAttempts: number;
  mounts: number;
  destroys: number;
  failRemaining: number; // >0 finite count, -1 = always fail
  health: WidgetContext<never>["health"] | null;
  gens: GenRecord[];
}
interface HeldMessage {
  socket: Socket;
  event: string;
  payload: unknown;
}
interface Gate {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}

const instances = new Map<string, InstanceRecord>();
const recoveryDelays: number[] = [];
let offers = 0;
let resyncs = 0;
let loadCalls = 0;
let loadGate: Gate | null = null;
let accelerateMode: "off" | "step" | "full" = "off";
let dropNextChanged = false;
let holdNextSnapshot = false;
let holdConfirm = false;
const droppedChangedSequences: number[] = [];
const heldSnapshots: HeldMessage[] = [];
const heldConfirms: HeldMessage[] = [];
const seenChangedSequences: number[] = [];

function record(id: string): InstanceRecord {
  let rec = instances.get(id);
  if (rec === undefined) {
    rec = { mountAttempts: 0, mounts: 0, destroys: 0, failRemaining: 0, health: null, gens: [] };
    instances.set(id, rec);
  }
  return rec;
}

// Targeted recovery-timer control: only a setTimeout whose call stack runs
// through the Runtime recovery scheduler is ever shortened, and only when
// armed. The product delay is recorded before shortening.
const globalScope = globalThis as unknown as {
  setTimeout: (cb: (...a: never[]) => void, ms?: number, ...a: unknown[]) => number;
};
const realSetTimeout = globalScope.setTimeout.bind(globalThis) as (
  cb: (...a: never[]) => void,
  ms?: number,
  ...a: unknown[]
) => number;
globalScope.setTimeout = ((cb: (...a: never[]) => void, ms?: number, ...rest: unknown[]) => {
  const stack = new Error().stack ?? "";
  const isRecovery = stack.includes("scheduleRecovery") || stack.includes("failInstance");
  let delay = ms;
  if (isRecovery && typeof ms === "number") {
    recoveryDelays.push(ms);
    const shortened = accelerateMode === "full" || (accelerateMode === "step" && ms >= 30_000);
    if (shortened) delay = 250;
  }
  return realSetTimeout(cb, delay, ...rest);
}) as typeof globalScope.setTimeout;

const definition: WidgetDefinition<never> = {
  mount(context) {
    const rec = record(context.instanceId);
    rec.mountAttempts += 1;
    if (rec.failRemaining !== 0) {
      if (rec.failRemaining > 0) rec.failRemaining -= 1;
      throw new Error("h5 controlled mount failure");
    }
    rec.mounts += 1;
    const gen = rec.gens.length + 1;
    const genRecord: GenRecord = { gen, ticks: 0, destroyed: false, signalAbortedAtDestroy: null };
    rec.gens.push(genRecord);
    rec.health = context.health;
    const el = context.container.ownerDocument.createElement("div");
    el.className = "h5-widget";
    el.dataset.h5Instance = context.instanceId;
    el.dataset.h5Gen = String(gen);
    el.textContent = `h5 g${gen} t0`;
    context.container.replaceChildren(el);
    context.timers.setInterval(() => {
      genRecord.ticks += 1;
      el.textContent = `h5 g${gen} t${genRecord.ticks}`;
    }, 200);
    return {
      destroy() {
        genRecord.destroyed = true;
        genRecord.signalAbortedAtDestroy = context.signal.aborted;
        rec.destroys += 1;
        if (rec.health === context.health) rec.health = null;
      },
    };
  },
};

async function h5Loader(): Promise<{ definition: WidgetDefinition<never>; css: undefined }> {
  loadCalls += 1;
  if (loadGate !== null) await loadGate.promise;
  return { definition, css: undefined };
}

function createSocket(options: DisplaySyncSocketOptions): DisplaySyncSocketLike {
  const socket: Socket = io(options.url, {
    forceNew: true,
    path: options.path,
    query: options.query,
    transports: options.transports,
    autoConnect: false,
    reconnection: false,
  });
  socket.on(SOCKET_EVENTS.displayRestartOffer, () => {
    offers++;
  });
  socket.on(SOCKET_EVENTS.displayDiagnosticsResync, () => {
    resyncs++;
  });
  const originalEmit = socket.emit.bind(socket) as (event: string, payload?: unknown) => Socket;
  const wrapped = ((event: string, payload?: unknown): Socket => {
    const body = payload as { diagnosticsSequence?: unknown } | undefined;
    if (event === SOCKET_EVENTS.displayDiagnosticsChanged) {
      if (typeof body?.diagnosticsSequence === "number")
        seenChangedSequences.push(body.diagnosticsSequence);
      if (dropNextChanged) {
        dropNextChanged = false;
        if (typeof body?.diagnosticsSequence === "number")
          droppedChangedSequences.push(body.diagnosticsSequence);
        return socket; // exactly this one message is lost
      }
    }
    if (event === SOCKET_EVENTS.displayDiagnosticsSnapshot && holdNextSnapshot) {
      holdNextSnapshot = false;
      heldSnapshots.push({ socket, event, payload });
      return socket;
    }
    if (event === SOCKET_EVENTS.displayRestartConfirm && holdConfirm) {
      holdConfirm = false;
      heldConfirms.push({ socket, event, payload });
      return socket;
    }
    return originalEmit(event, payload);
  }) as Socket["emit"];
  socket.emit = wrapped;
  return socket as unknown as DisplaySyncSocketLike;
}

function releaseHeld(held: HeldMessage[]): number {
  const items = held.splice(0, held.length);
  for (const item of items) {
    (item.socket.emit as unknown as (e: string, p?: unknown) => void)(item.event, item.payload);
  }
  return items.length;
}

const control = {
  ready: true,
  state() {
    return {
      offers,
      resyncs,
      loadCalls,
      recoveryDelays: [...recoveryDelays],
      droppedChangedSequences: [...droppedChangedSequences],
      seenChangedSequences: [...seenChangedSequences],
      heldSnapshots: heldSnapshots.length,
      heldConfirms: heldConfirms.length,
      instances: Object.fromEntries(
        [...instances.entries()].map(([id, rec]) => [
          id,
          {
            mountAttempts: rec.mountAttempts,
            mounts: rec.mounts,
            destroys: rec.destroys,
            failRemaining: rec.failRemaining,
            hasHealth: rec.health !== null,
            gens: rec.gens.map((g) => ({ ...g })),
          },
        ]),
      ),
    };
  },
  /** n >= 0: fail the next n mounts of this instance; -1: fail every mount. */
  setFail(instanceId: string, n: number): void {
    record(instanceId).failRemaining = n;
  },
  holdLoad(): void {
    if (loadGate !== null) return;
    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A rejected gate nobody awaits must not become an unhandled rejection.
    promise.catch(() => undefined);
    loadGate = { promise, resolve, reject };
  },
  releaseLoad(ok: boolean): void {
    const gate = loadGate;
    loadGate = null;
    if (gate === null) return;
    if (ok) gate.resolve();
    else gate.reject(new Error("h5 controlled load failure"));
  },
  setHealth(instanceId: string, level: "ok" | "warning" | "error", code?: string): boolean {
    const rec = instances.get(instanceId);
    if (rec === undefined || rec.health === null) return false;
    if (level === "ok") rec.health.setOk();
    else if (level === "warning") rec.health.setWarning(code ?? "widget-warning");
    else rec.health.setError(code ?? "widget-error");
    return true;
  },
  setAccelerate(mode: "off" | "step" | "full"): void {
    accelerateMode = mode;
  },
  armDropNextChanged(): void {
    dropNextChanged = true;
  },
  armHoldNextSnapshot(): void {
    holdNextSnapshot = true;
  },
  releaseSnapshots(): number {
    return releaseHeld(heldSnapshots);
  },
  armHoldConfirm(): void {
    holdConfirm = true;
  },
  releaseConfirms(): number {
    // Held confirms go out through the original socket emit, bypassing the
    // wrapper (the hold flag has already been consumed).
    const items = heldConfirms.splice(0, heldConfirms.length);
    for (const item of items) item.socket.emit(item.event, item.payload);
    return items.length;
  },
  clearIntercepts(): void {
    dropNextChanged = false;
    holdNextSnapshot = false;
    holdConfirm = false;
    releaseHeld(heldSnapshots);
    const items = heldConfirms.splice(0, heldConfirms.length);
    for (const item of items) item.socket.emit(item.event, item.payload);
  },
};

(globalThis as unknown as { __h5?: unknown }).__h5 = control;

const root = document.querySelector<HTMLElement>("#app");
if (root !== null) {
  mountDisplay(root, {
    syncOptions: { createSocket },
    placementDependencies: {
      runtimeDependencies: {
        getLoader: (type: string) => (type === "miroli.clock" ? h5Loader : undefined),
      },
    },
  });
}
