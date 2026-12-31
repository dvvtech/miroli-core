/**
 * HTTP transport + cookie helpers for MC-003I2.
 *
 * Transport admission reuses the G3 parsers (`display/access.ts`):
 * loopback peers need a loopback Host; network peers need a Host naming
 * the very interface the connection arrived on, with the actual backend
 * port. Forwarded headers are never consulted, so a proxy cannot turn a
 * network request into a trusted local one. `kind`, CORS and the Host
 * alone never authenticate anyone — this module only decides whether a
 * request may reach the access handlers at all.
 */
import { networkInterfaces } from "node:os";
import {
  isLoopbackIp,
  normalizeIpAddress,
  parseHostAuthority,
  parseOriginAuthority,
  CONTROL_PANEL_VITE_PORT,
  DISPLAY_VITE_PORT,
  type SocketTransportFacts,
} from "../display/access.js";

export const SESSION_COOKIE_NAME = "miroli_session";
/** 30 days; sliding renewal refreshes it for active devices. */
export const SESSION_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
/** Custom header required on every state-changing access request (CSRF). */
export const ACCESS_ACTION_HEADER = "x-miroli-action";
export const ACCESS_ACTION_VALUE = "access";

export interface HttpTransportFacts {
  remoteAddress: unknown;
  localAddress: unknown;
  host: unknown;
  origin: unknown;
  backendPort: number | undefined;
  /** Number of Host header values; must be exactly 1. */
  hostCount: number;
  originCount: number;
}

export type HttpTransportDecision =
  | { allowed: true; loopback: boolean }
  | { allowed: false; reason: "remote-address" | "host" | "origin" | "port" };

/**
 * Tri-state session cookie parse (MC-003I2-R1): absent, present with a
 * single well-formed secret, or ambiguous/invalid (duplicate name,
 * malformed part, empty or whitespace-bearing value). Ambiguous is a
 * hard failure — it must never silently degrade to "no cookie" (guest).
 */
export type SessionCookieParse =
  { state: "absent" } | { state: "present"; secret: string } | { state: "invalid" };

export function parseSessionCookie(header: string | string[] | undefined): SessionCookieParse {
  if (Array.isArray(header))
    return header.length === 0 ? { state: "absent" } : { state: "invalid" };
  const secret = readSessionCookieRaw(header);
  if (secret === null) return { state: "absent" };
  if (secret === "") return { state: "invalid" };
  return { state: "present", secret };
}

function readSessionCookieRaw(header: string | undefined): string | null {
  if (header === undefined || header === "") return null;
  let found: string | undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return "";
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    if (found !== undefined) return "";
    if (value === "" || /[\s;,]/.test(value)) return "";
    found = value;
  }
  return found ?? null;
}

/** Legacy single-secret read: ambiguous cookies read as absent here; callers needing the distinction use parseSessionCookie. */
export function readSessionCookie(header: string | string[] | undefined): string | undefined {
  const parsed = parseSessionCookie(header);
  return parsed.state === "present" ? parsed.secret : undefined;
}

export function sessionCookieValue(secret: string): string {
  return `${SESSION_COOKIE_NAME}=${secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_COOKIE_MAX_AGE_S}`;
}

export function clearSessionCookieValue(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

function originMatchesHost(origin: unknown, host: { hostname: string; port: number }): boolean {
  const parsed = parseOriginAuthority(origin);
  return parsed !== undefined && parsed.hostname === host.hostname && parsed.port === host.port;
}

/**
 * HTTP admission. `requireOrigin` is for state-changing requests: the
 * Origin must be present and exactly equal to the Host authority.
 * Read-only requests may omit Origin, but a present one must match.
 */
export function evaluateHttpTransport(
  facts: HttpTransportFacts,
  options: { requireOrigin: boolean },
): HttpTransportDecision {
  const deny = (reason: Extract<HttpTransportDecision, { allowed: false }>["reason"]) =>
    ({ allowed: false, reason }) as const;
  if (facts.hostCount !== 1 || facts.originCount > 1) return deny("host");
  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined) return deny("remote-address");
  const host = parseHostAuthority(facts.host);
  if (host === undefined) return deny("host");
  const loopback = isLoopbackIp(remote);

  if (loopback) {
    if (!["127.0.0.1", "localhost", "::1"].includes(host.hostname)) return deny("host");
    // Before listen() (Fastify inject in tests) the backend port is not
    // known yet; loopback Host + matching Origin is the available bound.
    if (facts.backendPort !== undefined && facts.backendPort >= 1) {
      const okPort =
        host.port === facts.backendPort ||
        host.port === CONTROL_PANEL_VITE_PORT ||
        host.port === DISPLAY_VITE_PORT;
      if (!okPort) return deny("port");
    }
  } else {
    const local = normalizeIpAddress(facts.localAddress);
    if (local === undefined || isLoopbackIp(local) || host.hostname !== local) return deny("host");
    if (facts.backendPort === undefined || facts.backendPort < 1) return deny("port");
    if (host.port !== facts.backendPort) return deny("port");
  }

  // Loopback dev allowance (MC-003I2-R1): the Vite /api proxy rewrites
  // Host to the backend authority while Origin keeps the dev-server
  // authority. Both loopback (backend or known Vite port) is accepted;
  // the proxy never rewrites Origin itself, and a network peer gets no
  // such allowance (loopback branch only).
  const loopbackDevOrigin =
    loopback &&
    facts.origin !== undefined &&
    (() => {
      const origin = parseOriginAuthority(facts.origin);
      if (origin === undefined || !["127.0.0.1", "localhost", "::1"].includes(origin.hostname)) {
        return false;
      }
      const devPorts = [CONTROL_PANEL_VITE_PORT, DISPLAY_VITE_PORT];
      if (facts.backendPort !== undefined) devPorts.push(facts.backendPort);
      return devPorts.includes(origin.port) && devPorts.includes(host.port);
    })();
  if (options.requireOrigin) {
    if (
      facts.origin === undefined ||
      (!originMatchesHost(facts.origin, host) && !loopbackDevOrigin)
    ) {
      return deny("origin");
    }
  } else if (
    facts.origin !== undefined &&
    !originMatchesHost(facts.origin, host) &&
    !loopbackDevOrigin
  ) {
    return deny("origin");
  }
  return { allowed: true, loopback };
}

/** Socket facts for a network (non-loopback) peer: Host must name the arrival interface. */
export function isNetworkSocketTransport(facts: SocketTransportFacts): boolean {
  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined || isLoopbackIp(remote)) return false;
  const host = parseHostAuthority(facts.host);
  const local = normalizeIpAddress(facts.localAddress);
  if (host === undefined || local === undefined || isLoopbackIp(local)) return false;
  if (host.hostname !== local) return false;
  if (facts.backendPort === undefined || host.port !== facts.backendPort) return false;
  if (facts.origin !== undefined && !originMatchesHost(facts.origin, host)) return false;
  return true;
}

/** True when the socket arrived directly on the backend port from loopback (not via a Vite port). */
export function isDirectLocalSocket(facts: SocketTransportFacts): boolean {
  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined || !isLoopbackIp(remote)) return false;
  const host = parseHostAuthority(facts.host);
  return host !== undefined && facts.backendPort !== undefined && host.port === facts.backendPort;
}

export interface InterfaceAddress {
  address: string;
  internal: boolean;
  family: string;
}

type InterfaceMap = Record<string, InterfaceAddress[] | undefined>;

/** All non-internal IPv4 addresses of this host, normalized and deduplicated. */
export function localNetworkAddresses(
  interfaces: InterfaceMap = networkInterfaces() as InterfaceMap,
): string[] {
  const result: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const ip = normalizeIpAddress(entry.address);
      if (ip !== undefined && !isLoopbackIp(ip) && !result.includes(ip)) result.push(ip);
    }
  }
  return result.sort();
}

/**
 * Panel URL for the QR/local screen: the explicit address when it really
 * belongs to a local interface, else the sole LAN address, else
 * `undefined` (the screen then reports the address as unavailable —
 * never a loopback, wildcard or client-supplied substitute).
 */
export function selectPanelUrl(args: {
  interfaces?: InterfaceMap;
  explicitAddress?: string | undefined;
  port: number | undefined;
  /** Actual bound address (`app.server.address().address`); undefined before listen. */
  bindAddress?: string | undefined;
}): string | undefined {
  if (args.port === undefined || args.port < 1) return undefined;
  const bind = args.bindAddress === undefined ? undefined : normalizeIpAddress(args.bindAddress);
  if (args.bindAddress !== undefined && bind === undefined) return undefined;
  // A loopback-only listener can never serve the QR LAN address.
  if (bind !== undefined && isLoopbackIp(bind)) return undefined;
  let addresses: string[];
  try {
    addresses = localNetworkAddresses(args.interfaces);
  } catch {
    return undefined;
  }
  let chosen: string | undefined;
  if (args.explicitAddress !== undefined) {
    const explicit = normalizeIpAddress(args.explicitAddress);
    if (explicit === undefined || !addresses.includes(explicit)) return undefined;
    // The explicit address must also be reachable through this listener:
    // a specific bind pins the choice, a wildcard bind permits any LAN IP.
    if (bind !== undefined && bind !== "0.0.0.0" && bind !== "::" && bind !== explicit) {
      return undefined;
    }
    chosen = explicit;
  } else if (bind !== undefined && bind !== "0.0.0.0" && bind !== "::") {
    if (!addresses.includes(bind)) return undefined;
    chosen = bind;
  } else {
    if (addresses.length !== 1) return undefined;
    chosen = addresses[0];
  }
  return chosen === undefined ? undefined : `http://${chosen}:${args.port}/`;
}

/** Bounded in-flight access operations (MC-003I2-R1): overload is a clean 429, slots always freed. */
export class ConcurrencyLimiter {
  readonly #max: number;
  #active = 0;

  constructor(max: number) {
    this.#max = max;
  }

  tryAcquire(): boolean {
    if (this.#active >= this.#max) return false;
    this.#active += 1;
    return true;
  }

  release(): void {
    if (this.#active > 0) this.#active -= 1;
  }

  get active(): number {
    return this.#active;
  }

  clear(): void {
    this.#active = 0;
  }
}

/** Bounded per-address redeem throttle on top of the service pause (I1). */
export class RedeemThrottle {
  readonly #hits = new Map<string, number[]>();
  readonly #now: () => number;
  static readonly WINDOW_MS = 60_000;
  static readonly MAX_PER_WINDOW = 10;
  static readonly MAX_TRACKED = 128;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  /** Records one attempt; returns false when the budget is exhausted. */
  allow(key: string): boolean {
    const now = this.#now();
    const cutoff = now - RedeemThrottle.WINDOW_MS;
    for (const [k, stamps] of this.#hits) {
      const live = stamps.filter((t) => t > cutoff);
      if (live.length === 0) this.#hits.delete(k);
      else this.#hits.set(k, live);
    }
    const stamps = this.#hits.get(key) ?? [];
    if (stamps.length >= RedeemThrottle.MAX_PER_WINDOW) return false;
    if (!this.#hits.has(key) && this.#hits.size >= RedeemThrottle.MAX_TRACKED) return false;
    stamps.push(now);
    this.#hits.set(key, stamps);
    return true;
  }

  clear(): void {
    this.#hits.clear();
  }
}
