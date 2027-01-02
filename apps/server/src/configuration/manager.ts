import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MiroliConfiguration } from "@miroli/shared";
import type { ConfigurationValidationIssue } from "./errors.js";
import {
  loadConfiguration,
  type ConfigurationLoadReady,
  type ConfigurationLoadRecovery,
  type LoadConfigurationOptions,
} from "./loader.js";
import { parseConfiguration } from "./parse.js";
import type {
  ConfigurationStorage,
  ConfigurationReadResult,
  ConfigurationWriteResult,
} from "./storage.js";

export interface ConfigurationVersion {
  generationId: string;
  revision: number;
}
export interface SaveRequest {
  expected: ConfigurationVersion;
  candidate: unknown;
  /**
   * Optional synchronous authorization re-check, invoked inside the
   * manager queue with the still-current configuration immediately
   * before the write (MC-004A). Returning false rejects the save as
   * `forbidden` without touching storage; this closes the race between
   * a transport-level permission check and a concurrent revocation.
   */
  authorize?: ((current: MiroliConfiguration) => boolean) | undefined;
}
export interface ReadySnapshot {
  status: "ready";
  configuration: MiroliConfiguration;
  version: ConfigurationVersion;
  lastLoad: Omit<ConfigurationLoadReady<MiroliConfiguration>, "configuration" | "status">;
}
type Failure<S extends "commit-uncertain" | "not-committed"> = Pick<
  Extract<ConfigurationWriteResult, { status: S }>,
  "stage" | "role"
>;
type Uncertainty = {
  cause: Failure<"commit-uncertain"> | "replace-threw";
  primary: ConfigurationReadResult["status"];
  backup: ConfigurationReadResult["status"];
  match: "previous" | "candidate" | "other" | "unavailable";
};
export type ManagerLoadResult =
  ReadySnapshot | ConfigurationLoadRecovery | { status: "recovery"; code: "load-failed" };
export type ConfigurationSnapshot =
  | { status: "uninitialized" }
  | ManagerLoadResult
  | { status: "recovery"; code: "commit-uncertain"; diagnostic?: Uncertainty };
type Invalid = { status: "invalid"; issues: Pick<ConfigurationValidationIssue, "code" | "path">[] };
export type SaveResult =
  | { status: "saved" | "unchanged"; snapshot: ReadySnapshot }
  | { status: "conflict"; current: ConfigurationVersion }
  | Invalid
  | { status: "not-ready" | "write-blocked" | "revision-overflow" | "busy" | "forbidden" }
  | ({ status: "not-committed" } & Failure<"not-committed">)
  | { status: "commit-uncertain"; diagnostic: Uncertainty };

type Prepared =
  | {
      status: "valid";
      expected: ConfigurationVersion;
      candidate: MiroliConfiguration;
      authorize?: ((current: MiroliConfiguration) => boolean) | undefined;
    }
  | Invalid;
function prepare(request: SaveRequest): Prepared {
  try {
    const expected = request.expected;
    if (!expected || typeof expected !== "object" || Array.isArray(expected))
      return { status: "invalid", issues: [{ code: "invalid_type", path: "expected" }] };
    const { generationId, revision } = expected;
    if (
      typeof generationId !== "string" ||
      !generationId.trim() ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return { status: "invalid", issues: [{ code: "invalid_value", path: "expected" }] };
    const parsed = parseConfiguration(request.candidate);
    if (!parsed.success)
      return {
        status: "invalid",
        issues: parsed.issues.map(({ code, path }) => ({
          code,
          // Settings keys and unknown property names can themselves contain private data.
          path: code === "unknown_field" ? "$" : path.replace(/\.settings\b[^]*/, ".settings"),
        })),
      };
    if (parsed.value.revision !== revision)
      return { status: "invalid", issues: [{ code: "invalid_value", path: "revision" }] };
    const authorize = request.authorize;
    return {
      status: "valid",
      expected: { generationId, revision },
      candidate: parsed.value,
      ...(typeof authorize === "function" ? { authorize } : {}),
    };
  } catch {
    return { status: "invalid", issues: [{ code: "invalid_value", path: "$" }] };
  }
}

async function observe(read: () => Promise<ConfigurationReadResult>) {
  try {
    return await read();
  } catch {
    return { status: "error" as const };
  }
}

type Listener = (version: ConfigurationVersion) => void;
type StateChangeListener = () => void;
export class ConfigurationManager {
  #state: ConfigurationSnapshot = { status: "uninitialized" };
  #tail = Promise.resolve();
  readonly #listeners = new Set<Listener>();
  readonly #stateChangeListeners = new Set<StateChangeListener>();
  readonly #storage: ConfigurationStorage;
  constructor(storage: ConfigurationStorage) {
    this.#storage = storage;
  }

  /** Data directory of the underlying storage (internal wiring, MC-003I2). */
  get dataDirectory(): string {
    return this.#storage.directory;
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  getSnapshot(): ConfigurationSnapshot {
    return structuredClone(this.#state);
  }

  /**
   * Internal notification (MC-003G2): fired synchronously inside the
   * sequential operation right after `#state` has been replaced, so an
   * observer can read the new state via `getSnapshot()`. The listener
   * receives no references to internal objects. Unlike `subscribe()`,
   * which keeps its saved-only semantics, this channel also covers
   * completed loads and the first transition into `commit-uncertain`
   * recovery (before diagnostic reads). Observer failures — including
   * rejected promises — are isolated.
   */
  subscribeStateChange(listener: StateChangeListener): () => void {
    this.#stateChangeListeners.add(listener);
    return () => {
      this.#stateChangeListeners.delete(listener);
    };
  }

  #notifyStateChange(): void {
    for (const listener of [...this.#stateChangeListeners]) {
      try {
        void Promise.resolve(listener()).catch(() => undefined);
      } catch {
        /* An observer cannot undo a state transition. */
      }
    }
  }

  load(
    options: Pick<
      LoadConfigurationOptions,
      "allowInitialization" | "createDefaultConfiguration"
    > = {},
  ): Promise<ManagerLoadResult> {
    // Reserve the position before any option getter can enqueue a save.
    let captured: typeof options | undefined;
    const pending = this.#enqueue(async (): Promise<ManagerLoadResult> => {
      if (!captured) {
        this.#state = { status: "recovery", code: "load-failed" };
        this.#notifyStateChange();
        return structuredClone(this.#state);
      }
      try {
        const result = await loadConfiguration(this.#storage, captured);
        if (result.status === "recovery") {
          this.#state = result;
        } else {
          const { configuration, status, ...lastLoad } = result;
          this.#state = {
            status,
            configuration,
            lastLoad,
            version: { generationId: randomUUID(), revision: configuration.revision },
          };
        }
        this.#notifyStateChange();
        return structuredClone(this.#state);
      } catch {
        this.#state = { status: "recovery", code: "load-failed" };
        this.#notifyStateChange();
        return structuredClone(this.#state);
      }
    });
    try {
      const { allowInitialization, createDefaultConfiguration } = options;
      captured = { allowInitialization, createDefaultConfiguration };
    } catch {
      // The queued operation invalidates the previous generation in order.
      captured = undefined;
    }
    return pending;
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  save(request: SaveRequest): Promise<SaveResult> {
    // Reserve the queue position even if a getter makes a reentrant call.
    const result = this.#enqueue(() => this.#save(input));
    const input = prepare(request);
    return result;
  }
  async #save(input: Prepared): Promise<SaveResult> {
    const state = this.#state;
    if (state.status !== "ready") return { status: "not-ready" };
    if (state.lastLoad.writeObstacles.length) return { status: "write-blocked" };
    if (input.status === "invalid") return input;
    const { generationId, revision } = state.version;
    if (input.expected.generationId !== generationId || input.expected.revision !== revision)
      return { status: "conflict", current: { ...state.version } };
    if (isDeepStrictEqual(input.candidate, state.configuration))
      return { status: "unchanged", snapshot: structuredClone(state) };
    if (revision === Number.MAX_SAFE_INTEGER) return { status: "revision-overflow" };
    if (input.authorize !== undefined) {
      let allowed: boolean;
      try {
        allowed = input.authorize(structuredClone(state.configuration)) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) return { status: "forbidden" };
    }
    const next = { ...input.candidate, revision: revision + 1 };
    let written: ConfigurationWriteResult;
    try {
      written = await this.#storage.replace(next);
    } catch {
      return this.#uncertain(state.configuration, next, "replace-threw");
    }
    switch (written.status) {
      case "busy":
        return { status: "busy" };
      case "not-committed":
        return { status: written.status, stage: written.stage, role: written.role };
      case "commit-uncertain":
        return this.#uncertain(state.configuration, next, {
          stage: written.stage,
          role: written.role,
        });
      case "saved": {
        const version = { generationId, revision: written.value.revision };
        this.#state = { ...state, configuration: structuredClone(written.value), version };
        for (const listener of [...this.#listeners]) {
          try {
            void Promise.resolve(listener({ ...version })).catch(() => undefined);
          } catch {
            /* An observer cannot undo a confirmed publication. */
          }
        }
        this.#notifyStateChange();
        return { status: "saved", snapshot: structuredClone(this.#state) };
      }
    }
  }

  async #uncertain(
    previous: MiroliConfiguration,
    next: MiroliConfiguration,
    cause: Uncertainty["cause"],
  ): Promise<SaveResult> {
    // Visibility after rename does not establish durability. Only load may unblock writes.
    this.#state = { status: "recovery", code: "commit-uncertain" };
    // Notify at this first transition, before diagnostic reads; enriching
    // the diagnostic below intentionally does not notify again.
    this.#notifyStateChange();
    const primary = await observe(() => this.#storage.readPrimary());
    const backup = await observe(() => this.#storage.readBackup());
    const diagnostic: Uncertainty = {
      cause,
      primary: primary.status,
      backup: backup.status,
      match: "unavailable",
    };
    if (primary.status === "ok") {
      diagnostic.match = isDeepStrictEqual(primary.value, previous)
        ? "previous"
        : isDeepStrictEqual(primary.value, next)
          ? "candidate"
          : "other";
    }
    this.#state = { status: "recovery", code: "commit-uncertain", diagnostic };
    return { status: "commit-uncertain", diagnostic: structuredClone(diagnostic) };
  }
}
