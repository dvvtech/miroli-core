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
  isExcludedLocalAddress,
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
  /** The single configured panel hostname (MC-003J5B), if any. */
  panelHostname?: string | undefined;
  /** Arrival-interface addresses excluded from panel admission (e.g. a Setup AP). */
  excludedLocalAddresses?: readonly string[] | undefined;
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

function originMatchesHost(
  origin: unknown,
  host: { hostname: string; port: number },
  panelHostname?: string,
): boolean {
  const parsed = parseOriginAuthority(origin, panelHostname);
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
  const host = parseHostAuthority(facts.host, facts.panelHostname);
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
    const viaPanelHostname =
      facts.panelHostname !== undefined && host.hostname === facts.panelHostname.toLowerCase();
    if (
      local === undefined ||
      isLoopbackIp(local) ||
      isExcludedLocalAddress(local, facts.excludedLocalAddresses) ||
      (host.hostname !== local && !viaPanelHostname)
    )
      return deny("host");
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
      (!originMatchesHost(facts.origin, host, facts.panelHostname) && !loopbackDevOrigin)
    ) {
      return deny("origin");
    }
  } else if (
    facts.origin !== undefined &&
    !originMatchesHost(facts.origin, host, facts.panelHostname) &&
    !loopbackDevOrigin
  ) {
    return deny("origin");
  }
  return { allowed: true, loopback };
}

/**
 * Socket facts for a network (non-loopback) peer: Host must name either
 * the arrival interface or the one configured panel hostname, on the
 * backend port, with Origin either absent or exactly matching Host.
 * This admits transport only — display/PIN rights stay separate.
 */
export function isNetworkSocketTransport(facts: SocketTransportFacts): boolean {
  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined || isLoopbackIp(remote)) return false;
  const host = parseHostAuthority(facts.host, facts.panelHostname);
  const local = normalizeIpAddress(facts.localAddress);
  if (host === undefined || local === undefined || isLoopbackIp(local)) return false;
  if (isExcludedLocalAddress(local, facts.excludedLocalAddresses)) return false;
  const viaPanelHostname =
    facts.panelHostname !== undefined && host.hostname === facts.panelHostname.toLowerCase();
  if (host.hostname !== local && !viaPanelHostname) return false;
  if (facts.backendPort === undefined || host.port !== facts.backendPort) return false;
  if (facts.origin !== undefined && !originMatchesHost(facts.origin, host, facts.panelHostname))
    return false;
  return true;
}

/**
 * True when the socket arrived directly on the backend port from loopback
 * (not via a Vite port) with a loopback Host name. The configured panel
 * hostname explicitly does not qualify: it must not receive the PIN screen.
 */
export function isDirectLocalSocket(facts: SocketTransportFacts): boolean {
  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined || !isLoopbackIp(remote)) return false;
  const host = parseHostAuthority(facts.host, facts.panelHostname);
  return (
    host !== undefined &&
    ["127.0.0.1", "localhost", "::1"].includes(host.hostname) &&
    facts.backendPort !== undefined &&
    host.port === facts.backendPort
  );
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
  panelHostname?: string | undefined;
  excludedAddresses?: readonly string[] | undefined;
}): string | undefined {
  return selectPanelUrls(args).panelUrl;
}

/**
 * Panel URL selection (MC-003J5B): the fallback IPv4 is chosen exactly as
 * before (explicit > specific bind > sole eligible address), except
 * addresses in `excludedAddresses` (e.g. a Setup AP) are never eligible.
 * When a panel hostname is configured and at least one eligible LAN
 * address is reachable through the bind, the primary URL uses that exact
 * name; the IPv4 remains available as `fallbackUrl` for first pairing.
 * Configuring a hostname alone never fabricates a URL when no eligible
 * LAN address exists, and a loopback bind yields nothing.
 */
export function selectPanelUrls(args: {
  interfaces?: InterfaceMap;
  explicitAddress?: string | undefined;
  port: number | undefined;
  bindAddress?: string | undefined;
  panelHostname?: string | undefined;
  excludedAddresses?: readonly string[] | undefined;
}): { panelUrl: string | undefined; fallbackUrl: string | undefined } {
  const none = { panelUrl: undefined, fallbackUrl: undefined } as const;
  if (args.port === undefined || args.port < 1) return none;
  const bind = args.bindAddress === undefined ? undefined : normalizeIpAddress(args.bindAddress);
  if (args.bindAddress !== undefined && bind === undefined) return none;
  // A loopback-only listener can never serve the QR LAN address.
  if (bind !== undefined && isLoopbackIp(bind)) return none;
  let addresses: string[];
  try {
    addresses = localNetworkAddresses(args.interfaces);
  } catch {
    return none;
  }
  const excluded = new Set(
    (args.excludedAddresses ?? [])
      .map((entry) => normalizeIpAddress(entry))
      .filter((entry): entry is string => entry !== undefined),
  );
  const eligible = addresses.filter((address) => !excluded.has(address));
  const specificBind = bind !== undefined && bind !== "0.0.0.0" && bind !== "::" ? bind : undefined;
  // A specific bind to an excluded/unknown address serves nothing.
  if (specificBind !== undefined && !eligible.includes(specificBind)) return none;

  let fallback: string | undefined;
  if (args.explicitAddress !== undefined) {
    const explicit = normalizeIpAddress(args.explicitAddress);
    if (explicit === undefined || !eligible.includes(explicit)) {
      // Stale explicit IPv4 (e.g. after a DHCP change): without a
      // hostname this stays "unavailable" as before, but a usable
      // configured hostname must not disappear with it (F5) — the
      // hostname URL below is returned with fallbackUrl undefined,
      // falling back to the sole/bind address when one is derivable.
      if (args.panelHostname === undefined) return none;
      fallback = specificBind ?? (eligible.length === 1 ? eligible[0] : undefined);
    } else if (specificBind !== undefined && specificBind !== explicit) {
      if (args.panelHostname === undefined) return none;
      fallback = specificBind;
    } else {
      fallback = explicit;
    }
  } else if (specificBind !== undefined) {
    fallback = specificBind;
  } else if (eligible.length === 1) {
    fallback = eligible[0];
  }

  const fallbackUrl = fallback === undefined ? undefined : `http://${fallback}:${args.port}/`;
  if (args.panelHostname !== undefined) {
    if (eligible.length === 0) return none;
    const hostname = args.panelHostname.toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(hostname)) return none;
    return { panelUrl: `http://${hostname}:${args.port}/`, fallbackUrl };
  }
  return { panelUrl: fallbackUrl, fallbackUrl };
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
