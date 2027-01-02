/**
 * In-memory display state service (MC-003G2): owns the current page,
 * `streamId` and `sequence`, caches the last validated `DisplayState`
 * snapshot and publishes one event per actual payload change. It reads
 * the configuration only through `ConfigurationManager.getSnapshot()`
 * and its state-change channel; it never loads, saves or touches
 * storage. Socket.IO delivery is MC-003G3.
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseDisplayState, type DisplayState } from "@miroli/shared";
import type { ConfigurationManager, ConfigurationSnapshot } from "../configuration/index.js";
import { projectDisplayState, type DisplayStatePayload } from "./projection.js";

export type SelectPageResult = "changed" | "unchanged" | "not-found" | "not-ready";

export interface DisplayStateService {
  getSnapshot(): DisplayState;
  subscribe(listener: (state: DisplayState) => void): () => void;
  selectPage(pageId: string): SelectPageResult;
  /** Cyclically selects the next page in configuration order (MC-004A). */
  nextPage(): SelectPageResult;
  /** Cyclically selects the previous page in configuration order (MC-004A). */
  previousPage(): SelectPageResult;
  /** The retained current page UUID, if the service has resolved one. */
  getCurrentPageId(): string | undefined;
  destroy(): void;
}

type Listener = (state: DisplayState) => void;

class DisplayStateServiceImpl implements DisplayStateService {
  readonly #manager: ConfigurationManager;
  readonly #streamId = randomUUID();
  #sequence = 1;
  #cached: DisplayState;
  #cachedPayload: DisplayStatePayload;
  #currentPageId: string | undefined;
  readonly #listeners = new Map<Listener, { afterSequence: number }>();
  readonly #pending: DisplayState[] = [];
  #notifying = false;
  #destroyed = false;
  #unsubscribeManager: () => void;

  constructor(manager: ConfigurationManager) {
    this.#manager = manager;
    const snapshot = manager.getSnapshot();
    if (snapshot.status === "uninitialized") {
      throw new Error(
        "DisplayStateService requires a completed first load attempt before creation",
      );
    }
    const projection = projectDisplayState(snapshot, undefined);
    this.#currentPageId = projection.currentPageId;
    const validated = this.#validate(projection.payload, this.#sequence);
    this.#cachedPayload = validated.payload;
    this.#cached = validated.state;
    // Subscribe synchronously after the first snapshot is cached: no
    // asynchronous gap can lose a manager change.
    this.#unsubscribeManager = manager.subscribeStateChange(() => {
      this.#onManagerChange();
    });
  }

  getSnapshot(): DisplayState {
    return structuredClone(this.#cached);
  }

  subscribe(listener: Listener): () => void {
    if (this.#destroyed) return () => undefined;
    // A reentrant change can already be cached but still waiting in #pending.
    // The subscriber gets that state via getSnapshot(), never as an update.
    const registration = this.#listeners.get(listener) ?? { afterSequence: this.#cached.sequence };
    this.#listeners.set(listener, registration);
    return () => {
      if (this.#listeners.get(listener) === registration) this.#listeners.delete(listener);
    };
  }

  selectPage(pageId: string): SelectPageResult {
    if (this.#destroyed) return "not-ready";
    const snapshot = this.#manager.getSnapshot();
    if (snapshot.status !== "ready") return "not-ready";
    if (typeof pageId !== "string") return "not-found";
    const page = snapshot.configuration.pages.find((candidate) => candidate.id === pageId);
    if (page === undefined) return "not-found";
    if (page.id === this.#currentPageId) return "unchanged";
    this.#reconcile(snapshot, page.id);
    return "changed";
  }

  nextPage(): SelectPageResult {
    return this.#stepPage(1);
  }

  previousPage(): SelectPageResult {
    return this.#stepPage(-1);
  }

  getCurrentPageId(): string | undefined {
    return this.#currentPageId;
  }

  #stepPage(direction: 1 | -1): SelectPageResult {
    if (this.#destroyed) return "not-ready";
    const snapshot = this.#manager.getSnapshot();
    if (snapshot.status !== "ready") return "not-ready";
    const pages = snapshot.configuration.pages;
    const index = pages.findIndex((page) => page.id === this.#currentPageId);
    if (index < 0) {
      // Retained UUID is gone (recovery gap): the projection normally
      // already resolved the start page; without one there is no step.
      return "not-found";
    }
    const target = pages[
      (index + direction + pages.length) % pages.length
    ] as (typeof pages)[number];
    if (target.id === this.#currentPageId) return "unchanged";
    this.#reconcile(snapshot, target.id);
    return "changed";
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#unsubscribeManager();
    this.#listeners.clear();
    this.#pending.length = 0;
  }

  #onManagerChange(): void {
    if (this.#destroyed) return;
    this.#reconcile(this.#manager.getSnapshot(), this.#currentPageId);
  }

  /**
   * Uses one installed manager snapshot and publishes only when the
   * projected payload (everything except stream/sequence) actually
   * changed. Deep equality ignores object key order; a new revision
   * changes the payload even when the visible page is untouched.
   */
  #reconcile(snapshot: ConfigurationSnapshot, preferredPageId: string | undefined): void {
    if (this.#destroyed) return;
    const projection = projectDisplayState(snapshot, preferredPageId);
    this.#currentPageId = projection.currentPageId;
    if (isDeepStrictEqual(projection.payload, this.#cachedPayload)) return;
    this.#publish(projection.payload);
  }

  #publish(payload: DisplayStatePayload): void {
    if (this.#sequence >= Number.MAX_SAFE_INTEGER) return;
    this.#sequence += 1;
    const validated = this.#validate(payload, this.#sequence);
    this.#cachedPayload = validated.payload;
    this.#cached = validated.state;
    this.#pending.push(structuredClone(this.#cached));
    this.#drain();
  }

  /** Validates an assembled snapshot; the recovery fallback is always valid. */
  #validate(
    payload: DisplayStatePayload,
    sequence: number,
  ): { payload: DisplayStatePayload; state: DisplayState } {
    const parsed = parseDisplayState(this.#assemble(payload, sequence));
    if (parsed.success) {
      return { payload: structuredClone(payload), state: parsed.value };
    }
    const fallbackPayload: DisplayStatePayload = { status: "recovery" };
    const fallback = parseDisplayState(this.#assemble(fallbackPayload, sequence));
    if (!fallback.success) throw new Error("Cannot build a valid display state");
    return { payload: fallbackPayload, state: fallback.value };
  }

  #assemble(payload: DisplayStatePayload, sequence: number): DisplayState {
    if (payload.status === "recovery") {
      return { status: "recovery", streamId: this.#streamId, sequence };
    }
    return { ...payload, streamId: this.#streamId, sequence } as DisplayState;
  }

  /**
   * Delivers queued states in sequence order. A reentrant publish from
   * inside a listener only enqueues; the outer drain delivers it after
   * the current state reached every listener, preserving order.
   */
  #drain(): void {
    if (this.#notifying) return;
    this.#notifying = true;
    try {
      while (this.#pending.length > 0 && !this.#destroyed) {
        const state = this.#pending.shift() as DisplayState;
        for (const [listener, registration] of [...this.#listeners]) {
          if (this.#destroyed) break;
          if (
            this.#listeners.get(listener) !== registration ||
            state.sequence <= registration.afterSequence
          )
            continue;
          try {
            const result: unknown = listener(structuredClone(state));
            if (
              result !== null &&
              (typeof result === "object" || typeof result === "function") &&
              typeof (result as { then?: unknown }).then === "function"
            ) {
              void Promise.resolve(result as PromiseLike<unknown>).catch(() => undefined);
            }
          } catch {
            /* A failing listener blocks neither others nor the operation. */
          }
        }
      }
    } finally {
      this.#notifying = false;
    }
  }
}

export function createDisplayStateService(manager: ConfigurationManager): DisplayStateService {
  return new DisplayStateServiceImpl(manager);
}
