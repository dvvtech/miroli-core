/**
 * Display synchronisation client (MC-003G4).
 *
 * Receives full `DisplayState` snapshots from the local Backend over a
 * single Socket.IO connection, validates them with the shared G1 parser,
 * coalesces ready snapshots to the latest one per animation frame, and
 * after any loss of synchronisation reconnects on its own (single retry
 * owner, bounded exponential backoff, unlimited attempts). The last page
 * actually handed to the consumer is never cleared by this module;
 * Placement integration is a later step (G5) and the service layer G6.
 *
 * The module has no import side effects: each attempt creates an
 * isolated socket with its own generation-bound handlers before connecting.
 * Only one attempt is active. stop() releases its handlers and timers.
 */

import { io, type Socket } from "socket.io-client";
import {
  SOCKET_EVENTS,
  parseDisplayState,
  type AccessRevokedPayload,
  type AccessSetupPayload,
  type ClientToServerEvents,
  type DisplayReadyState,
  type DisplayState,
  type ScreenTestPayload,
  type ServerToClientEvents,
} from "@miroli/shared";
import {
  DisplayDiagnosticsPublisher,
  type DisplayDiagnosticsSource,
} from "./diagnosticsPublisher.js";
import { DisplayRestartCoordinator, type DisplayRestartSource } from "./restartCoordinator.js";

export type { DisplayDiagnosticsSource } from "./diagnosticsPublisher.js";
export type { DisplayRestartSource } from "./restartCoordinator.js";

export type DisplaySyncStatus =
  "connecting" | "synchronizing" | "ready" | "disconnected" | "recovery";

export interface DisplaySyncSnapshot {
  status: DisplaySyncStatus;
  running: boolean;
  connected: boolean;
  /** True once a ready page has actually been handed to the consumer. */
  hasShownPage: boolean;
  /** Last valid snapshot accepted on the current stream, if any. */
  lastAcceptedState: DisplayState | undefined;
  /** Last ready page actually delivered to the consumer, if any. */
  lastShownReadyState: DisplayReadyState | undefined;
  /** Status of the last confirmed (validly accepted) configuration state. */
  confirmedStatus: DisplayState["status"] | undefined;
  /** Revision of the last accepted ready snapshot, if any. */
  lastConfirmedRevision: number | undefined;
  /** Monotonic timestamp of the current start phase. */
  startedAt: number | undefined;
  /** Monotonic timestamp of the last successful synchronisation. */
  lastSynchronizedAt: number | undefined;
  /**
   * Monotonic timestamp of when synchronisation was lost, kept across
   * reconnect attempts until the next valid snapshot. Undefined while
   * synchronised or before the first synchronisation (use `startedAt`).
   */
  syncLostAt: number | undefined;
  /** Monotonic timestamp of the last page delivery to the consumer. */
  lastShownAt: number | undefined;
}

export const DISPLAY_CONNECT_TIMEOUT_MS = 10_000;
export const DISPLAY_SNAPSHOT_TIMEOUT_MS = 10_000;
export const DISPLAY_RETRY_INITIAL_DELAY_MS = 1_000;
export const DISPLAY_RETRY_MAX_DELAY_MS = 5_000;

/** Minimal socket surface the client needs; satisfied by socket.io-client. */
export interface DisplaySyncSocketLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  emit(event: string, payload?: unknown): void;
  connect(): void;
  disconnect(): void;
}

export interface DisplaySyncSocketOptions {
  url: string | undefined;
  path: string;
  query: { kind: "display" };
  transports: string[];
  autoConnect: false;
  reconnection: false;
}

export type DisplayAdmission = "admitted" | "denied" | "unknown";

export interface DisplaySyncEnvironment {
  /**
   * Admission re-check before a network-display attempt (MC-003I2-R1).
   * `denied` is a confirmed refusal (revoked/expired session) and clears
   * the page; `unknown` is a plain transport failure and keeps it (G6).
   * Defaults: loopback targets are admitted locally; network targets
   * consult `GET /api/v1/access/session` with the profile cookie.
   */
  checkDisplayAdmission?: () => Promise<DisplayAdmission>;
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  requestFrame?: (callback: () => void) => unknown;
  cancelFrame?: (handle: unknown) => void;
  isHidden?: () => boolean;
  onVisibilityChange?: (callback: () => void) => () => void;
}

export interface DisplaySyncClientOptions {
  /** Backend origin; defaults to the current page origin. Used only to choose the target — admission is the server's decision. */
  url?: string;
  createSocket?: (options: DisplaySyncSocketOptions) => DisplaySyncSocketLike;
  environment?: DisplaySyncEnvironment;
  /** Called with a fresh copy of each ready page actually delivered. */
  onPage?: (page: DisplayReadyState) => void;
  /** Called immediately whenever the synchronisation snapshot changes. */
  onStateChange?: (snapshot: DisplaySyncSnapshot) => void;
  /** Called for each `screen:test` event on the live connection. */
  onScreenTest?: (payload: ScreenTestPayload) => void;
  /**
   * Local-screen setup channel (MC-003I2): PIN/URL updates arrive only
   * on the verified direct-local display socket. `pin: null` clears.
   */
  onAccessSetup?: (payload: AccessSetupPayload) => void;
  /**
   * This display's own session was revoked (MC-003I2): the consumer
   * clears the shown page. A plain network loss never fires this.
   */
  onAccessRevoked?: (payload: AccessRevokedPayload) => void;
  /**
   * Local diagnostics source (MC-003H3): when present, the client
   * publishes the applied page's diagnostics on its own socket.
   */
  diagnosticsSource?: DisplayDiagnosticsSource;
  /**
   * Local restart source (MC-003H4): when present, targeted Backend
   * restart offers for the applied page are confirmed and, after an
   * allowed decision, executed through it on this same socket.
   */
  restartSource?: DisplayRestartSource;
}

export interface DisplaySyncClient {
  start(): void;
  stop(): void;
  close(): void;
  getSnapshot(): DisplaySyncSnapshot;
  subscribe(listener: (snapshot: DisplaySyncSnapshot) => void): () => void;
}

type Listener = (snapshot: DisplaySyncSnapshot) => void;
type SocketHandler = (...args: unknown[]) => void;

interface GlobalLike {
  fetch?: (
    input: string,
    init?: Record<string, unknown>,
  ) => Promise<{
    ok: boolean;
    json(): Promise<unknown>;
  }>;
  location?: { origin?: string; hostname?: string };
  document?: {
    hidden?: boolean;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  performance?: { now?: () => number };
  requestAnimationFrame?: (callback: () => void) => unknown;
  cancelAnimationFrame?: (handle: unknown) => void;
  setTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

const globalLike = globalThis as unknown as GlobalLike;

function cloneState<T>(value: T): T {
  // Display states are validated plain JSON, so a JSON round-trip is a
  // complete defensive copy that never shares references with callers.
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Transport choice by target host (the server still decides admission):
 * loopback targets (including the Vite Display proxy) start with polling
 * and upgrade to WebSocket; a direct network address starts with
 * WebSocket, whose same-origin handshake always carries an Origin.
 */
export function selectTransportsForHostname(hostname: string): string[] {
  return isLoopbackHostname(hostname) ? ["polling", "websocket"] : ["websocket"];
}

function hostnameOf(url: string | undefined): string {
  const target = url ?? globalLike.location?.origin;
  if (target !== undefined) {
    try {
      return new URL(target).hostname;
    } catch {
      /* fall through to the page hostname */
    }
  }
  return globalLike.location?.hostname ?? "localhost";
}

function defaultCreateSocket(options: DisplaySyncSocketOptions): DisplaySyncSocketLike {
  const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(options.url, {
    forceNew: true,
    path: options.path,
    query: options.query,
    transports: options.transports,
    autoConnect: false,
    reconnection: false,
  });
  return socket as unknown as DisplaySyncSocketLike;
}

class DisplaySyncClientImpl implements DisplaySyncClient {
  readonly #createSocket: () => DisplaySyncSocketLike;
  #releaseSocket: (() => void) | undefined;
  readonly #env: Required<Omit<DisplaySyncEnvironment, "checkDisplayAdmission">> & {
    checkDisplayAdmission: DisplaySyncEnvironment["checkDisplayAdmission"];
  };
  readonly #onPage: DisplaySyncClientOptions["onPage"];
  readonly #onStateChange: DisplaySyncClientOptions["onStateChange"];
  readonly #onScreenTest: DisplaySyncClientOptions["onScreenTest"];
  readonly #onAccessSetup: DisplaySyncClientOptions["onAccessSetup"];
  readonly #onAccessRevoked: DisplaySyncClientOptions["onAccessRevoked"];
  readonly #targetUrl: string | undefined;
  #revocationNotified = false;
  readonly #diagnostics: DisplayDiagnosticsPublisher | undefined;
  readonly #restart: DisplayRestartCoordinator;
  #currentSocket: DisplaySyncSocketLike | undefined;
  readonly #listeners = new Set<Listener>();

  #status: DisplaySyncStatus = "disconnected";
  #running = false;
  #notification = 0;
  #generation = 0;
  #attemptActive = false;
  #transportConnected = false;
  #established = false;
  #currentStreamId: string | undefined;
  #lastAcceptedSequence = 0;
  #lastAcceptedState: DisplayState | undefined;
  #lastShownReadyState: DisplayReadyState | undefined;
  #pendingReady: DisplayReadyState | undefined;
  #confirmedStatus: DisplayState["status"] | undefined;
  #lastConfirmedRevision: number | undefined;
  #startedAt: number | undefined;
  #lastSynchronizedAt: number | undefined;
  #syncLostAt: number | undefined;
  #lastShownAt: number | undefined;
  #failures = 0;
  #connectTimer: unknown;
  #admissionAbort: AbortController | undefined;
  #snapshotTimer: unknown;
  #retryTimer: unknown;
  #frameHandle: unknown;
  #frameScheduled = false;
  #frameToken = 0;

  readonly #handleConnect: SocketHandler = () => {
    if (!this.#running || !this.#attemptActive || this.#transportConnected) return;
    this.#transportConnected = true;
    this.#clearConnectTimer();
    const generation = this.#generation;
    this.#snapshotTimer = this.#env.setTimeout(() => {
      if (generation !== this.#generation || this.#established) return;
      this.#snapshotTimer = undefined;
      this.#failAttempt(generation);
    }, DISPLAY_SNAPSHOT_TIMEOUT_MS);
    // A listener can deliver the first snapshot or stop us synchronously.
    this.#setStatus("synchronizing");
  };

  readonly #handleDisconnect: SocketHandler = () => {
    if (!this.#running || !this.#attemptActive) return;
    this.#failAttempt(this.#generation);
  };

  readonly #handleConnectError: SocketHandler = () => {
    if (!this.#running || !this.#attemptActive || this.#transportConnected) return;
    this.#failAttempt(this.#generation);
  };

  readonly #handleDisplayState: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    if (args.length !== 1) return;
    const generation = this.#generation;
    const parsed = parseDisplayState(args[0]);
    if (generation !== this.#generation || !parsed.success) return;
    const value = parsed.value;

    if (!this.#established) {
      this.#established = true;
      this.#currentStreamId = value.streamId;
      this.#lastAcceptedSequence = value.sequence;
      this.#clearSnapshotTimer();
      this.#lastSynchronizedAt = this.#env.now();
      this.#syncLostAt = undefined;
      this.#failures = 0;
      this.#accept(value);
      return;
    }

    if (value.streamId !== this.#currentStreamId) {
      // A valid but foreign stream inside this connection: never show it,
      // resynchronise through a deferred reconnect instead.
      this.#failAttempt(this.#generation);
      return;
    }
    if (value.sequence <= this.#lastAcceptedSequence) return;
    this.#lastAcceptedSequence = value.sequence;
    this.#accept(value);
  };

  readonly #handleScreenTest: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    const payload = args[0];
    if (typeof payload !== "object" || payload === null) return;
    const requestedAt = (payload as { requestedAt?: unknown }).requestedAt;
    if (typeof requestedAt !== "number" || !Number.isFinite(requestedAt)) return;
    try {
      this.#onScreenTest?.({ requestedAt });
    } catch {
      /* A consumer failure must not disturb synchronisation. */
    }
  };

  readonly #handleAccessSetup: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    if (args.length !== 1) return;
    const payload = args[0] as Partial<AccessSetupPayload> | null;
    if (typeof payload !== "object" || payload === null) return;
    const { generation, pin, role, panelUrl, panelFallbackUrl, expiresAt } = payload;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
      return;
    if (pin !== null && (typeof pin !== "string" || !/^\d{6}$/.test(pin))) return;
    if (role !== null && role !== "owner" && role !== "panel" && role !== "display") return;
    if (panelUrl !== null && typeof panelUrl !== "string") return;
    if (
      panelFallbackUrl !== undefined &&
      panelFallbackUrl !== null &&
      typeof panelFallbackUrl !== "string"
    )
      return;
    if (expiresAt !== null && typeof expiresAt !== "string") return;
    if ((pin === null) !== (expiresAt === null)) return;
    try {
      this.#onAccessSetup?.({
        generation,
        pin,
        role,
        panelUrl,
        ...(panelFallbackUrl !== undefined ? { panelFallbackUrl } : {}),
        expiresAt,
      });
    } catch {
      /* A consumer failure must not disturb synchronisation. */
    }
  };

  readonly #handleAccessRevoked: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    const payload = args[0] as Partial<AccessRevokedPayload> | null;
    if (typeof payload !== "object" || payload === null) return;
    if (payload.reason !== "revoked" && payload.reason !== "storage-blocked") return;
    this.#confirmAccessDenied(payload.reason);
  };

  async #checkAdmission(signal: AbortSignal): Promise<DisplayAdmission> {
    const injected = this.#env.checkDisplayAdmission;
    if (injected !== undefined) {
      try {
        return await injected();
      } catch {
        return "unknown";
      }
    }
    // Local/dev screens never need a cookie and are never cleared here.
    if (isLoopbackHostname(hostnameOf(this.#targetUrl))) return "admitted";
    const fetchFn = globalLike.fetch;
    if (typeof fetchFn !== "function") return "unknown";
    const base = this.#targetUrl ?? globalLike.location?.origin;
    if (base === undefined) return "unknown";
    try {
      const response = await fetchFn(`${base.replace(/\/$/, "")}/api/v1/access/session`, {
        signal,
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return "unknown";
      const body = (await response.json()) as {
        state?: unknown;
        authenticated?: unknown;
        devDisplayEligible?: unknown;
        device?: { role?: unknown } | null;
      };
      if (body?.devDisplayEligible === true) return "admitted";
      if (
        body?.authenticated === false &&
        body.device === null &&
        ["ready", "setup-pending", "closed", "blocked"].includes(String(body.state))
      )
        return "denied";
      if (body?.authenticated !== true || body.state !== "ready") return "unknown";
      if (body.device?.role === "display") return "admitted";
      return body.device?.role === "panel" || body.device?.role === "owner" ? "denied" : "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Confirmed refusal (MC-003I2-R1): drop every saved page frame, cancel
   * any pending delivery of the old generation, tell the consumer once,
   * and keep re-checking admission on the retry cadence — without ever
   * resurrecting the revoked page. Plain network loss never lands here.
   */
  #confirmAccessDenied(reason: AccessRevokedPayload["reason"]): void {
    if (!this.#running) return;
    try {
      this.#diagnostics?.endAttempt();
    } catch {
      /* Teardown continues regardless. */
    }
    try {
      this.#restart.endAttempt();
    } catch {
      /* Teardown continues regardless. */
    }
    this.#currentSocket = undefined;
    this.#attemptActive = false;
    this.#transportConnected = false;
    this.#established = false;
    this.#generation += 1;
    this.#clearConnectTimer();
    this.#clearSnapshotTimer();
    this.#cancelPendingFrame();
    this.#lastAcceptedState = undefined;
    this.#lastShownReadyState = undefined;
    this.#confirmedStatus = undefined;
    this.#lastConfirmedRevision = undefined;
    this.#currentStreamId = undefined;
    this.#lastAcceptedSequence = 0;
    this.#lastSynchronizedAt = undefined;
    if (this.#lastShownAt !== undefined) this.#lastShownAt = undefined;
    this.#releaseSocket?.();
    this.#status = "disconnected";
    this.#notify();
    if (!this.#revocationNotified) {
      this.#revocationNotified = true;
      try {
        this.#onAccessRevoked?.({ reason });
      } catch {
        /* A consumer failure must not disturb teardown. */
      }
    }
    if (!this.#running || this.#retryTimer !== undefined) return;
    const delay = Math.min(
      DISPLAY_RETRY_INITIAL_DELAY_MS * 2 ** this.#failures,
      DISPLAY_RETRY_MAX_DELAY_MS,
    );
    this.#failures += 1;
    const retryGeneration = this.#generation;
    this.#retryTimer = this.#env.setTimeout(() => {
      if (!this.#running || retryGeneration !== this.#generation) return;
      this.#retryTimer = undefined;
      this.#beginAttempt();
    }, delay);
  }

  readonly #handleDiagnosticsResync: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    try {
      this.#diagnostics?.handleResync(this.#generation, ...args);
    } catch {
      /* Diagnostics handling never disturbs synchronisation. */
    }
  };

  readonly #handleRestartOffer: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    try {
      this.#restart.handleOffer(this.#generation, ...args);
    } catch {
      /* Restart handling never disturbs synchronisation. */
    }
  };

  readonly #handleRestartDecision: SocketHandler = (...args: unknown[]) => {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return;
    try {
      this.#restart.handleDecision(this.#generation, ...args);
    } catch {
      /* Restart handling never disturbs synchronisation. */
    }
  };

  readonly #handleVisibility = (): void => {
    if (!this.#running || this.#env.isHidden() || this.#pendingReady === undefined) return;
    this.#scheduleFrame();
  };

  constructor(options: DisplaySyncClientOptions) {
    this.#onPage = options.onPage;
    this.#onStateChange = options.onStateChange;
    this.#onScreenTest = options.onScreenTest;
    this.#onAccessSetup = options.onAccessSetup;
    this.#onAccessRevoked = options.onAccessRevoked;
    this.#targetUrl = options.url;
    const url = options.url;
    const createSocket = options.createSocket ?? defaultCreateSocket;
    this.#createSocket = () =>
      createSocket({
        url,
        path: "/socket.io",
        query: { kind: "display" },
        transports: selectTransportsForHostname(hostnameOf(url)),
        autoConnect: false,
        reconnection: false,
      });
    this.#env = {
      checkDisplayAdmission: options.environment?.checkDisplayAdmission,
      now: options.environment?.now ?? (() => globalLike.performance?.now?.() ?? Date.now()),
      setTimeout:
        options.environment?.setTimeout ??
        ((callback, delayMs) => globalLike.setTimeout?.(callback, delayMs)),
      clearTimeout:
        options.environment?.clearTimeout ?? ((handle) => globalLike.clearTimeout?.(handle)),
      requestFrame:
        options.environment?.requestFrame ??
        ((callback) =>
          typeof globalLike.requestAnimationFrame === "function"
            ? globalLike.requestAnimationFrame(callback)
            : globalLike.setTimeout?.(callback, 0)),
      cancelFrame:
        options.environment?.cancelFrame ??
        ((handle) => {
          if (typeof globalLike.cancelAnimationFrame === "function") {
            globalLike.cancelAnimationFrame(handle);
          } else {
            globalLike.clearTimeout?.(handle);
          }
        }),
      isHidden:
        options.environment?.isHidden ??
        (() =>
          // A frame scheduled through the setTimeout fallback must be
          // cancellable through the same default path; when no rAF
          // exists there is also no hidden-tab frame pausing to model.
          typeof globalLike.requestAnimationFrame === "function"
            ? globalLike.document?.hidden === true
            : false),
      onVisibilityChange:
        options.environment?.onVisibilityChange ??
        ((callback) => {
          const doc = globalLike.document;
          if (typeof doc?.addEventListener !== "function") return () => undefined;
          doc.addEventListener("visibilitychange", callback);
          return () => doc.removeEventListener?.("visibilitychange", callback);
        }),
    };
    this.#diagnostics =
      options.diagnosticsSource === undefined
        ? undefined
        : new DisplayDiagnosticsPublisher(options.diagnosticsSource, this.#env, {
            emit: (event: string, payload: unknown) => this.#emitDiagnostics(event, payload),
          });
    this.#restart = new DisplayRestartCoordinator(options.restartSource, this.#env, {
      emit: (event: string, payload: unknown) => this.#emitDiagnostics(event, payload),
    });
  }

  /**
   * Emits diagnostics only on the live socket of the current attempt.
   * The disconnected socket's own buffering is never used for them.
   */
  #emitDiagnostics(event: string, payload: unknown): boolean {
    if (!this.#running || !this.#attemptActive || !this.#transportConnected) return false;
    const socket = this.#currentSocket;
    if (socket === undefined) return false;
    try {
      socket.emit(event, payload);
      return true;
    } catch {
      return false;
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#revocationNotified = false;
    this.#startedAt = this.#env.now();
    this.#failures = 0;
    this.#beginAttempt();
  }

  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    try {
      this.#diagnostics?.endAttempt();
    } catch {
      /* Teardown continues regardless. */
    }
    try {
      this.#restart.endAttempt();
    } catch {
      /* Teardown continues regardless. */
    }
    this.#currentSocket = undefined;
    this.#generation += 1;
    this.#attemptActive = false;
    this.#transportConnected = false;
    this.#established = false;
    this.#clearConnectTimer();
    this.#clearSnapshotTimer();
    this.#clearRetryTimer();
    this.#cancelPendingFrame();
    this.#status = "disconnected";
    this.#releaseSocket?.();
  }

  close(): void {
    this.stop();
  }

  getSnapshot(): DisplaySyncSnapshot {
    return this.#snapshot();
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.#listeners.delete(listener);
    };
  }

  #bindSocket(socket: DisplaySyncSocketLike, generation: number): void {
    // Removing a listener cannot cancel a callback already copied by an emitter.
    const current = () => this.#running && generation === this.#generation;
    const handlers: [string, SocketHandler][] = [];
    const bind = (event: string, handler: SocketHandler) => {
      const guarded: SocketHandler = (...args) => {
        if (current()) handler(...args);
      };
      handlers.push([event, guarded]);
      socket.on(event, guarded);
    };
    const unsubscribe = this.#env.onVisibilityChange(() => {
      if (current()) this.#handleVisibility();
    });
    this.#releaseSocket = () => {
      this.#releaseSocket = undefined;
      for (const [event, handler] of handlers) socket.off(event, handler);
      unsubscribe();
      try {
        socket.disconnect();
      } catch {
        /* A broken transport must not interrupt teardown. */
      }
    };
    bind("connect", this.#handleConnect);
    bind("disconnect", this.#handleDisconnect);
    bind("connect_error", this.#handleConnectError);
    bind(SOCKET_EVENTS.displayState, this.#handleDisplayState);
    bind(SOCKET_EVENTS.screenTest, this.#handleScreenTest);
    bind(SOCKET_EVENTS.accessSetup, this.#handleAccessSetup);
    bind(SOCKET_EVENTS.accessRevoked, this.#handleAccessRevoked);
    // Installed with the other handlers before connect (H-D7).
    bind(SOCKET_EVENTS.displayDiagnosticsResync, this.#handleDiagnosticsResync);
    // Restart messages likewise, before connect (MC-003H4): an offer
    // can never arrive at a socket without its coordinator bound.
    bind(SOCKET_EVENTS.displayRestartOffer, this.#handleRestartOffer);
    bind(SOCKET_EVENTS.displayRestartDecision, this.#handleRestartDecision);
  }

  #beginAttempt(): void {
    this.#generation += 1;
    const generation = this.#generation;
    this.#attemptActive = true;
    this.#transportConnected = false;
    this.#established = false;
    try {
      this.#diagnostics?.beginAttempt(generation);
    } catch {
      /* A publisher failure never blocks the attempt itself. */
    }
    try {
      this.#restart.beginAttempt(generation);
    } catch {
      /* A coordinator failure never blocks the attempt itself. */
    }
    this.#currentStreamId = undefined;
    this.#lastAcceptedSequence = 0;
    this.#clearRetryTimer();
    this.#setStatus("connecting");
    if (!this.#running || generation !== this.#generation) return;
    const connectSocket = (): void => {
      if (!this.#running || generation !== this.#generation) return;
      this.#revocationNotified = false;
      // Arm the connect timeout before connecting so a synchronously
      // delivered "connect" cancels it.
      this.#connectTimer = this.#env.setTimeout(() => {
        if (generation !== this.#generation || this.#transportConnected) return;
        this.#connectTimer = undefined;
        this.#failAttempt(generation);
      }, DISPLAY_CONNECT_TIMEOUT_MS);
      try {
        const socket = this.#createSocket();
        this.#currentSocket = socket;
        this.#bindSocket(socket, generation);
        socket.connect();
      } catch {
        this.#failAttempt(generation);
      }
    };
    // Network displays re-check admission before reconnect attempts once
    // a page was accepted, so a revocation that happened during an outage
    // is confirmed (and the stale page cleared) instead of looking like a
    // plain network loss. The very first attempt stays synchronous, and
    // loopback targets skip the check entirely (local trust, G6).
    const needsCheck =
      this.#env.checkDisplayAdmission !== undefined ||
      (!isLoopbackHostname(hostnameOf(this.#targetUrl)) &&
        (this.#lastShownReadyState !== undefined || this.#lastAcceptedState !== undefined));
    if (!needsCheck) {
      connectSocket();
      return;
    }
    const controller = new AbortController();
    this.#admissionAbort = controller;
    this.#connectTimer = this.#env.setTimeout(() => {
      if (this.#running && generation === this.#generation) this.#failAttempt(generation);
    }, DISPLAY_CONNECT_TIMEOUT_MS);
    void this.#checkAdmission(controller.signal).then((admission) => {
      if (!this.#running || generation !== this.#generation) return;
      this.#admissionAbort = undefined;
      this.#clearConnectTimer();
      if (admission === "denied") {
        this.#confirmAccessDenied("revoked");
        return;
      }
      connectSocket();
    });
  }

  #failAttempt(generation: number): void {
    if (!this.#running || !this.#attemptActive || generation !== this.#generation) return;
    try {
      this.#diagnostics?.endAttempt(generation);
    } catch {
      /* Teardown continues regardless. */
    }
    try {
      this.#restart.endAttempt(generation);
    } catch {
      /* Teardown continues regardless. */
    }
    this.#currentSocket = undefined;
    this.#attemptActive = false;
    this.#transportConnected = false;
    this.#established = false;
    this.#generation += 1;
    this.#clearConnectTimer();
    this.#clearSnapshotTimer();
    this.#cancelPendingFrame();
    if (this.#lastSynchronizedAt !== undefined && this.#syncLostAt === undefined) {
      this.#syncLostAt = this.#env.now();
    }
    this.#releaseSocket?.();
    this.#setStatus("disconnected");
    // A listener may have stopped/restarted the client during notification.
    if (!this.#running || generation + 1 !== this.#generation) return;
    if (this.#retryTimer !== undefined) return;
    const delay = Math.min(
      DISPLAY_RETRY_INITIAL_DELAY_MS * 2 ** this.#failures,
      DISPLAY_RETRY_MAX_DELAY_MS,
    );
    this.#failures += 1;
    const retryGeneration = this.#generation;
    this.#retryTimer = this.#env.setTimeout(() => {
      if (!this.#running || retryGeneration !== this.#generation) return;
      this.#retryTimer = undefined;
      this.#beginAttempt();
    }, delay);
  }

  #accept(value: DisplayState): void {
    // The parser already owns an independent copy. Clone only on outward delivery.
    this.#lastAcceptedState = value;
    this.#confirmedStatus = value.status;
    // Publication of any previous pair stops as soon as a new state is
    // accepted, even before its frame is applied (H-D7).
    try {
      this.#diagnostics?.onStateAccepted(
        this.#generation,
        value.streamId,
        value.sequence,
        value.status,
      );
    } catch {
      /* Diagnostics never disturb page synchronisation. */
    }
    try {
      this.#restart.onStateAccepted(this.#generation, value.streamId, value.sequence, value.status);
    } catch {
      /* Restart coordination never disturbs page synchronisation. */
    }
    if (value.status === "recovery") {
      this.#cancelPendingFrame();
      this.#status = "recovery";
      this.#notify();
      return;
    }
    this.#lastConfirmedRevision = value.revision;
    this.#pendingReady = value;
    if (!this.#env.isHidden()) this.#scheduleFrame();
    // Synchronisation and presentation have different deadlines. In particular
    // a hidden document may have no animation frame for minutes.
    if (this.#status === "recovery") this.#status = "synchronizing";
    this.#notify();
  }

  #scheduleFrame(): void {
    if (!this.#running || this.#frameScheduled || this.#pendingReady === undefined) return;
    this.#frameScheduled = true;
    this.#frameToken += 1;
    const token = this.#frameToken;
    const generation = this.#generation;
    this.#frameHandle = this.#env.requestFrame(() => this.#deliverFrame(token, generation));
  }

  #deliverFrame(token: number, generation: number): void {
    if (token !== this.#frameToken) return;
    this.#frameHandle = undefined;
    if (!this.#running || generation !== this.#generation || this.#pendingReady === undefined) {
      this.#frameScheduled = false;
      return;
    }
    if (this.#env.isHidden()) {
      // Keep the freshest page for the visibility return; invalidate
      // this callback so a forced repeat cannot deliver it early.
      this.#frameScheduled = false;
      this.#frameToken += 1;
      return;
    }
    this.#frameScheduled = false;
    this.#frameToken += 1;
    const ready = this.#pendingReady;
    this.#pendingReady = undefined;
    this.#lastShownReadyState = ready;
    this.#lastShownAt = this.#env.now();
    let consumerFailed = false;
    try {
      this.#onPage?.(cloneState(ready));
    } catch {
      consumerFailed = true;
      /* A consumer failure must not disturb synchronisation. */
    }
    // Diagnostics start only after the consumer actually applied this
    // page without throwing — and only if no newer state superseded it
    // during the call (a nested recovery wins).
    if (!consumerFailed) {
      const accepted = this.#lastAcceptedState;
      if (
        this.#running &&
        generation === this.#generation &&
        this.#confirmedStatus === "ready" &&
        accepted !== undefined &&
        accepted.status === "ready" &&
        accepted.streamId === ready.streamId &&
        accepted.sequence === ready.sequence
      ) {
        try {
          this.#diagnostics?.pageApplied(generation, ready);
        } catch {
          /* Diagnostics activation is isolated from synchronisation. */
        }
        // The applied pair is the only pair a restart may target (H4);
        // an order before-frame offer therefore finds nothing applied.
        try {
          this.#restart.pageApplied(generation, ready);
        } catch {
          /* Restart activation is isolated from synchronisation. */
        }
      }
    }
    // A nested recovery, including within this same generation, wins.
    if (!this.#running || generation !== this.#generation || this.#confirmedStatus !== "ready")
      return;
    this.#status = "ready";
    this.#notify();
  }

  #cancelPendingFrame(): void {
    this.#frameToken += 1;
    if (this.#frameScheduled && this.#frameHandle !== undefined) {
      try {
        this.#env.cancelFrame(this.#frameHandle);
      } catch {
        /* A broken scheduler must not break teardown. */
      }
    }
    this.#frameHandle = undefined;
    this.#frameScheduled = false;
    this.#pendingReady = undefined;
  }

  #setStatus(status: DisplaySyncStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#notify();
  }

  #notify(): void {
    const generation = this.#generation;
    const notification = ++this.#notification;
    const listeners = [...this.#listeners];
    try {
      this.#onStateChange?.(this.#snapshot());
    } catch {
      /* Isolate listeners from each other. */
    }
    for (const listener of listeners) {
      if (generation !== this.#generation || notification !== this.#notification) return;
      if (!this.#listeners.has(listener)) continue;
      try {
        listener(this.#snapshot());
      } catch {
        /* Isolate listeners from each other. */
      }
    }
  }

  #snapshot(): DisplaySyncSnapshot {
    return {
      status: this.#status,
      running: this.#running,
      connected: this.#transportConnected,
      hasShownPage: this.#lastShownReadyState !== undefined,
      lastAcceptedState:
        this.#lastAcceptedState === undefined ? undefined : cloneState(this.#lastAcceptedState),
      lastShownReadyState:
        this.#lastShownReadyState === undefined ? undefined : cloneState(this.#lastShownReadyState),
      confirmedStatus: this.#confirmedStatus,
      lastConfirmedRevision: this.#lastConfirmedRevision,
      startedAt: this.#startedAt,
      lastSynchronizedAt: this.#lastSynchronizedAt,
      syncLostAt: this.#syncLostAt,
      lastShownAt: this.#lastShownAt,
    };
  }

  #clearConnectTimer(): void {
    this.#admissionAbort?.abort();
    this.#admissionAbort = undefined;
    if (this.#connectTimer !== undefined) this.#env.clearTimeout(this.#connectTimer);
    this.#connectTimer = undefined;
  }

  #clearSnapshotTimer(): void {
    if (this.#snapshotTimer !== undefined) this.#env.clearTimeout(this.#snapshotTimer);
    this.#snapshotTimer = undefined;
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer !== undefined) this.#env.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }
}

export function createDisplaySyncClient(options: DisplaySyncClientOptions = {}): DisplaySyncClient {
  return new DisplaySyncClientImpl(options);
}
