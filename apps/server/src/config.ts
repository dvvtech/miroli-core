export interface ServerConfig {
  host: string;
  port: number;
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

  return { host, port };
}
