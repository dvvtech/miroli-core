import { normalizeIpAddress } from "./display/access.js";

export interface ServerConfig {
  host: string;
  port: number;
  /** Explicit LAN address for the panel URL/QR; validated against real interfaces in app.ts. */
  panelAddress?: string | undefined;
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

  return { host, port, ...(panelAddress ? { panelAddress } : { panelAddress: undefined }) };
}
