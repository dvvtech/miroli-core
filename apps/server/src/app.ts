import { existsSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import fastifyStatic from "@fastify/static";
import type {
  AccessChangedPayload,
  AccessErrorCode as AccessHttpErrorCode,
  AccessErrorResponse,
  AccessSessionResponse,
  ConfigurationActionErrorResponse,
  HealthResponse,
  MiroliConfiguration,
} from "@miroli/shared";
import {
  SOCKET_EVENTS,
  type ClientToServerEvents,
  type ScreenTestRequestPayload,
  type ServerToClientEvents,
  type SocketData,
} from "@miroli/shared";
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import { Server, type Socket } from "socket.io";
import {
  matchesSocketSession,
  normalizeIpAddress,
  type SocketTransportFacts,
} from "./display/access.js";
import {
  ACCESS_FILE_NAME,
  AccessService,
  AccessStorage,
  type AccessPermission,
  type AccessResult,
} from "./access/index.js";
import {
  ACCESS_ACTION_VALUE,
  RedeemThrottle,
  clearSessionCookieValue,
  evaluateHttpTransport,
  isDirectLocalSocket,
  isNetworkSocketTransport,
  ConcurrencyLimiter,
  parseSessionCookie,
  selectPanelUrls,
  sessionCookieValue,
  type HttpTransportFacts,
} from "./access/transport.js";
import packageJson from "../package.json" with { type: "json" };
import {
  ConfigurationManager,
  ConfigurationStorage,
  panelChangesAdminSections,
  parseConfiguration,
  resolveDataDir,
  validateCandidateWidgets,
} from "./configuration/index.js";
import { parseDevDisplayIps, parsePanelExcludedAddresses, parsePanelHostname } from "./config.js";
import { toConfigurationStatusResponse } from "./configurationStatus.js";
import {
  attachDisplayCommands,
  attachDisplayDelivery,
  attachDisplayDiagnostics,
  createDisplayCommands,
  createDisplayDiagnosticsStore,
  createDisplayStateService,
  createPageController,
  evaluateSocketTransport,
  resolveClientKind,
  type DisplayCommands,
  type DisplayDiagnosticsStore,
  type DisplayStateService,
  type PageController,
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
  /** Explicit access store path; defaults to `<dataDir>/access/access.json`. */
  accessStoragePath?: string;
  /** Explicit LAN address for the panel URL shown on the local screen. */
  panelAddress?: string | undefined;
  /**
   * Single additional local panel hostname (MC-003J5B), e.g.
   * `miroli-e406.local`. Validated/normalized here; an invalid value
   * fails app construction. It grants network panel transport only.
   */
  panelHostname?: string | undefined;
  /** Exact LAN addresses excluded from panel admission/preference (e.g. a Setup AP). */
  panelExcludedAddresses?: readonly string[] | undefined;
}

export interface BuiltApp {
  app: FastifyInstance;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  version: string;
  configurationManager: ConfigurationManager;
  /** In-memory display state source for delivery (tests/internal commands). */
  displayStateService: DisplayStateService;
  /** Single current-page / auto-rotation controller (MC-004A, internal). */
  pageController: PageController;
  /** In-memory per-connection Display diagnostics (MC-003H3, internal only). */
  displayDiagnostics: DisplayDiagnosticsStore;
  /** Internal targeted widget restarts (MC-003H4); no network entry point. */
  displayCommands: DisplayCommands;
  /** The one access service of this instance (MC-003I2, internal). */
  accessService: AccessService;
  accessStoragePath: string;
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
  const panelHostname = parsePanelHostname(options.panelHostname);
  const excludedPanelAddresses = parsePanelExcludedAddresses(
    options.panelExcludedAddresses?.join(","),
  );
  const version = options.version ?? packageJson.version;
  const app = Fastify({
    bodyLimit: 16_384,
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

  // One access service per instance (MC-003I2), opened before any request
  // is admitted. Its store lives in a dedicated `access/` subdirectory of
  // the data directory — never the configuration document itself — and an
  // injected manager or temporary dataDir therefore never reads any
  // owner profile outside that explicit location.
  const accessStoragePath =
    options.accessStoragePath ??
    join(options.dataDir ?? configurationManager.dataDirectory, "access", ACCESS_FILE_NAME);
  const accessService = new AccessService({
    storage: new AccessStorage(accessStoragePath),
  });
  await accessService.open();
  const getBackendPort = (): number | undefined => {
    const address = app.server.address();
    return address !== null && typeof address === "object" ? address.port : undefined;
  };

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
  // `pageController` is created below, after the startup load; route
  // handlers above only run once requests are served, by then it exists.

  // ---------------------------------------------------------- access (I2)
  const redeemThrottle = new RedeemThrottle();
  const headerCount = (request: FastifyRequest, name: string): number => {
    const distinct = request.raw.headersDistinct?.[name];
    if (distinct !== undefined) return distinct.length;
    return request.headers[name] === undefined ? 0 : 1;
  };
  const httpFacts = (request: FastifyRequest): HttpTransportFacts => ({
    remoteAddress: request.socket.remoteAddress,
    localAddress: request.socket.localAddress,
    host: request.headers.host,
    origin: request.headers.origin,
    backendPort: getBackendPort(),
    hostCount: headerCount(request, "host"),
    originCount: headerCount(request, "origin"),
    panelHostname,
    excludedLocalAddresses: excludedPanelAddresses,
  });
  const cookieOf = (request: FastifyRequest) => parseSessionCookie(request.headers.cookie);
  const sessionSecretOf = (request: FastifyRequest): string | undefined => {
    const parsed = cookieOf(request);
    return parsed.state === "present" ? parsed.secret : undefined;
  };
  const hasInvalidCookie = (request: FastifyRequest): boolean =>
    cookieOf(request).state === "invalid";
  const hasAccess = (request: FastifyRequest, permission: AccessPermission): boolean =>
    accessService.hasPermission(accessService.authenticate(sessionSecretOf(request)), permission);
  const accessErrorStatus: Record<string, number> = {
    forbidden: 403,
    "access-unavailable": 503,
    "unsupported-media-type": 415,
    "invalid-body": 400,
    "not-opened": 503,
    closed: 503,
    "storage-blocked": 503,
    destroyed: 503,
    "sole-owner": 409,
    "not-found": 404,
    "invalid-name": 400,
    "invalid-target": 409,
    "invite-unavailable": 409,
    "invite-expired": 409,
    "invite-already-active": 409,
    "invalid-pin": 401,
    "pin-rate-limited": 429,
    "device-limit": 409,
    "storage-not-committed": 503,
    "transfer-already-pending": 409,
    "transfer-unavailable": 409,
    "too-many-requests": 429,
  };
  const sendAccessError = (
    reply: FastifyReply,
    code: AccessHttpErrorCode,
    extra: Partial<AccessErrorResponse> = {},
  ): FastifyReply => {
    reply.header("Cache-Control", "no-store");
    const body: AccessErrorResponse = { code, ...extra };
    return reply.status(accessErrorStatus[code] ?? 500).send(body);
  };
  const sendServiceError = <T>(
    reply: FastifyReply,
    result: AccessResult<T>,
  ): result is Extract<AccessResult<T>, { ok: false }> => {
    if (result.ok) return false;
    const { code, attemptsRemaining, lockoutUntil, expiresAt } = result.error;
    const mapped: Record<string, AccessErrorResponse["code"]> = {
      "not-opened": "access-unavailable",
      closed: "access-unavailable",
      "storage-blocked": "access-unavailable",
      destroyed: "access-unavailable",
    };
    sendAccessError(reply, mapped[code] ?? (code as AccessErrorResponse["code"]), {
      ...(attemptsRemaining !== undefined ? { attemptsRemaining } : {}),
      ...(lockoutUntil !== undefined ? { lockoutUntil } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    return true;
  };
  const isExactBody = (body: unknown, keys: readonly string[]): body is Record<string, unknown> =>
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).length === keys.length &&
    keys.every((key) => Object.hasOwn(body, key));
  const hasNoQuery = (request: FastifyRequest): boolean =>
    request.query !== null &&
    typeof request.query === "object" &&
    Object.keys(request.query).length === 0;
  // Bounded concurrent access operations (MC-003I2-R1): the service
  // queue is serial, so overload must be shed at the gate with a clean
  // 429 instead of growing the queue. Slots release on response.
  const accessLimiter = new ConcurrencyLimiter(16);
  const limitedRequests = new WeakSet<object>();
  app.addHook("onResponse", async (request) => {
    if (limitedRequests.delete(request)) accessLimiter.release();
  });
  const limitGate = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!accessLimiter.tryAcquire()) {
      void sendAccessError(reply, "too-many-requests");
      return;
    }
    limitedRequests.add(request);
    reply.raw.once("close", () => {
      if (limitedRequests.delete(request)) accessLimiter.release();
    });
  };
  let notifyAccessChanged: (reason: AccessChangedPayload["reason"]) => void = () => undefined;
  let inviteExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let transferExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleTransferExpiryNotify = (expiresAt: string): void => {
    if (transferExpiryTimer !== undefined) clearTimeout(transferExpiryTimer);
    const delay = Math.max(0, Date.parse(expiresAt) - Date.now() + 50);
    transferExpiryTimer = setTimeout(() => {
      transferExpiryTimer = undefined;
      notifyAccessChanged("transfer-changed");
    }, delay);
    transferExpiryTimer.unref?.();
  };

  /** Transport + CSRF gate for state-changing access routes (runs before parsing). */
  const mutationGate =
    (actionValue: string) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      reply.header("Cache-Control", "no-store");
      if (hasInvalidCookie(request)) {
        void sendAccessError(reply, "forbidden");
        return;
      }
      if (!evaluateHttpTransport(httpFacts(request), { requireOrigin: true }).allowed) {
        void sendAccessError(reply, "forbidden");
        return;
      }
      if (
        headerCount(request, "x-miroli-action") !== 1 ||
        request.headers["x-miroli-action"] !== actionValue
      ) {
        void sendAccessError(reply, "forbidden");
        return;
      }
      const mediaType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        void sendAccessError(reply, "unsupported-media-type");
        return;
      }
      await limitGate(request, reply);
    };
  const readGate = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply.header("Cache-Control", "no-store");
    if (hasInvalidCookie(request)) {
      void sendAccessError(reply, "forbidden");
      return;
    }
    if (!evaluateHttpTransport(httpFacts(request), { requireOrigin: false }).allowed) {
      void sendAccessError(reply, "forbidden");
    }
  };
  /** Assigned once Socket.IO exists below; HTTP handlers run only after that. */
  let broadcastAccessSetup: () => Promise<void> = async () => undefined;
  const sessionResponseOf = (request: FastifyRequest): AccessSessionResponse => {
    const principal = accessService.authenticate(sessionSecretOf(request));
    const status = accessService.getStatus();
    const authenticated = principal.kind === "device";
    const transfer = status.ownershipTransfer;
    const remote = normalizeIpAddress(request.socket.remoteAddress);
    const devDisplayEligible =
      remote !== undefined && devDisplayIps.some((ip) => normalizeIpAddress(ip) === remote);
    return {
      ...(devDisplayEligible ? { devDisplayEligible: true } : {}),
      state: status.state,
      protectionEnabled: status.protectionEnabled,
      hasOwner: status.hasOwner,
      authenticated,
      device: authenticated
        ? { id: principal.deviceId, name: principal.name, role: principal.role }
        : null,
      inviteAvailable: status.invite !== null,
      invite: authenticated && principal.role === "owner" ? status.invite : null,
      ownershipTransfer:
        authenticated &&
        transfer !== null &&
        (transfer.fromDeviceId === principal.deviceId || transfer.toDeviceId === principal.deviceId)
          ? transfer
          : null,
    };
  };

  app.get("/api/v1/health", async (): Promise<HealthResponse> => {
    return { status: "ok", version };
  });

  app.get(
    "/api/v1/access/session",
    { errorHandler: configurationError, onRequest: [readGate, limitGate] },
    async (request, reply) => {
      if (!hasNoQuery(request)) return sendAccessError(reply, "invalid-body");
      const secret = sessionSecretOf(request);
      const principal = accessService.authenticate(secret);
      if (principal.kind === "device" && secret !== undefined) {
        // Sliding renewal for an active trusted device.
        reply.header("Set-Cookie", sessionCookieValue(secret));
        accessService.recordActivity(secret);
      }
      reply.header("Cache-Control", "no-store");
      return sessionResponseOf(request);
    },
  );

  app.post(
    "/api/v1/access/redeem",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (!hasNoQuery(request) || !isExactBody(request.body, ["pin", "name"])) {
        return sendAccessError(reply, "invalid-body");
      }
      if (typeof request.body.pin !== "string" || typeof request.body.name !== "string") {
        return sendAccessError(reply, "invalid-body");
      }
      const current = accessService.authenticate(sessionSecretOf(request));
      if (current.kind === "device") {
        // Never overwrite a live session of this profile by re-redeeming.
        reply.header("Cache-Control", "no-store");
        return { device: { id: current.deviceId, name: current.name, role: current.role } };
      }
      const remoteKey = normalizeIpAddress(request.socket.remoteAddress) ?? "unknown";
      if (!redeemThrottle.allow(remoteKey)) return sendAccessError(reply, "pin-rate-limited");
      const result = await accessService.redeemInvite(request.body.pin, request.body.name);
      if (
        !result.ok &&
        result.error.code === "invalid-pin" &&
        result.error.attemptsRemaining === 0
      ) {
        if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
        notifyAccessChanged("invite-changed");
        void broadcastAccessSetup();
      }
      if (sendServiceError(reply, result)) return;
      reply.header("Set-Cookie", sessionCookieValue(result.value.sessionSecret));
      reply.header("Cache-Control", "no-store");
      if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
      accessService.recordActivity(result.value.sessionSecret);
      void broadcastAccessSetup();
      return {
        device: {
          id: result.value.device.id,
          name: result.value.device.name,
          role: result.value.device.role,
        },
      };
    },
  );

  app.post(
    "/api/v1/access/logout",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (!hasNoQuery(request) || !isExactBody(request.body, [])) {
        return sendAccessError(reply, "invalid-body");
      }
      const secret = sessionSecretOf(request);
      const result = await accessService.logoutOwnDevice(secret);
      if (sendServiceError(reply, result)) return;
      reply.header("Set-Cookie", clearSessionCookieValue());
      reply.header("Cache-Control", "no-store");
      return { loggedOut: true };
    },
  );

  app.get(
    "/api/v1/access/devices",
    { errorHandler: configurationError, onRequest: [readGate, limitGate] },
    async (request, reply) => {
      if (!hasNoQuery(request)) return sendAccessError(reply, "invalid-body");
      if (!hasAccess(request, "devices.list")) return sendAccessError(reply, "forbidden");
      const result = accessService.listDevices(sessionSecretOf(request));
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      return { devices: result.value };
    },
  );

  app.post(
    "/api/v1/access/devices/:deviceId/rename",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["name"]) ||
        typeof request.body.name !== "string"
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.renameDevice(
        sessionSecretOf(request),
        (request.params as { deviceId: string }).deviceId,
        request.body.name,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      return {
        device: {
          id: result.value.id,
          name: result.value.name,
          role: result.value.role,
        },
      };
    },
  );

  app.post(
    "/api/v1/access/devices/:deviceId/revoke",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (!hasNoQuery(request) || !isExactBody(request.body, [])) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.revokeDevice(
        sessionSecretOf(request),
        (request.params as { deviceId: string }).deviceId,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      return { revoked: true };
    },
  );

  app.post(
    "/api/v1/access/revoke-others",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (!hasNoQuery(request) || !isExactBody(request.body, [])) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.revokeOtherDevices(sessionSecretOf(request));
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      return { revokedDeviceIds: result.value.revokedDeviceIds };
    },
  );

  app.post(
    "/api/v1/access/invites",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["role"]) ||
        (request.body.role !== "panel" && request.body.role !== "display")
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.createInvite(sessionSecretOf(request), request.body.role);
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      void broadcastAccessSetup();
      notifyAccessChanged("invite-changed");
      if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
      inviteExpiryTimer = setTimeout(
        () => {
          inviteExpiryTimer = undefined;
          notifyAccessChanged("invite-changed");
        },
        Math.max(0, Date.parse(result.value.expiresAt) - Date.now() + 100),
      );
      inviteExpiryTimer.unref?.();
      return { invite: result.value };
    },
  );

  app.post(
    "/api/v1/access/invites/cancel",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (!hasNoQuery(request) || !isExactBody(request.body, [])) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.cancelInvite(sessionSecretOf(request));
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      void broadcastAccessSetup();
      if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
      notifyAccessChanged("invite-changed");
      return { cancelled: true };
    },
  );

  app.post(
    "/api/v1/access/protection",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["protectionEnabled"]) ||
        typeof request.body.protectionEnabled !== "boolean"
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.setProtectionEnabled(
        sessionSecretOf(request),
        request.body.protectionEnabled,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      return {
        protectionEnabled: result.value.protectionEnabled,
        state: result.value.state,
      };
    },
  );

  app.post(
    "/api/v1/access/ownership/propose",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["targetDeviceId"]) ||
        typeof request.body.targetDeviceId !== "string"
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.proposeOwnershipTransfer(
        sessionSecretOf(request),
        request.body.targetDeviceId,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      notifyAccessChanged("transfer-changed");
      scheduleTransferExpiryNotify(result.value.expiresAt);
      return { ownershipTransfer: result.value };
    },
  );

  app.post(
    "/api/v1/access/ownership/accept",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["proposalId"]) ||
        typeof request.body.proposalId !== "string"
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.acceptOwnershipTransfer(
        sessionSecretOf(request),
        request.body.proposalId,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
      if (transferExpiryTimer !== undefined) {
        clearTimeout(transferExpiryTimer);
        transferExpiryTimer = undefined;
      }
      void broadcastAccessSetup();
      return { ownershipTransfer: result.value };
    },
  );

  app.post(
    "/api/v1/access/ownership/cancel",
    { errorHandler: configurationError, onRequest: mutationGate(ACCESS_ACTION_VALUE) },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["proposalId"]) ||
        typeof request.body.proposalId !== "string"
      ) {
        return sendAccessError(reply, "invalid-body");
      }
      const result = await accessService.cancelOwnershipTransfer(
        sessionSecretOf(request),
        request.body.proposalId,
      );
      if (sendServiceError(reply, result)) return;
      reply.header("Cache-Control", "no-store");
      if (transferExpiryTimer !== undefined) {
        clearTimeout(transferExpiryTimer);
        transferExpiryTimer = undefined;
      }
      notifyAccessChanged("transfer-changed");
      return { cancelled: true };
    },
  );

  app.get(
    "/api/v1/configuration/status",
    { errorHandler: configurationError, onRequest: readGate },
    async (request, reply) => {
      if (!hasNoQuery(request)) {
        reply.header("Cache-Control", "no-store");
        return reply.status(400).send({ code: ACTION_ERRORS.invalidBody.code });
      }
      // Ordinary management: owner/panel, or a guest while protection is off.
      if (!hasAccess(request, "ordinary.manage")) {
        reply.header("Cache-Control", "no-store");
        return reply.status(403).send({ code: ACTION_ERRORS.forbidden.code });
      }
      reply.header("Cache-Control", "no-store");
      return toConfigurationStatusResponse(configurationManager.getSnapshot());
    },
  );

  // ------------------------------------------- configuration API (MC-004A)
  const sendApiError = (
    reply: FastifyReply,
    code: string,
    status: number,
    extra: Record<string, unknown> = {},
  ): FastifyReply => {
    reply.header("Cache-Control", "no-store");
    return reply.status(status).send({ code, ...extra });
  };

  app.get(
    "/api/v1/configuration",
    { errorHandler: configurationError, onRequest: readGate },
    async (request, reply) => {
      if (!hasNoQuery(request)) return sendApiError(reply, "invalid-body", 400);
      if (!hasAccess(request, "configuration.read")) return sendApiError(reply, "forbidden", 403);
      const snapshot = configurationManager.getSnapshot();
      if (snapshot.status !== "ready") return sendApiError(reply, "not-ready", 503);
      reply.header("Cache-Control", "no-store");
      return {
        generationId: snapshot.version.generationId,
        revision: snapshot.configuration.revision,
        configuration: snapshot.configuration,
      };
    },
  );

  app.put(
    "/api/v1/configuration",
    {
      bodyLimit: 1_048_576,
      errorHandler: configurationError,
      onRequest: mutationGate("configuration-save"),
    },
    async (request, reply) => {
      if (
        !hasNoQuery(request) ||
        !isExactBody(request.body, ["generationId", "revision", "configuration"]) ||
        typeof request.body.generationId !== "string" ||
        request.body.generationId.trim() === "" ||
        typeof request.body.revision !== "number" ||
        !Number.isSafeInteger(request.body.revision) ||
        request.body.revision < 1 ||
        typeof request.body.configuration !== "object" ||
        request.body.configuration === null ||
        Array.isArray(request.body.configuration)
      ) {
        return sendApiError(reply, "invalid-body", 400);
      }
      const secret = sessionSecretOf(request);
      if (!hasAccess(request, "configuration.write")) return sendApiError(reply, "forbidden", 403);
      const { generationId, revision, configuration } = request.body as {
        generationId: string;
        revision: number;
        configuration: unknown;
      };
      // Pre-validate widgets against the registry (fast, precise codes);
      // the manager guard below re-runs every check inside its queue so
      // a concurrent revocation or role change cannot slip a write past.
      const parsed = parseConfiguration(configuration);
      if (parsed.success) {
        const now = configurationManager.getSnapshot();
        if (now.status === "ready") {
          const widgetIssues = validateCandidateWidgets(now.configuration, parsed.value);
          if (widgetIssues.length > 0) {
            return sendApiError(reply, "invalid", 422, { issues: widgetIssues });
          }
          const principal = accessService.authenticate(secret);
          if (
            principal.kind === "device" &&
            principal.role === "panel" &&
            panelChangesAdminSections(now.configuration, parsed.value)
          ) {
            return sendApiError(reply, "forbidden", 403);
          }
        }
      }
      const authorize = (current: MiroliConfiguration): boolean => {
        const fresh = accessService.authenticate(secret);
        if (!accessService.hasPermission(fresh, "configuration.write")) return false;
        if (fresh.kind !== "device") return false;
        if (
          fresh.role === "panel" &&
          panelChangesAdminSections(current, parsed.success ? parsed.value : ({} as never))
        ) {
          return false;
        }
        if (parsed.success && validateCandidateWidgets(current, parsed.value).length > 0) {
          return false;
        }
        return true;
      };
      const result = await configurationManager.save({
        expected: { generationId, revision },
        candidate: configuration,
        authorize,
      });
      reply.header("Cache-Control", "no-store");
      switch (result.status) {
        case "saved":
        case "unchanged":
          return {
            status: result.status,
            generationId: result.snapshot.version.generationId,
            revision: result.snapshot.configuration.revision,
            configuration: result.snapshot.configuration,
          };
        case "conflict":
          return reply.status(409).send({
            code: "conflict",
            generationId: result.current.generationId,
            revision: result.current.revision,
          });
        case "invalid":
          return reply.status(422).send({ code: "invalid", issues: result.issues });
        case "forbidden":
          return reply.status(403).send({ code: "forbidden" });
        case "not-ready":
          return reply.status(503).send({ code: "not-ready" });
        case "write-blocked":
          return reply.status(409).send({ code: "write-blocked" });
        case "revision-overflow":
          return reply.status(409).send({ code: "revision-overflow" });
        case "busy":
          return reply.status(409).send({ code: "busy" });
        case "not-committed":
          return reply.status(503).send({ code: "not-committed" });
        case "commit-uncertain":
          return reply.status(503).send({ code: "commit-uncertain" });
      }
    },
  );

  // ------------------------------------------------- pages API (MC-004A)
  const sendSwitchResult = (
    reply: FastifyReply,
    outcome: "changed" | "unchanged" | "not-found" | "not-ready",
    notFoundAs404: boolean,
  ): FastifyReply => {
    reply.header("Cache-Control", "no-store");
    if (outcome === "not-ready") return reply.status(503).send({ code: "not-ready" });
    if (outcome === "not-found") {
      return notFoundAs404
        ? reply.status(404).send({ code: "page-not-found" })
        : reply.status(503).send({ code: "not-ready" });
    }
    const view = pageController?.getView();
    if (view === undefined) return reply.status(503).send({ code: "not-ready" });
    return reply
      .status(200)
      .send({ changed: outcome === "changed", currentPageId: view.currentPageId });
  };

  app.get(
    "/api/v1/pages/current",
    { errorHandler: configurationError, onRequest: readGate },
    async (request, reply) => {
      if (!hasNoQuery(request)) return sendApiError(reply, "invalid-body", 400);
      // Owner, trusted panel, or open-mode guest — never a display.
      if (!hasAccess(request, "pages.switch")) return sendApiError(reply, "forbidden", 403);
      const view = pageController?.getView();
      if (view === undefined) return sendApiError(reply, "not-ready", 503);
      reply.header("Cache-Control", "no-store");
      return view;
    },
  );

  const pageSwitchOptions = (action: string) => ({
    errorHandler: configurationError,
    onRequest: mutationGate(action),
  });

  app.post("/api/v1/pages/next", pageSwitchOptions("page-switch"), async (request, reply) => {
    if (!hasNoQuery(request) || !isExactBody(request.body, []))
      return sendApiError(reply, "invalid-body", 400);
    if (!hasAccess(request, "pages.switch")) return sendApiError(reply, "forbidden", 403);
    if (pageController === undefined) return sendApiError(reply, "not-ready", 503);
    return sendSwitchResult(reply, pageController.next(), false);
  });

  app.post("/api/v1/pages/previous", pageSwitchOptions("page-switch"), async (request, reply) => {
    if (!hasNoQuery(request) || !isExactBody(request.body, []))
      return sendApiError(reply, "invalid-body", 400);
    if (!hasAccess(request, "pages.switch")) return sendApiError(reply, "forbidden", 403);
    if (pageController === undefined) return sendApiError(reply, "not-ready", 503);
    return sendSwitchResult(reply, pageController.previous(), false);
  });

  app.post("/api/v1/pages/select", pageSwitchOptions("page-switch"), async (request, reply) => {
    if (
      !hasNoQuery(request) ||
      !isExactBody(request.body, ["pageId"]) ||
      typeof request.body.pageId !== "string" ||
      (request.body.pageId as string).trim() === ""
    ) {
      return sendApiError(reply, "invalid-body", 400);
    }
    if (!hasAccess(request, "pages.switch")) return sendApiError(reply, "forbidden", 403);
    if (pageController === undefined) return sendApiError(reply, "not-ready", 503);
    return sendSwitchResult(reply, pageController.select(request.body.pageId as string), true);
  });

  const retryOptions = {
    errorHandler: configurationError,
    // Check access and media type before the default Fastify JSON parser runs.
    onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("Cache-Control", "no-store");
      // Permission before any side effect (including the retry itself):
      // exact Origin transport, ordinary-manage right, action header, JSON.
      if (!evaluateHttpTransport(httpFacts(request), { requireOrigin: true }).allowed)
        return reply.code(403).send({ code: ACTION_ERRORS.forbidden.code });
      if (hasInvalidCookie(request))
        return reply.code(403).send({ code: ACTION_ERRORS.forbidden.code });
      if (!hasAccess(request, "ordinary.manage"))
        return reply.code(403).send({ code: ACTION_ERRORS.forbidden.code });
      if (
        headerCount(request, "x-miroli-action") !== 1 ||
        request.headers["x-miroli-action"] !== "retry"
      )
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
    if (!hasAccess(request, "ordinary.manage")) return fail(ACTION_ERRORS.forbidden);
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
  const pageController = createPageController(configurationManager, displayStateService);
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
  interface StoredSocketSession {
    facts: SocketTransportFacts;
    secret: string | undefined;
    deviceId: string | undefined;
    /** Admitted at handshake as an open-mode guest (no trusted device). */
    guest: boolean;
  }
  const sessions = new Map<string, StoredSocketSession>();
  const pinSockets = new Set<
    Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>
  >();
  const displayDeliveryChecks = new Map<
    Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>,
    () => boolean
  >();
  const lastActivityAt = new Map<string, number>();
  const recordActivityThrottled = (
    secret: string | undefined,
    deviceId: string | undefined,
  ): void => {
    if (secret === undefined || deviceId === undefined) return;
    const now = Date.now();
    const last = lastActivityAt.get(deviceId) ?? 0;
    if (now - last < 60_000) return;
    lastActivityAt.set(deviceId, now);
    accessService.recordActivity(secret);
  };

  // Local-screen setup channel (MC-003I2): only direct-local display
  // sockets (added in the connection handler) ever receive a PIN. The
  // payload rides its own `access:setup` event — never display:state,
  // diagnostics or a broadcast. Generations stop stale refreshes from
  // resurrecting a cleared code.
  let setupGeneration = 0;
  let setupTimer: ReturnType<typeof setTimeout> | undefined;
  const computeSetupPayload = async (): Promise<{
    generation: number;
    pin: string | null;
    role: "owner" | "panel" | "display" | null;
    panelUrl: string | null;
    panelFallbackUrl?: string | null;
    expiresAt: string | null;
  }> => {
    const bound = app.server.address();
    const selected = selectPanelUrls({
      explicitAddress: options.panelAddress,
      port: getBackendPort(),
      bindAddress: bound !== null && typeof bound === "object" ? bound.address : undefined,
      panelHostname,
      excludedAddresses: excludedPanelAddresses,
    });
    const panelUrl = selected.panelUrl ?? null;
    // Only sent when it differs from the primary URL (hostname case), so
    // payloads without a configured hostname stay byte-for-byte familiar.
    const panelFallbackUrl =
      selected.fallbackUrl !== undefined && selected.fallbackUrl !== panelUrl
        ? selected.fallbackUrl
        : undefined;
    const result = await accessService.readActivePinForLocalDisplay();
    const view = result.ok ? result.value : undefined;
    const fallbackPart = panelFallbackUrl !== undefined ? { panelFallbackUrl } : {};
    if (view === undefined) {
      return {
        generation: setupGeneration,
        pin: null,
        role: null,
        panelUrl,
        ...fallbackPart,
        expiresAt: null,
      };
    }
    return {
      generation: setupGeneration,
      pin: view.pin,
      role: view.role,
      panelUrl,
      ...fallbackPart,
      expiresAt: view.expiresAt,
    };
  };
  const scheduleSetupRefresh = (expiresAt: string | null): void => {
    if (setupTimer !== undefined) {
      clearTimeout(setupTimer);
      setupTimer = undefined;
    }
    const visible = expiresAt !== null;
    expiresAt ??= accessService.getStatus().pinLockoutUntil;
    if (expiresAt === null || deliveryClosing || pinSockets.size === 0) return;
    const generation = setupGeneration;
    const delay = Math.min(
      visible ? 5000 : Infinity,
      Math.max(0, Date.parse(expiresAt) - Date.now() + 100),
    );
    setupTimer = setTimeout(() => {
      setupTimer = undefined;
      if (generation !== setupGeneration) return;
      void broadcastAccessSetup();
    }, delay);
    setupTimer.unref?.();
  };
  broadcastAccessSetup = async (): Promise<void> => {
    if (deliveryClosing || pinSockets.size === 0) return;
    const generation = ++setupGeneration;
    const payload = await computeSetupPayload();
    if (generation !== setupGeneration || deliveryClosing) return;
    for (const target of pinSockets) {
      if (target.connected) target.emit(SOCKET_EVENTS.accessSetup, payload);
    }
    scheduleSetupRefresh(payload.expiresAt);
  };
  const transportFacts = (request: IncomingMessage): SocketTransportFacts => ({
    remoteAddress: request.socket.remoteAddress,
    localAddress: request.socket.localAddress,
    host: request.headers.host,
    origin: request.headers.origin,
    backendPort: getBackendPort(),
    devDisplayIps,
    panelHostname,
    excludedLocalAddresses: excludedPanelAddresses,
  });
  let deliveryClosing = false;

  let io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  let unsubscribeAccess: (() => void) | undefined;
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
        const network = !evaluateSocketTransport(facts).allowed && isNetworkSocketTransport(facts);
        if (!evaluateSocketTransport(facts).allowed && !network) return deny();
        // Node may collapse repeated Host headers in request.headers.
        const headers = request.headersDistinct;
        if (headers.host?.length !== 1 || (headers.origin?.length ?? 0) > 1) return deny();
        if ((headers.cookie?.length ?? 0) > 1) return deny();
        let ids: string[];
        let kinds: string[];
        try {
          const url = new URL(request.url ?? "", "http://internal.invalid");
          ids = url.searchParams.getAll("sid");
          kinds = url.searchParams.getAll("kind");
        } catch {
          return deny();
        }
        const cookie = parseSessionCookie(request.headers.cookie);
        if (cookie.state === "invalid") return deny();
        const secret = cookie.state === "present" ? cookie.secret : undefined;
        const principal = secret === undefined ? undefined : accessService.authenticate(secret);
        if (ids.length > 0) {
          const first = ids.length === 1 && ids[0] ? sessions.get(ids[0]) : undefined;
          if (!first || !matchesSocketSession(first.facts, facts)) return deny();
          // Session continuity: the profile bound at handshake cannot be
          // swapped mid-connection, and a revoked device loses transport.
          if (first.secret !== secret) return deny();
          if (secret !== undefined) {
            if (principal?.kind !== "device") {
              // Continuity for a stale (revoked/expired) secret admitted
              // at handshake as an open-mode guest: it stays a guest
              // only, and only while protection remains off. Duplicate
              // or malformed cookies never reach this branch (denied
              // above), so this grants nothing an omitted cookie lacks.
              if (!(first.guest && accessService.getStatus().protectionEnabled === false)) {
                return deny();
              }
            } else if (first.deviceId !== undefined && first.deviceId !== principal.deviceId) {
              return deny();
            }
          }
        } else if (network) {
          // A network peer reaches Socket.IO with a trusted device session
          // (panel or additional display), or — only while protection is
          // off — as a guest control-panel with ordinary rights alone.
          // Guest displays never join: no display:state, no PIN, no admin.
          if (principal?.kind === "device") {
            // Any trusted role may connect; per-kind rights are enforced
            // again on delivery and on every action below.
          } else if (
            kinds.length === 1 &&
            kinds[0] === "control-panel" &&
            accessService.getStatus().protectionEnabled === false
          ) {
            // (The first branch already excluded trusted devices, so
            // reaching this branch means an unknown principal: no
            // cookie, or a stale revoked/expired secret.)
            // Guest panel in open mode — with no cookie or with a stale
            // (revoked/expired) one: unknown principals are guests over
            // HTTP too, so both transports must agree. Enabling
            // protection (or blocking storage) disconnects it in the
            // access-change handler below.
          } else {
            return deny();
          }
        } else if (secret !== undefined) {
          // Loopback with an undecodable-to-device secret: still bound by
          // continuity above for existing sessions; a fresh handshake with
          // a revoked secret gains nothing but also loses nothing local.
        }
        next();
      },
    );

    // Bind before the first Socket.IO packet, not only after namespace connect.
    io.engine.on("connection", (connection: Socket["conn"]) => {
      if (deliveryClosing) return;
      const id = sessionIds.get(connection.request);
      if (!id) return;
      const cookie = parseSessionCookie(connection.request.headers.cookie);
      const secret = cookie.state === "present" ? cookie.secret : undefined;
      const principal = secret === undefined ? undefined : accessService.authenticate(secret);
      sessions.set(id, {
        facts: transportFacts(connection.request),
        secret,
        deviceId: principal?.kind === "device" ? principal.deviceId : undefined,
        guest:
          principal?.kind !== "device" && accessService.getStatus().protectionEnabled === false,
      });
      connection.once("close", () => sessions.delete(id));
    });

    const canReceivePanelEvents = (
      client: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>,
    ): boolean => {
      if (client.data.clientKind !== "control-panel" || !client.data.deviceId) return false;
      const engineId = sessionIds.get(client.request);
      const principal = accessService.authenticate(
        engineId ? sessions.get(engineId)?.secret : undefined,
      );
      return (
        principal.kind === "device" &&
        principal.deviceId === client.data.deviceId &&
        accessService.hasPermission(principal, "devices.list")
      );
    };

    // Panel sync fan-out (MC-004A): configuration version facts go only
    // to owner/trusted-panel sockets; the minimal page view goes to
    // control-panel sockets including open-mode guests. Displays are
    // never panel-event recipients. Eligibility is re-authenticated
    // from the handshake-bound secret at every emission.
    const canReceiveConfigurationEvents = (
      client: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>,
    ): boolean => {
      if (client.data.clientKind !== "control-panel") return false;
      const engineId = sessionIds.get(client.request);
      const principal = accessService.authenticate(
        engineId ? sessions.get(engineId)?.secret : undefined,
      );
      return (
        principal.kind === "device" &&
        principal.deviceId === client.data.deviceId &&
        accessService.hasPermission(principal, "configuration.read")
      );
    };
    const canReceivePageEvents = (
      client: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>,
    ): boolean => {
      if (client.data.clientKind !== "control-panel") return false;
      const engineId = sessionIds.get(client.request);
      const principal = accessService.authenticate(
        engineId ? sessions.get(engineId)?.secret : undefined,
      );
      if (principal.kind === "device") {
        return (
          principal.deviceId === client.data.deviceId &&
          (principal.role === "owner" || principal.role === "panel") &&
          accessService.hasPermission(principal, "pages.switch")
        );
      }
      return accessService.getStatus().protectionEnabled === false;
    };
    configurationManager.subscribe((version) => {
      for (const client of io.sockets.sockets.values()) {
        if (canReceiveConfigurationEvents(client)) {
          client.emit(SOCKET_EVENTS.configurationChanged, { ...version });
        }
      }
    });
    pageController?.subscribe((view) => {
      for (const client of io.sockets.sockets.values()) {
        if (canReceivePageEvents(client)) {
          client.emit(SOCKET_EVENTS.pageChanged, view);
        }
      }
    });

    // Access-change fan-out (MC-003I2): revoked devices lose their
    // sockets immediately, guest panels lose theirs when protection is
    // enabled or storage blocks, and surviving panels re-read state.
    unsubscribeAccess = accessService.subscribeAccessChange((event) => {
      const affected = new Set(event.affectedDeviceIds);
      if (event.type === "device-revoked" || event.type === "devices-revoked") {
        for (const id of affected) lastActivityAt.delete(id);
      }
      for (const client of [...io.sockets.sockets.values()]) {
        const deviceId = client.data.deviceId;
        if (
          (event.type === "device-revoked" || event.type === "devices-revoked") &&
          deviceId !== undefined &&
          affected.has(deviceId)
        ) {
          client.emit(SOCKET_EVENTS.accessRevoked, { reason: "revoked" });
          client.disconnect(true);
          continue;
        }
        if (event.type === "storage-blocked" && deviceId !== undefined) {
          client.emit(SOCKET_EVENTS.accessRevoked, { reason: "storage-blocked" });
          client.disconnect(true);
          continue;
        }
        if (
          (event.type === "storage-blocked" ||
            (event.type === "protection-changed" && event.protectionEnabled)) &&
          deviceId === undefined &&
          client.data.clientKind === "control-panel"
        ) {
          client.disconnect(true);
          continue;
        }
        if (canReceivePanelEvents(client)) {
          client.emit(SOCKET_EVENTS.accessChanged, { reason: event.type });
        }
      }
      if (
        event.type === "device-added" ||
        event.type === "device-revoked" ||
        event.type === "devices-revoked" ||
        event.type === "ownership-transferred" ||
        event.type === "storage-blocked"
      ) {
        void broadcastAccessSetup();
      }
    });

    // In-memory changes (invites, transfer proposals, tab connect/disconnect)
    // have no I1 write event; notify permitted panels to re-read their state.
    notifyAccessChanged = (reason) => {
      if (deliveryClosing) return;
      for (const client of io.sockets.sockets.values()) {
        if (!canReceivePanelEvents(client)) continue;
        client.emit(SOCKET_EVENTS.accessChanged, { reason });
      }
    };

    io.on("connection", (socket) => {
      const kind = resolveClientKind(socket.handshake.query.kind, socket.request.url);
      socket.data.clientKind = kind;
      const engineId = sessionIds.get(socket.request);
      const stored = engineId ? sessions.get(engineId) : undefined;
      const secret = stored?.secret;
      const principal = secret === undefined ? undefined : accessService.authenticate(secret);
      if (principal?.kind === "device") {
        socket.data.deviceId = principal.deviceId;
        accessService.setDeviceConnected(principal.deviceId, true, socket.id);
        recordActivityThrottled(secret, principal.deviceId);
        notifyAccessChanged("device-connection-changed");
      }
      app.log.info({ socketId: socket.id, clientKind: socket.data.clientKind }, "socket connected");

      // Display delivery is admitted separately from role recognition and
      // re-evaluated against the original handshake facts before every
      // emission (first snapshot included). Non-display and ineligible
      // sockets get no subscription at all. Three distinct rights:
      // local/dev delivery (with H3/H4), network trusted-display view
      // (delivery only), and the local PIN screen (direct local only).
      let cleanupDelivery: (() => void) | undefined;
      let cleanupDiagnostics: (() => void) | undefined;
      let cleanupCommands: (() => void) | undefined;
      if (kind === "display") {
        const id = engineId;
        const localFacts = (): SocketTransportFacts | undefined => {
          const entry = id ? sessions.get(id) : undefined;
          return entry ? { ...entry.facts, backendPort: getBackendPort() } : undefined;
        };
        const canDeliverLocal = (): boolean => {
          const facts = localFacts();
          return (
            !deliveryClosing &&
            socket.connected &&
            facts !== undefined &&
            evaluateSocketTransport(facts).displayEligible
          );
        };
        const canDeliverNetwork = (): boolean => {
          if (deliveryClosing || !socket.connected || secret === undefined) return false;
          const facts = localFacts();
          if (facts === undefined || !isNetworkSocketTransport(facts)) return false;
          const fresh = accessService.authenticate(secret);
          return (
            fresh.kind === "device" &&
            fresh.role === "display" &&
            socket.data.deviceId === fresh.deviceId &&
            accessService.hasPermission(fresh, "display.view")
          );
        };
        const canDeliver = (): boolean => canDeliverLocal() || canDeliverNetwork();
        displayDeliveryChecks.set(socket, canDeliver);
        const directLocal =
          stored !== undefined &&
          isDirectLocalSocket({ ...stored.facts, backendPort: getBackendPort() });
        if (directLocal) {
          pinSockets.add(socket);
          void broadcastAccessSetup();
        }
        if (canDeliverLocal()) {
          // Diagnostics reception is installed before the first state
          // emission (H-D6): the connection exists, its handlers are
          // bound, and only then does delivery synchronously install
          // the expected pair before every send.
          const diagnosticsConnection = displayDiagnostics.createConnection({
            canParticipate: canDeliverLocal,
            sendResync: (payload) => {
              if (!canDeliverLocal()) return;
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
        } else if (canDeliverNetwork()) {
          // Trusted network display: current page only — no diagnostics,
          // no restart participation, no PIN screen, no admin actions.
          cleanupDelivery = attachDisplayDelivery(socket, displayStateService, canDeliver);
        }
      }

      socket.on(SOCKET_EVENTS.screenTestRequest, (payload: ScreenTestRequestPayload) => {
        // Both sides are re-checked: the sender needs ordinary-manage
        // rights right now, and each target display must currently be
        // deliverable (local or trusted-network) — never role-only.
        const sender = secret === undefined ? undefined : accessService.authenticate(secret);
        // An unknown principal (no cookie, or a stale revoked/expired
        // secret admitted as an open-mode guest) may manage only while
        // protection is off — exactly the HTTP guest rule above. A
        // trusted device must still match its own socket binding.
        const senderMay =
          accessService.hasPermission(sender ?? { kind: "unknown" }, "ordinary.manage") &&
          (sender?.kind !== "device" || sender.deviceId === socket.data.deviceId);
        if (socket.data.clientKind !== "control-panel" || !senderMay) {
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
          if (client.data.clientKind !== "display") continue;
          if (displayDeliveryChecks.get(client)?.() !== true) continue;
          client.emit(SOCKET_EVENTS.screenTest, packet);
        }
      });

      socket.on("disconnect", () => {
        cleanupCommands?.();
        cleanupDelivery?.();
        cleanupDiagnostics?.();
        if (pinSockets.delete(socket) && pinSockets.size === 0 && setupTimer !== undefined) {
          clearTimeout(setupTimer);
          setupTimer = undefined;
        }
        displayDeliveryChecks.delete(socket);
        if (principal?.kind === "device") {
          accessService.setDeviceConnected(principal.deviceId, false, socket.id);
          notifyAccessChanged("device-connection-changed");
        }
        app.log.info(
          { socketId: socket.id, clientKind: socket.data.clientKind },
          "socket disconnected",
        );
      });
    });
  } catch (error) {
    unsubscribeAccess?.();
    if (transferExpiryTimer !== undefined) clearTimeout(transferExpiryTimer);
    accessLimiter.clear();
    if (setupTimer !== undefined) clearTimeout(setupTimer);
    accessService.destroy();
    displayCommands.destroy();
    displayDiagnostics.destroy();
    pageController?.destroy();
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
      unsubscribeAccess?.();
      if (inviteExpiryTimer !== undefined) clearTimeout(inviteExpiryTimer);
      if (transferExpiryTimer !== undefined) {
        clearTimeout(transferExpiryTimer);
        transferExpiryTimer = undefined;
      }
      accessLimiter.clear();
      if (setupTimer !== undefined) {
        clearTimeout(setupTimer);
        setupTimer = undefined;
      }
      pinSockets.clear();
      displayDeliveryChecks.clear();
      lastActivityAt.clear();
      redeemThrottle.clear();
      sessions.clear();
      displayCommands.destroy();
      displayDiagnostics.destroy();
      pageController?.destroy();
      displayStateService.destroy();
      io.removeAllListeners("connection");
      // A user-triggered retry in flight is awaited, never abandoned.
      if (activeRetry) await activeRetry.catch(() => undefined);
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await app.close();
      // In-flight access writes were awaited by app.close above.
      accessService.destroy();
    })();
    return closing;
  };

  return {
    app,
    io,
    version,
    configurationManager,
    displayStateService,
    pageController: pageController as PageController,
    displayDiagnostics,
    displayCommands,
    accessService,
    accessStoragePath,
    close,
  };
}
