import type { IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const backendOrigin = process.env.MIROLI_BACKEND_ORIGIN ?? "http://127.0.0.1:3000";

/**
 * Entry guard for the proxied Socket.IO route (MC-003G3, D9). The Vite
 * proxy `bypass` hook runs before forwarding for both HTTP polling and
 * WebSocket upgrade requests, i.e. while the original client address,
 * Host and Origin are still visible. Only loopback clients with a
 * loopback Host matching this server's actual port are proxied; an
 * Origin, when present, must match that Host authority exactly. On top
 * of that, this panel entry point must never open the display stream:
 * an initial handshake carrying `kind=display` is refused here (the
 * backend additionally never treats this port as a display source), so
 * polling without an Origin cannot smuggle a display role through the
 * panel proxy either. Subsequent polling requests of an admitted
 * session carry no `kind` and pass the address/Host/Origin checks.
 */
function parseAuthority(value: string): { hostname: string; port: number } | undefined {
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
    const colon = text.lastIndexOf(":");
    if (colon >= 0 && !text.slice(0, colon).includes(":")) {
      hostname = text.slice(0, colon).toLowerCase();
      portText = text.slice(colon + 1);
    } else {
      hostname = text.toLowerCase();
    }
  }
  if (!/^\d+$/.test(portText ?? "80")) return undefined;
  const port = Number(portText ?? "80");
  return port >= 1 && port <= 65535 ? { hostname, port } : undefined;
}

function isLoopbackAddress(value: string | undefined): boolean {
  if (value === undefined) return false;
  const ip = value
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  return ip === "::1" || ip === "0:0:0:0:0:0:0:1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function requestsDisplayKind(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    return new URL(url, "http://internal.invalid").searchParams.getAll("kind").includes("display");
  } catch {
    return true;
  }
}

function isAllowedSocketProxyRequest(request: IncomingMessage): boolean {
  if (requestsDisplayKind(request.url)) return false;
  if (!isLoopbackAddress(request.socket?.remoteAddress)) return false;
  const hostHeader = request.headers.host;
  if (typeof hostHeader !== "string") return false;
  const host = parseAuthority(hostHeader);
  if (host === undefined) return false;
  if (!["127.0.0.1", "localhost", "::1"].includes(host.hostname)) return false;
  if (host.port !== request.socket?.localPort) return false;
  const origin = request.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== "string") return false;
    const parsed = /^http:\/\/([^\s/?#@\\,]+)$/i.exec(origin.trim())?.[1];
    const originAuthority = parsed === undefined ? undefined : parseAuthority(parsed);
    if (
      originAuthority === undefined ||
      originAuthority.hostname !== host.hostname ||
      originAuthority.port !== host.port
    ) {
      return false;
    }
  }
  return true;
}

/**
 * /api entry guard (MC-003I2-R1): same loopback+Host+Origin bound as the
 * socket route. The backend still decides rights; this only stops the
 * dev proxy from forwarding non-loopback or mismatched requests.
 */
function isAllowedApiProxyRequest(request: IncomingMessage): boolean {
  return isAllowedSocketProxyRequest(request);
}

const proxy = {
  "/api": {
    target: backendOrigin,
    changeOrigin: true,
    bypass: (request: IncomingMessage): false | undefined =>
      isAllowedApiProxyRequest(request) ? undefined : false,
  },
  "/socket.io": {
    target: backendOrigin,
    // Preserve the original Host/Origin for the backend D9 combination
    // check instead of rewriting them to the backend authority.
    changeOrigin: false,
    ws: true,
    bypass: (request: IncomingMessage): false | undefined =>
      isAllowedSocketProxyRequest(request) ? undefined : false,
  },
};

export default defineConfig({
  base: "/",
  plugins: [vue()],
  resolve: {
    alias: {
      "@miroli/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy,
  },
  preview: {
    host: "127.0.0.1",
    port: 5173,
    proxy,
  },
});
