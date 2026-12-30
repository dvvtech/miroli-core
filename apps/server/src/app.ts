import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import fastifyStatic from "@fastify/static";
import type { ConfigurationActionErrorResponse, HealthResponse } from "@miroli/shared";
import {
  SOCKET_EVENTS,
  type ClientToServerEvents,
  type ScreenTestRequestPayload,
  type ServerToClientEvents,
  type SocketData,
} from "@miroli/shared";
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import { Server, type Socket } from "socket.io";
import { matchesSocketSession, type SocketTransportFacts } from "./display/access.js";
import packageJson from "../package.json" with { type: "json" };
import {
  ConfigurationManager,
  ConfigurationStorage,
  resolveDataDir,
} from "./configuration/index.js";
import { parseDevDisplayIps } from "./config.js";
import { toConfigurationStatusResponse } from "./configurationStatus.js";
import {
  attachDisplayCommands,
  attachDisplayDelivery,
  attachDisplayDiagnostics,
  createDisplayCommands,
  createDisplayDiagnosticsStore,
  createDisplayStateService,
  evaluateSocketTransport,
  resolveClientKind,
  type DisplayCommands,
  type DisplayDiagnosticsStore,
  type DisplayStateService,
} from "./display/index.js";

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
  /**
   * Only in development: override the test display IPs. Defaults to
   * `parseDevDisplayIps()` (empty outside `NODE_ENV=development`).
   */
  devDisplayIps?: readonly string[];
}

export interface BuiltApp {
  app: FastifyInstance;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  version: string;
  configurationManager: ConfigurationManager;
  /** In-memory display state source for delivery (tests/internal commands). */
  displayStateService: DisplayStateService;
  /** In-memory per-connection Display diagnostics (MC-003H3, internal only). */
  displayDiagnostics: DisplayDiagnosticsStore;
  /** Internal targeted widget restarts (MC-003H4); no network entry point. */
  displayCommands: DisplayCommands;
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

  // One display state service per app instance, created only after the
  // startup load and successful static registration, before any socket
  // can connect. If wiring the transport below fails, its subscription
  // on the manager is released again.
  const displayStateService = createDisplayStateService(configurationManager);
  const displayDiagnostics = createDisplayDiagnosticsStore({
    onLog: (reason) => app.log.warn({ diagnosticsReason: reason }, "display diagnostics rejected"),
  });
  const displayCommands = createDisplayCommands(displayDiagnostics, {
    currentState: () => displayStateService.getSnapshot(),
  });
  const devDisplayIps =
    process.env.NODE_ENV === "development"
      ? [...(options.devDisplayIps ?? parseDevDisplayIps())]
      : [];
  const getBackendPort = (): number | undefined => {
    const address = app.server.address();
    return address !== null && typeof address === "object" ? address.port : undefined;
  };
  const sessions = new Map<string, SocketTransportFacts>();
  const transportFacts = (request: IncomingMessage): SocketTransportFacts => ({
    remoteAddress: request.socket.remoteAddress,
    localAddress: request.socket.localAddress,
    host: request.headers.host,
    origin: request.headers.origin,
    backendPort: getBackendPort(),
    devDisplayIps,
  });
  let deliveryClosing = false;

  let io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  try {
    io = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(
      app.server,
    );

    // Keep Engine.IO's own generator. Bind its result to the original request
    // without accessing any private socket fields or logging session IDs.
    const sessionIds = new WeakMap<IncomingMessage, string>();
    const generateId = io.engine.generateId.bind(io.engine);
    io.engine.generateId = async (request) => {
      const id = await generateId(request);
      sessionIds.set(request, id);
      return id;
    };

    // Per-request transport policy (D9): Engine.IO middleware runs for
    // every HTTP request — initial handshake, each polling request and
    // the WebSocket upgrade — so a later request with a forbidden
    // address, Host or Origin cannot draw data from an admitted session.
    // Successful connection alone never grants display snapshots; that
    // admission is decided per socket below.
    io.engine.use(
      (request: IncomingMessage, _response: ServerResponse, next: (err?: unknown) => void) => {
        if (deliveryClosing) return next(new Error("socket transport is closing"));
        const facts = transportFacts(request);
        const deny = () => next(new Error("socket transport forbidden"));
        if (!evaluateSocketTransport(facts).allowed) return deny();
        // Node may collapse repeated Host headers in request.headers.
        const headers = request.headersDistinct;
        if (headers.host?.length !== 1 || (headers.origin?.length ?? 0) > 1) return deny();
        let ids: string[];
        try {
          ids = new URL(request.url ?? "", "http://internal.invalid").searchParams.getAll("sid");
        } catch {
          return deny();
        }
        if (ids.length > 0) {
          const first = ids.length === 1 && ids[0] ? sessions.get(ids[0]) : undefined;
          if (!first || !matchesSocketSession(first, facts)) return deny();
        }
        next();
      },
    );

    // Bind before the first Socket.IO packet, not only after namespace connect.
    io.engine.on("connection", (connection: Socket["conn"]) => {
      if (deliveryClosing) return;
      const id = sessionIds.get(connection.request);
      if (!id) return;
      sessions.set(id, transportFacts(connection.request));
      connection.once("close", () => sessions.delete(id));
    });

    io.on("connection", (socket) => {
      const kind = resolveClientKind(socket.handshake.query.kind, socket.request.url);
      socket.data.clientKind = kind;
      app.log.info({ socketId: socket.id, clientKind: socket.data.clientKind }, "socket connected");

      // Display delivery is admitted separately from role recognition and
      // re-evaluated against the original handshake facts before every
      // emission (first snapshot included). Non-display and ineligible
      // sockets get no subscription at all.
      let cleanupDelivery: (() => void) | undefined;
      let cleanupDiagnostics: (() => void) | undefined;
      let cleanupCommands: (() => void) | undefined;
      if (kind === "display") {
        const id = sessionIds.get(socket.request);
        const canDeliver = (): boolean => {
          const facts = id ? sessions.get(id) : undefined;
          return (
            !deliveryClosing &&
            socket.connected &&
            facts !== undefined &&
            evaluateSocketTransport({ ...facts, backendPort: getBackendPort() }).displayEligible
          );
        };
        if (canDeliver()) {
          // Diagnostics reception is installed before the first state
          // emission (H-D6): the connection exists, its handlers are
          // bound, and only then does delivery synchronously install
          // the expected pair before every send.
          const diagnosticsConnection = displayDiagnostics.createConnection({
            canParticipate: canDeliver,
            sendResync: (payload) => {
              if (!canDeliver()) return;
              socket.emit(SOCKET_EVENTS.displayDiagnosticsResync, payload);
            },
          });
          cleanupDiagnostics = attachDisplayDiagnostics(socket, diagnosticsConnection);
          // Restart handlers are bound to this socket's own key before
          // the first state emission (MC-003H4); the transport re-checks
          // the same G-D9 admission before every command emission.
          cleanupCommands = attachDisplayCommands(
            socket,
            displayCommands,
            diagnosticsConnection.key,
            canDeliver,
          );
          cleanupDelivery = attachDisplayDelivery(socket, displayStateService, canDeliver, {
            onBeforeSend: (state) => diagnosticsConnection.noteSent(state),
            onSendFailed: (state) => diagnosticsConnection.noteSentFailed(state),
          });
        }
      }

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
        cleanupCommands?.();
        cleanupDelivery?.();
        cleanupDiagnostics?.();
        app.log.info(
          { socketId: socket.id, clientKind: socket.data.clientKind },
          "socket disconnected",
        );
      });
    });
  } catch (error) {
    displayCommands.destroy();
    displayDiagnostics.destroy();
    displayStateService.destroy();
    throw error;
  }

  // Idempotent: concurrent/repeated close() calls share one shutdown.
  // io.disconnectSockets(true) is intentionally NOT used: it delivers
  // "io server disconnect" to clients, after which socket.io-client
  // disables automatic reconnection (socket.active === false).
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async (): Promise<void> => {
      // Stop new delivery and registrations first: the service drops its
      // manager subscription and every per-socket listener exactly once,
      // so a retry finishing after this point cannot revive delivery.
      deliveryClosing = true;
      sessions.clear();
      displayCommands.destroy();
      displayDiagnostics.destroy();
      displayStateService.destroy();
      io.removeAllListeners("connection");
      // A user-triggered retry in flight is awaited, never abandoned.
      if (activeRetry) await activeRetry.catch(() => undefined);
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await app.close();
    })();
    return closing;
  };

  return {
    app,
    io,
    version,
    configurationManager,
    displayStateService,
    displayDiagnostics,
    displayCommands,
    close,
  };
}
