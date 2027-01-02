/**
 * PageController (MC-004A): the single server-side entry point for
 * switching the currently shown page. It owns no page truth of its own —
 * the current page stays in `DisplayStateService` (`selectPage` /
 * `nextPage` / `previousPage`); this controller adds the cyclic order,
 * the minimal panel view, change notification, and the auto-rotation
 * timer. Physical buttons, gestures and voice (future stages) must call
 * these same methods.
 *
 * Auto-rotation semantics (documented in docs/editor-architecture.md):
 * - disabled by default (`pageRotation.enabled: false`);
 * - interval per page override, else the global interval;
 * - pages with `autoRotation.enabled: false` never participate, but a
 *   manually selected excluded page stays until the global interval
 *   elapses, then rotation continues at the next participating page;
 * - fewer than two participating pages means no timer at all;
 * - any manual switch (and any recompute) restarts the countdown;
 * - exactly one timer exists; a generation counter makes stale
 *   callbacks inert after any reschedule, suspension or destruction;
 * - no timer runs during configuration recovery.
 */

import type { PageCurrentView } from "@miroli/shared";
import type { ConfigurationManager } from "../configuration/index.js";
import type { DisplayStateService, SelectPageResult } from "./service.js";

export type { SelectPageResult };

export interface PageControllerOptions {
  /** Timer factories; injectable for deterministic tests. */
  setTimer?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  clearTimer?: ((handle: unknown) => void) | undefined;
}

export interface PageController {
  /** Minimal page view, or undefined while no ready configuration exists. */
  getView(): PageCurrentView | undefined;
  next(): SelectPageResult;
  previous(): SelectPageResult;
  select(pageId: string): SelectPageResult;
  /** Pauses the auto-rotation countdown (future preview, MC-004E). */
  suspendAutoRotation(): void;
  /** Resumes the countdown with a fresh full interval. */
  resumeAutoRotation(): void;
  /**
   * Subscribes to minimal-view changes (current page, page list, start
   * page or rotation settings). Fires only on actual view changes.
   */
  subscribe(listener: (view: PageCurrentView) => void): () => void;
  destroy(): void;
}

type Listener = (view: PageCurrentView) => void;

class PageControllerImpl implements PageController {
  readonly #manager: ConfigurationManager;
  readonly #display: DisplayStateService;
  readonly #setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #listeners = new Set<Listener>();
  #timer: unknown;
  #hasTimer = false;
  #generation = 0;
  #suspended = false;
  #destroyed = false;
  #lastViewJson: string | undefined;
  readonly #unsubscribeManager: () => void;
  readonly #unsubscribeDisplay: () => void;

  constructor(
    manager: ConfigurationManager,
    display: DisplayStateService,
    options: PageControllerOptions = {},
  ) {
    this.#manager = manager;
    this.#display = display;
    this.#setTimer =
      options.setTimer ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      });
    this.#clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#unsubscribeManager = manager.subscribeStateChange(() => this.#recompute());
    this.#unsubscribeDisplay = display.subscribe(() => this.#recompute());
    this.#recompute();
  }

  getView(): PageCurrentView | undefined {
    if (this.#destroyed) return undefined;
    const snapshot = this.#manager.getSnapshot();
    if (snapshot.status !== "ready") return undefined;
    const currentPageId = this.#display.getCurrentPageId();
    const { configuration } = snapshot;
    if (
      currentPageId === undefined ||
      !configuration.pages.some((page) => page.id === currentPageId)
    ) {
      return undefined;
    }
    return {
      currentPageId,
      startPageId: configuration.activePageId,
      pages: configuration.pages.map((page) => ({ id: page.id, name: page.name })),
      pageRotation: { ...configuration.pageRotation },
    };
  }

  next(): SelectPageResult {
    const result = this.#display.nextPage();
    if (result === "changed" || result === "unchanged") this.#afterManualSwitch();
    return result;
  }

  previous(): SelectPageResult {
    const result = this.#display.previousPage();
    if (result === "changed" || result === "unchanged") this.#afterManualSwitch();
    return result;
  }

  select(pageId: string): SelectPageResult {
    const result = this.#display.selectPage(pageId);
    if (result === "changed" || result === "unchanged") this.#afterManualSwitch();
    return result;
  }

  suspendAutoRotation(): void {
    if (this.#destroyed || this.#suspended) return;
    this.#suspended = true;
    this.#clearPending();
  }

  resumeAutoRotation(): void {
    if (this.#destroyed || !this.#suspended) return;
    this.#suspended = false;
    this.#schedule();
  }

  subscribe(listener: Listener): () => void {
    if (this.#destroyed) return () => undefined;
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#generation += 1;
    this.#clearPending();
    this.#unsubscribeManager();
    this.#unsubscribeDisplay();
    this.#listeners.clear();
  }

  #afterManualSwitch(): void {
    // A manual switch restarts the countdown even when the visible page
    // did not change (re-selecting the current page).
    this.#schedule();
    this.#notifyIfChanged();
  }

  #recompute(): void {
    if (this.#destroyed) return;
    this.#schedule();
    this.#notifyIfChanged();
  }

  #notifyIfChanged(): void {
    const view = this.getView();
    const json = view === undefined ? undefined : JSON.stringify(view);
    if (json === this.#lastViewJson) return;
    this.#lastViewJson = json;
    if (view === undefined) return;
    for (const listener of [...this.#listeners]) {
      try {
        listener(structuredClone(view));
      } catch {
        /* A failing listener blocks neither others nor the switch. */
      }
    }
  }

  #clearPending(): void {
    this.#generation += 1;
    if (!this.#hasTimer) return;
    this.#hasTimer = false;
    try {
      this.#clearTimer(this.#timer);
    } catch {
      /* Generation guard still neutralizes the callback. */
    }
    this.#timer = undefined;
  }

  #schedule(): void {
    if (this.#destroyed) return;
    this.#clearPending();
    if (this.#suspended) return;
    const plan = this.#planNext();
    if (plan === undefined) return;
    const generation = this.#generation;
    this.#hasTimer = true;
    this.#timer = this.#setTimer(() => {
      if (this.#destroyed || this.#suspended || generation !== this.#generation) return;
      this.#hasTimer = false;
      this.#timer = undefined;
      // Route through the same display-service switch as manual control,
      // then recompute from the new current page. The display
      // subscription also fires, which would reschedule again — clear
      // first so exactly one timer survives either path.
      this.#display.selectPage(plan.targetPageId);
      this.#schedule();
      this.#notifyIfChanged();
    }, plan.delayMs);
  }

  /**
   * Computes the next automatic switch, or undefined when rotation must
   * not run: suspended/destroyed/recovery handled by the caller, global
   * switch off, fewer than two participating pages, or no resolvable
   * current page.
   */
  #planNext(): { targetPageId: string; delayMs: number } | undefined {
    const snapshot = this.#manager.getSnapshot();
    if (snapshot.status !== "ready") return undefined;
    const { configuration } = snapshot;
    if (!configuration.pageRotation.enabled) return undefined;
    const currentPageId = this.#display.getCurrentPageId();
    const pages = configuration.pages;
    const currentIndex = pages.findIndex((page) => page.id === currentPageId);
    if (currentIndex < 0) return undefined;
    const participating = pages.filter((page) => page.autoRotation.enabled);
    if (participating.length < 2) return undefined;
    // Next participating page after the current one, cyclically. When
    // the current page itself is excluded (manual selection), this same
    // scan continues from it — with the global interval below.
    let target: (typeof pages)[number] | undefined;
    for (let step = 1; step <= pages.length; step++) {
      const candidate = pages[(currentIndex + step) % pages.length] as (typeof pages)[number];
      if (candidate.autoRotation.enabled) {
        target = candidate;
        break;
      }
    }
    if (target === undefined) return undefined;
    const current = pages[currentIndex] as (typeof pages)[number];
    const intervalSeconds = current.autoRotation.enabled
      ? (current.autoRotation.intervalSeconds ?? configuration.pageRotation.intervalSeconds)
      : configuration.pageRotation.intervalSeconds;
    return { targetPageId: target.id, delayMs: intervalSeconds * 1000 };
  }
}

export function createPageController(
  manager: ConfigurationManager,
  display: DisplayStateService,
  options: PageControllerOptions = {},
): PageController {
  return new PageControllerImpl(manager, display, options);
}
