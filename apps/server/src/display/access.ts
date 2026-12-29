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

import { isClientKind, type ClientKind } from "@miroli/shared";

/** Vite dev/preview ports from the workspace configs (5173 panel, 5174 display). */
export const CONTROL_PANEL_VITE_PORT = 5173;
export const DISPLAY_VITE_PORT = 5174;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

export interface SocketTransportFacts {
  remoteAddress: unknown;
  host: unknown;
  origin: unknown;
  /** Actual listening port of this backend; undefined before listen/after close. */
  backendPort: number | undefined;
  /** Exact extra display IPs, honoured only in development mode (already filtered). */
  devDisplayIps: readonly string[];
}

export type SocketTransportDecision =
  | { allowed: true; displayEligible: boolean }
  | {
      allowed: false;
      displayEligible: false;
      reason: "remote-address" | "host" | "origin" | "port";
    };

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Normalizes a socket remote address: trims/lowercases, unwraps
 * IPv4-mapped IPv6 (`::ffff:a.b.c.d` and `::ffff:xxxx:xxxx`) and maps the
 * long `::1` spelling to `::1`. Returns undefined for anything else.
 */
export function normalizeIpAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = value.trim().toLowerCase();
  if (ip === "") return undefined;
  if (ip.startsWith("::ffff:")) {
    const rest = ip.slice("::ffff:".length);
    if (isValidIpv4(rest)) return rest;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex?.[1] !== undefined && hex[2] !== undefined) {
      const hi = Number.parseInt(hex[1], 16);
      const lo = Number.parseInt(hex[2], 16);
      return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    return undefined;
  }
  if (ip === "0:0:0:0:0:0:0:1") return "::1";
  if (isValidIpv4(ip)) return ip;
  // IPv6 literal: hex groups, colons and optionally one `::` compression.
  if (/^[0-9a-f:]+$/.test(ip) && ip.includes(":")) return ip;
  return undefined;
}

/** True for 127.0.0.0/8 and ::1 (input is expected to be normalized). */
export function isLoopbackIp(normalizedIp: string): boolean {
  if (normalizedIp === "::1") return true;
  if (!isValidIpv4(normalizedIp)) return false;
  return normalizedIp.split(".", 1)[0] === "127";
}

interface Authority {
  hostname: string;
  port: number;
}

function parsePort(text: string | undefined): number | undefined {
  if (text === undefined || text === "") return 80;
  if (!/^\d+$/.test(text)) return undefined;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function isValidHostname(name: string): boolean {
  if (name === "localhost") return true;
  if (isValidIpv4(name)) return true;
  return name.includes(":") && /^[0-9a-f:]+$/.test(name);
}

/**
 * Parses a single Host authority (`name`, `name:port`, `[v6]`, `[v6]:port`).
 * A missing port means the HTTP default port 80. Anything with whitespace,
 * separators, userinfo or multiple values is rejected.
 */
export function parseHostAuthority(value: unknown): Authority | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "" || /[\s,/?#@\\]/.test(text)) return undefined;
  let hostname: string;
  let portText: string | undefined;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) return undefined;
    hostname = text.slice(1, close).toLowerCase();
    const rest = text.slice(close + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return undefined;
      portText = rest.slice(1);
    }
  } else {
    if (text.includes("[") || text.includes("]")) return undefined;
    const colon = text.lastIndexOf(":");
    if (colon >= 0 && !text.slice(0, colon).includes(":")) {
      hostname = text.slice(0, colon).toLowerCase();
      portText = text.slice(colon + 1);
    } else {
      hostname = text.toLowerCase();
    }
  }
  if (!isValidHostname(hostname)) return undefined;
  const port = parsePort(portText);
  return port === undefined ? undefined : { hostname, port };
}

/**
 * Parses a serialized http Origin (`http://authority`). The `null` origin,
 * other schemes, credentials, paths, queries and multiple values are
 * rejected. A missing port means the HTTP default port 80.
 */
export function parseOriginAuthority(value: unknown): Authority | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^http:\/\/([^\s/?#@\\,]+)$/i.exec(value.trim());
  if (!match?.[1]) return undefined;
  return parseHostAuthority(match[1]);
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

  const host = parseHostAuthority(facts.host);
  if (host === undefined) return deny("host");
  if (!LOOPBACK_HOSTNAMES.has(host.hostname) && host.hostname !== remote) return deny("host");

  const backendPort = facts.backendPort;
  if (backendPort === undefined || backendPort < 1) return deny("port");
  const direct = host.port === backendPort;
  const viaDisplayVite = loopback && host.port === DISPLAY_VITE_PORT;
  const viaPanelVite = loopback && host.port === CONTROL_PANEL_VITE_PORT;
  if (devListed && !direct) return deny("port");
  if (!direct && !viaDisplayVite && !viaPanelVite) return deny("port");

  if (facts.origin !== undefined) {
    const origin = parseOriginAuthority(facts.origin);
    if (origin === undefined || origin.hostname !== host.hostname || origin.port !== host.port) {
      return deny("origin");
    }
  }

  return { allowed: true, displayEligible: direct || viaDisplayVite };
}

/**
 * Resolves the client role from the handshake query. The role counts only
 * when `kind` occurs exactly once in the raw request URL and parses to a
 * single known value; duplicates, arrays, mixed or unknown values yield
 * no role at all (and therefore no display stream and no test relay).
 */
export function resolveClientKind(queryKind: unknown, rawUrl: unknown): ClientKind | undefined {
  if (Array.isArray(queryKind)) return undefined;
  let rawValues: string[] = [];
  if (typeof rawUrl === "string" && rawUrl !== "") {
    try {
      rawValues = new URL(rawUrl, "http://internal.invalid").searchParams.getAll("kind");
    } catch {
      return undefined;
    }
  }
  if (rawValues.length > 1) return undefined;
  const candidate = rawValues.length === 1 ? rawValues[0] : queryKind;
  return isClientKind(candidate) ? candidate : undefined;
}
