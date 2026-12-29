/**
 * Internal Display Runtime contracts for built-in widgets (MC-003A, D4/D8).
 *
 * Types only: no Runtime, registration or lifecycle calls exist yet.
 * Data access (`context.data`) is intentionally absent until MC-007.
 */

/** Recursively readonly view of a widget's plain settings object. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly unknown[]
    ? { readonly [Index in keyof T]: DeepReadonly<T[Index]> }
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

export interface WidgetSize {
  readonly width: number;
  readonly height: number;
}

export interface WidgetLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface WidgetTimers {
  setTimeout(handler: () => void, delay?: number): ReturnType<typeof setTimeout>;
  setInterval(handler: () => void, delay?: number): ReturnType<typeof setInterval>;
  /**
   * Cancel one timeout previously returned by this context's `setTimeout`
   * and drop it from Runtime accounting. Foreign, repeated or stale-context
   * identifiers are safe no-ops; intervals are never affected.
   */
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface WidgetHealth {
  setOk(): void;
  setWarning(code: string): void;
  setError(code: string): void;
}

export interface WidgetContext<TSettings> {
  readonly instanceId: string;
  readonly type: string;
  readonly container: HTMLElement;
  readonly settings: DeepReadonly<TSettings>;
  readonly locale: string;
  readonly timeZone: string;
  readonly size: WidgetSize;
  readonly signal: AbortSignal;
  readonly logger: WidgetLogger;
  readonly timers: WidgetTimers;
  readonly health: WidgetHealth;
}

export interface WidgetController<TSettings> {
  update?(context: WidgetContext<TSettings>): void;
  resize?(size: WidgetSize): void;
  destroy?(): void;
}

export interface WidgetDefinition<TSettings = { readonly [key: string]: never }> {
  mount(context: WidgetContext<TSettings>): WidgetController<TSettings> | void;
}
