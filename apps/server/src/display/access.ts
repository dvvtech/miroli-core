/**
 * Socket.IO transport access policy for the display stream (MC-003G3, D9).
 *
 * This is intentionally separate from client-role recognition: a socket
 * may be recognised as `kind=display` yet still receive no snapshots when
 * its transport facts fail here. Every HTTP request (polling and upgrade)
 * is checked through Engine.IO middleware, and delivery re-checks the
 * stored handshake facts before each emission.
 *
 * Local trust model: by default only loopback connections qualify, which
 * trusts processes running on the device itself. An arbitrary external
 * reverse proxy that turns traffic into loopback traffic is not a
 * supported deployment. Forwarded headers are never consulted. In
 * development mode (`NODE_ENV=development`) an operator may list exact
 * additional display IPs in `MIROLI_DEV_DISPLAY_IPS`; outside development
 * that list is ignored, and `HOST=0.0.0.0` alone grants nothing.
 */

import { isIP } from "node:net";
import { isClientKind, type ClientKind } from "@miroli/shared";

/** Vite dev/preview ports from the workspace configs (5173 panel, 5174 display). */
export const CONTROL_PANEL_VITE_PORT = 5173;
export const DISPLAY_VITE_PORT = 5174;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

export interface SocketTransportFacts {
  remoteAddress: unknown;
  /** Destination interface of this connection, not the client or wildcard bind address. */
  localAddress: unknown;
  host: unknown;
  origin: unknown;
  /** Actual listening port of this backend; undefined before listen/after close. */
  backendPort: number | undefined;
  /** Exact extra display IPs, honoured only in development mode (already filtered). */
  devDisplayIps: readonly string[];
  /**
   * The single explicitly configured panel hostname (MC-003J5B), already
   * normalized by `parsePanelHostname`. A network peer may use it as its
   * Host/Origin name exactly; it never grants local-display eligibility.
   */
  panelHostname?: string | undefined;
  /** Arrival-interface addresses excluded from panel admission (e.g. a Setup AP). */
  excludedLocalAddresses?: readonly string[] | undefined;
}

export type SocketTransportDecision =
  | { allowed: true; displayEligible: boolean }
  | {
      allowed: false;
      displayEligible: false;
      reason: "remote-address" | "host" | "origin" | "port";
    };

/** Validate before canonicalizing. A scoped address is not a bare IP literal. */
export function normalizeIpAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = value.trim();
  if (ip.includes("%")) return undefined;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return undefined;
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped?.[1] || !mapped[2]) return canonical;
  const hi = Number.parseInt(mapped[1], 16);
  const lo = Number.parseInt(mapped[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True for 127.0.0.0/8 and ::1 (input is expected to be normalized). */
export function isLoopbackIp(normalizedIp: string): boolean {
  if (normalizedIp === "::1") return true;
  if (isIP(normalizedIp) !== 4) return false;
  return normalizedIp.split(".", 1)[0] === "127";
}

interface Authority {
  hostname: string;
  port: number;
}

/**
 * Only localhost, canonical IPv4, bracketed IPv6, or — when
 * `panelHostname` is configured — that one exact name (case-insensitive,
 * normalized by the caller to lower case), each with an optional HTTP port.
 * No other names, wildcards or subdomains are authorities here.
 */
export function parseHostAuthority(value: unknown, panelHostname?: string): Authority | undefined {
  if (typeof value !== "string" || value.trim() !== value) return undefined;
  const match =
    /^(?:\[([0-9a-f:.]+)\]|(localhost|[0-9.]+|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local))(?::([0-9]+))?$/i.exec(
      value,
    );
  if (!match) return undefined;
  const [, v6, name, rawPort] = match;
  const port = rawPort === undefined ? 80 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  if (v6 !== undefined && isIP(v6) !== 6) return undefined;
  const lowered = name?.toLowerCase();
  if (lowered !== undefined && lowered.endsWith(".local")) {
    if (panelHostname === undefined || lowered !== panelHostname.toLowerCase()) return undefined;
    return { hostname: lowered, port };
  }
  const hostname = lowered === "localhost" ? "localhost" : normalizeIpAddress(v6 ?? name);
  return hostname === undefined ? undefined : { hostname, port };
}

/** True when this normalized arrival interface is excluded from panel admission. */
export function isExcludedLocalAddress(
  local: string | undefined,
  excluded: readonly string[] | undefined,
): boolean {
  return (
    local !== undefined && (excluded ?? []).some((entry) => normalizeIpAddress(entry) === local)
  );
}

/**
 * Parses a serialized http Origin (`http://authority`). The `null` origin,
 * other schemes, credentials, paths, queries and multiple values are
 * rejected. A missing port means the HTTP default port 80.
 */
export function parseOriginAuthority(
  value: unknown,
  panelHostname?: string,
): Authority | undefined {
  if (typeof value !== "string" || value.trim() !== value) return undefined;
  const match = /^http:\/\/([^\s/?#@\\,]+)$/i.exec(value);
  if (!match?.[1]) return undefined;
  return parseHostAuthority(match[1], panelHostname);
}

/**
 * Evaluates one transport observation against the exact allowed
 * combinations: loopback (or an explicitly listed development IP) +
 * loopback/own Host authority on the backend port or a known Vite port +
 * Origin, when present, exactly matching that Host authority.
 *
 * `displayEligible` is narrower than `allowed`: the control-panel Vite
 * port is a valid transport origin but never a display source, and listed
 * development IPs qualify only for direct backend connections.
 */
export function evaluateSocketTransport(facts: SocketTransportFacts): SocketTransportDecision {
  const deny = (reason: Extract<SocketTransportDecision, { allowed: false }>["reason"]) =>
    ({ allowed: false, displayEligible: false, reason }) as const;

  const remote = normalizeIpAddress(facts.remoteAddress);
  if (remote === undefined) return deny("remote-address");
  const loopback = isLoopbackIp(remote);
  const devListed =
    !loopback && facts.devDisplayIps.some((entry) => normalizeIpAddress(entry) === remote);
  if (!loopback && !devListed) return deny("remote-address");

  const host = parseHostAuthority(facts.host, facts.panelHostname);
  if (host === undefined) return deny("host");
  // The configured panel hostname is a network name only: a loopback peer
  // using it gets no local trust from it.
  const viaPanelHostname =
    facts.panelHostname !== undefined && host.hostname === facts.panelHostname.toLowerCase();
  if (loopback) {
    if (!LOOPBACK_HOSTNAMES.has(host.hostname)) return deny("host");
  } else {
    // The allow-list names the client. Host and Origin name the mirror:
    // either the arrival interface itself, or the one configured panel
    // hostname (which never makes a socket display-eligible below).
    const local = normalizeIpAddress(facts.localAddress);
    if (
      !local ||
      isLoopbackIp(local) ||
      isExcludedLocalAddress(local, facts.excludedLocalAddresses)
    )
      return deny("host");
    if (host.hostname !== local && !viaPanelHostname) return deny("host");
    if (facts.origin === undefined) return deny("origin");
  }

  const backendPort = facts.backendPort;
  if (backendPort === undefined || backendPort < 1) return deny("port");
  const direct = host.port === backendPort;
  const viaDisplayVite = loopback && host.port === DISPLAY_VITE_PORT;
  const viaPanelVite = loopback && host.port === CONTROL_PANEL_VITE_PORT;
  if (devListed && !direct) return deny("port");
  if (!direct && !viaDisplayVite && !viaPanelVite) return deny("port");

  if (facts.origin !== undefined) {
    const origin = parseOriginAuthority(facts.origin, facts.panelHostname);
    if (origin === undefined || origin.hostname !== host.hostname || origin.port !== host.port) {
      return deny("origin");
    }
  }

  return {
    allowed: true,
    displayEligible: !viaPanelHostname && (direct || viaDisplayVite),
  };
}

/**
 * Each request must first pass evaluateSocketTransport. A polling GET may
 * have no Origin even if the matching POST or WebSocket upgrade has one.
 * Bind the stable peer and validated authority, not the transient TCP port.
 */
export function matchesSocketSession(
  initial: SocketTransportFacts,
  current: SocketTransportFacts,
): boolean {
  const panelHostname = initial.panelHostname ?? current.panelHostname;
  const first = parseHostAuthority(initial.host, panelHostname);
  const next = parseHostAuthority(current.host, panelHostname);
  return (
    first !== undefined &&
    next !== undefined &&
    first.hostname === next.hostname &&
    first.port === next.port &&
    normalizeIpAddress(initial.remoteAddress) === normalizeIpAddress(current.remoteAddress) &&
    normalizeIpAddress(initial.localAddress) === normalizeIpAddress(current.localAddress)
  );
}

/**
 * Resolves the client role from the handshake query. The role counts only
 * when `kind` occurs exactly once in the raw request URL and parses to a
 * single known value; duplicates, arrays, mixed or unknown values yield
 * no role at all (and therefore no display stream and no test relay).
 */
export function resolveClientKind(queryKind: unknown, rawUrl: unknown): ClientKind | undefined {
  if (Array.isArray(queryKind)) return undefined;
  if (rawUrl === undefined) return isClientKind(queryKind) ? queryKind : undefined;
  if (typeof rawUrl !== "string" || !rawUrl) return undefined;
  try {
    const params = new URL(rawUrl, "http://internal.invalid").searchParams;
    const values = params.getAll("kind");
    for (const key of params.keys()) if (key.startsWith("kind[")) return undefined;
    if (values.length !== 1 || values[0] !== queryKind) return undefined;
    return isClientKind(queryKind) ? queryKind : undefined;
  } catch {
    return undefined;
  }
}
