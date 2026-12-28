import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import type { HealthResponse } from "@miroli/shared";
import {
  isClientKind,
  SOCKET_EVENTS,
  type ClientToServerEvents,
  type ScreenTestRequestPayload,
  type ServerToClientEvents,
  type SocketData,
} from "@miroli/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { Server } from "socket.io";
import packageJson from "../package.json" with { type: "json" };

export interface StaticDirs {
  controlPanelDir?: string;
  displayDir?: string;
}

export interface BuildAppOptions {
  logger?: boolean;
  staticDirs?: StaticDirs;
  version?: string;
}

export interface BuiltApp {
  app: FastifyInstance;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  version: string;
  close: () => Promise<void>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const version = options.version ?? packageJson.version;
  const app = Fastify({ logger: options.logger ?? true });

  app.get("/api/v1/health", async (): Promise<HealthResponse> => {
    return { status: "ok", version };
  });

  const { controlPanelDir, displayDir } = options.staticDirs ?? {};
  // Display is registered first: its "/display/" prefix is more specific
  // than the control-panel root, and exact API routes above win over both.
  if (displayDir && existsSync(displayDir)) {
    await app.register(fastifyStatic, {
      root: displayDir,
      prefix: "/display/",
      wildcard: true,
      list: false,
      decorateReply: false,
    });
  }
  if (controlPanelDir && existsSync(controlPanelDir)) {
    await app.register(fastifyStatic, {
      root: controlPanelDir,
      prefix: "/",
      wildcard: true,
      list: false,
      decorateReply: false,
    });
  }

  const io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    Record<string, never>,
    SocketData
  >(app.server);

  io.on("connection", (socket) => {
    const kind = socket.handshake.query.kind;
    const kindValue = Array.isArray(kind) ? kind[0] : kind;
    socket.data.clientKind = isClientKind(kindValue) ? kindValue : undefined;
    app.log.info({ socketId: socket.id, clientKind: socket.data.clientKind }, "socket connected");

    socket.on(SOCKET_EVENTS.screenTestRequest, (payload: ScreenTestRequestPayload) => {
      if (socket.data.clientKind !== "control-panel") {
        app.log.info(
          { socketId: socket.id, clientKind: socket.data.clientKind },
          "ignored screen test",
        );
        return;
      }
      const packet = {
        requestedAt: typeof payload?.requestedAt === "number" ? payload.requestedAt : Date.now(),
      };
      for (const client of io.sockets.sockets.values()) {
        if (client.data.clientKind === "display") {
          client.emit(SOCKET_EVENTS.screenTest, packet);
        }
      }
    });

    socket.on("disconnect", () => {
      app.log.info(
        { socketId: socket.id, clientKind: socket.data.clientKind },
        "socket disconnected",
      );
    });
  });

  // Idempotent: concurrent/repeated close() calls share one shutdown.
  // io.disconnectSockets(true) is intentionally NOT used: it delivers
  // "io server disconnect" to clients, after which socket.io-client
  // disables automatic reconnection (socket.active === false).
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async (): Promise<void> => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await app.close();
    })();
    return closing;
  };

  return { app, io, version, close };
}
