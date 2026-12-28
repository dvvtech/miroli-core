import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import type { ConfigurationActionErrorResponse, HealthResponse } from "@miroli/shared";
import {
  isClientKind,
  SOCKET_EVENTS,
  type ClientToServerEvents,
  type ScreenTestRequestPayload,
  type ServerToClientEvents,
  type SocketData,
} from "@miroli/shared";
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import { Server } from "socket.io";
import packageJson from "../package.json" with { type: "json" };
import {
  ConfigurationManager,
  ConfigurationStorage,
  resolveDataDir,
} from "./configuration/index.js";
import { toConfigurationStatusResponse } from "./configurationStatus.js";

export interface StaticDirs {
  controlPanelDir?: string;
  displayDir?: string;
}

export interface BuildAppOptions {
  logger?: boolean;
  staticDirs?: StaticDirs;
  version?: string;
  /** Shared manager for this app instance; the startup load runs on it. */
  configurationManager?: ConfigurationManager;
  /** Data directory for the internally created manager (tests). */
  dataDir?: string;
}

export interface BuiltApp {
  app: FastifyInstance;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  version: string;
  configurationManager: ConfigurationManager;
  close: () => Promise<void>;
}

const ACTION_ERRORS = {
  forbidden: { status: 403, code: "forbidden" },
  unsupportedMediaType: { status: 415, code: "unsupported-media-type" },
  invalidBody: { status: 400, code: "invalid-body" },
  retryNotAllowed: { status: 409, code: "retry-not-allowed" },
  retryInProgress: { status: 409, code: "retry-in-progress" },
} as const satisfies Record<
  string,
  { status: number; code: ConfigurationActionErrorResponse["code"] }
>;

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const version = options.version ?? packageJson.version;
  const app = Fastify({
    // Fastify logs incoming requests before the handler can reject query parameters.
    logger:
      options.logger === false
        ? false
        : {
            serializers: {
              req: (request: FastifyRequest) => ({
                method: request.method,
                url: request.url.split("?", 1)[0] ?? "",
              }),
            },
          },
  });
  const configurationManager =
    options.configurationManager ??
    new ConfigurationManager(new ConfigurationStorage(options.dataDir ?? resolveDataDir()));

  // Configuration routes never leak exception text, stacks or file data.
  const configurationError: NonNullable<Parameters<typeof app.setErrorHandler>[0]> = (
    error,
    _request,
    reply,
  ) => {
    reply.header("Cache-Control", "no-store");
    const status =
      typeof error === "object" && error !== null && "statusCode" in error
        ? error.statusCode
        : undefined;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const kind = status === 415 ? ACTION_ERRORS.unsupportedMediaType : ACTION_ERRORS.invalidBody;
      return reply.status(status).send({ code: kind.code });
    }
    app.log.warn({ statusCode: 500 }, "configuration request failed");
    return reply.status(500).send({ code: "configuration-error" });
  };

  let retryInProgress = false;
  let activeRetry: Promise<void> | undefined;

  app.get("/api/v1/health", async (): Promise<HealthResponse> => {
    return { status: "ok", version };
  });

  app.get(
    "/api/v1/configuration/status",
    { errorHandler: configurationError },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return toConfigurationStatusResponse(configurationManager.getSnapshot());
    },
  );

  const retryOptions = {
    errorHandler: configurationError,
    // Check access and media type before the default Fastify JSON parser runs.
    onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("Cache-Control", "no-store");
      if (request.headers["x-miroli-action"] !== "retry")
        return reply.code(403).send({ code: ACTION_ERRORS.forbidden.code });
      const mediaType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json")
        return reply.code(415).send({ code: ACTION_ERRORS.unsupportedMediaType.code });
    },
  };
  app.post("/api/v1/configuration/retry", retryOptions, async (request, reply) => {
    const fail = (kind: (typeof ACTION_ERRORS)[keyof typeof ACTION_ERRORS]) => {
      reply.header("Cache-Control", "no-store");
      return reply.status(kind.status).send({ code: kind.code });
    };
    // All checks below run synchronously until the busy flag is set, so a
    // concurrent retry observes it immediately.
    if (
      request.query !== null &&
      typeof request.query === "object" &&
      Object.keys(request.query).length > 0
    ) {
      return fail(ACTION_ERRORS.invalidBody);
    }
    const parsed = request.body;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length > 0
    ) {
      return fail(ACTION_ERRORS.invalidBody);
    }
    const current = toConfigurationStatusResponse(configurationManager.getSnapshot());
    if (!current.canRetry) return fail(ACTION_ERRORS.retryNotAllowed);
    if (retryInProgress) return fail(ACTION_ERRORS.retryInProgress);
    retryInProgress = true;
    const retry = (async (): Promise<void> => {
      try {
        await configurationManager.load({ allowInitialization: false });
      } finally {
        retryInProgress = false;
        activeRetry = undefined;
      }
    })();
    activeRetry = retry;
    await retry;
    reply.header("Cache-Control", "no-store");
    return toConfigurationStatusResponse(configurationManager.getSnapshot());
  });

  // Exactly one startup load before requests are accepted; a recovery
  // result still serves health, static files and Socket.IO.
  await configurationManager.load({ allowInitialization: false });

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
      // A user-triggered retry in flight is awaited, never abandoned.
      if (activeRetry) await activeRetry.catch(() => undefined);
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await app.close();
    })();
    return closing;
  };

  return { app, io, version, configurationManager, close };
}
