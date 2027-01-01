import { normalizeIpAddress } from "./display/access.js";

export interface ServerConfig {
  host: string;
  port: number;
  /** Explicit LAN address for the panel URL/QR; validated against real interfaces in app.ts. */
  panelAddress?: string | undefined;
  /**
   * Optional single additional local (.local) panel hostname, normalized to
   * lower case. It is only a name the transport may accept — never proof
   * that mDNS publication actually works (MC-003J5B).
   */
  panelHostname?: string | undefined;
  /** Exact LAN interface addresses excluded from panel/network admission (e.g. a Setup AP). */
  excludedPanelAddresses?: string[] | undefined;
}

/**
 * Parses/normalizes `MIROLI_PANEL_HOSTNAME`: exactly one label under
 * `.local` (`miroli-e406.local`). Case is normalized to lower case.
 * URLs, paths, queries, userinfo, ports, wildcards, arbitrary domains and
 * extra subdomains are rejected. An empty value means "unset".
 */
export function parsePanelHostname(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const normalized = trimmed.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(normalized)) {
    throw new Error(
      "Invalid MIROLI_PANEL_HOSTNAME: expected a single *.local hostname without port, path or wildcard",
    );
  }
  return normalized;
}

/**
 * Parses `MIROLI_PANEL_EXCLUDED_ADDRESSES`: a comma-separated list of exact
 * IPv4 interface addresses (for example a Setup AP address such as
 * 192.168.4.1) that must never become a preferred panel address or admit
 * network panel traffic. Invalid entries are a startup error, not silently
 * dropped, so a typo cannot quietly widen network admission.
 */
export function parsePanelExcludedAddresses(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const result: string[] = [];
  for (const entry of value.split(",")) {
    const ip = normalizeIpAddress(entry);
    if (ip === undefined || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
      throw new Error(
        "Invalid MIROLI_PANEL_EXCLUDED_ADDRESSES: expected a comma-separated list of exact IPv4 addresses",
      );
    }
    if (!result.includes(ip)) result.push(ip);
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Exact extra display IPs for the isolated development test network
 * (MC-003G3): honoured only when `NODE_ENV=development`. The value is a
 * comma-separated list of exact IP addresses — no wildcards, no subnets,
 * never taken from a query. Invalid entries are dropped (fail closed:
 * a mistyped list grants nothing) and the result is deduplicated.
 */
export function parseDevDisplayIps(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== "development") return [];
  const raw = env.MIROLI_DEV_DISPLAY_IPS ?? "";
  const result: string[] = [];
  for (const entry of raw.split(",")) {
    const ip = normalizeIpAddress(entry);
    if (ip !== undefined && !result.includes(ip)) result.push(ip);
  }
  return result;
}

export function parseServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = env.HOST ?? "127.0.0.1";
  if (host.trim() === "" || /\s/.test(host)) {
    throw new Error(`Invalid HOST "${host}": host must be a non-empty value without whitespace`);
  }

  const rawPort = env.PORT ?? "3000";
  if (!/^\d+$/.test(rawPort.trim())) {
    throw new Error(`Invalid PORT "${rawPort}": port must be an integer between 0 and 65535`);
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}": port must be an integer between 0 and 65535`);
  }

  const panelAddress = env.MIROLI_PANEL_ADDRESS?.trim();
  if (panelAddress !== undefined && panelAddress !== "" && /\s/.test(panelAddress)) {
    throw new Error("Invalid MIROLI_PANEL_ADDRESS: address must not contain whitespace");
  }

  const panelHostname = parsePanelHostname(env.MIROLI_PANEL_HOSTNAME);
  const excludedPanelAddresses = parsePanelExcludedAddresses(env.MIROLI_PANEL_EXCLUDED_ADDRESSES);

  return {
    host,
    port,
    ...(panelAddress ? { panelAddress } : { panelAddress: undefined }),
    ...(panelHostname ? { panelHostname } : { panelHostname: undefined }),
    ...(excludedPanelAddresses
      ? { excludedPanelAddresses }
      : { excludedPanelAddresses: undefined }),
  };
}
