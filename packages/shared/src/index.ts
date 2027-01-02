import type { DisplayState } from "./displayState.js";
import type {
  DisplayDiagnosticsChangedMessage,
  DisplayDiagnosticsHeartbeatMessage,
  DisplayDiagnosticsResyncMessage,
  DisplayDiagnosticsSnapshotMessage,
} from "./displayDiagnostics.js";
import type {
  DisplayRestartConfirmMessage,
  DisplayRestartDecisionMessage,
  DisplayRestartOfferMessage,
  DisplayRestartResultMessage,
} from "./displayRestart.js";
import type { AccessChangedPayload, AccessRevokedPayload, AccessSetupPayload } from "./access.js";
import type { ConfigurationChangedPayload, PageChangedPayload } from "./pages.js";

export interface HealthResponse {
  status: "ok";
  version: string;
}

export type ConfigurationLoadSource = "primary" | "initialization" | "recovery";

/** Storage stages a diagnostic code may name; mirrors the server stages. */
export type ConfigurationStatusStage =
  | "stat"
  | "read"
  | "decode"
  | "parse-json"
  | "validate"
  | "create-directory"
  | "create-temp"
  | "write-temp"
  | "sync-temp"
  | "close-temp"
  | "publish-backup"
  | "publish-primary"
  | "sync-directory"
  | "create-archive"
  | "write-archive"
  | "sync-archive"
  | "close-archive";

export interface ConfigurationStatusReady {
  status: "ready";
  schemaVersion: number;
  revision: number;
  source: ConfigurationLoadSource;
  migrated: boolean;
  warnings: string[];
  writeObstacles: string[];
  canRetry: boolean;
}

export interface ConfigurationStatusRecovery {
  status: "recovery";
  code: string;
  canRetry: true;
  role?: "primary" | "backup" | undefined;
  stage?: ConfigurationStatusStage | undefined;
}

/**
 * Browser-safe configuration status (MC-002E): only diagnostic codes and
 * revision facts — never the configuration document itself.
 */
export type ConfigurationStatusResponse = ConfigurationStatusReady | ConfigurationStatusRecovery;

export interface ConfigurationActionErrorResponse {
  code:
    | "configuration-error"
    | "forbidden"
    | "unsupported-media-type"
    | "invalid-body"
    | "retry-not-allowed"
    | "retry-in-progress";
}

export type ClientKind = "display" | "control-panel";

export function isClientKind(value: unknown): value is ClientKind {
  return value === "display" || value === "control-panel";
}

export const SOCKET_EVENTS = {
  screenTestRequest: "screen:test-request",
  screenTest: "screen:test",
  displayState: "display:state",
  displayDiagnosticsSnapshot: "display:diagnostics:snapshot",
  displayDiagnosticsChanged: "display:diagnostics:changed",
  displayDiagnosticsHeartbeat: "display:diagnostics:heartbeat",
  displayDiagnosticsResync: "display:diagnostics:resync",
  displayRestartOffer: "display:restart:offer",
  displayRestartConfirm: "display:restart:confirm",
  displayRestartDecision: "display:restart:decision",
  displayRestartResult: "display:restart:result",
  accessChanged: "access:changed",
  accessRevoked: "access:revoked",
  accessSetup: "access:setup",
  configurationChanged: "configuration:changed",
  pageChanged: "page:changed",
} as const;

export interface ScreenTestRequestPayload {
  requestedAt: number;
}

export interface ScreenTestPayload {
  requestedAt: number;
}

export interface ClientToServerEvents {
  [SOCKET_EVENTS.screenTestRequest]: (payload: ScreenTestRequestPayload) => void;
  [SOCKET_EVENTS.displayDiagnosticsSnapshot]: (payload: DisplayDiagnosticsSnapshotMessage) => void;
  [SOCKET_EVENTS.displayDiagnosticsChanged]: (payload: DisplayDiagnosticsChangedMessage) => void;
  [SOCKET_EVENTS.displayDiagnosticsHeartbeat]: (
    payload: DisplayDiagnosticsHeartbeatMessage,
  ) => void;
  [SOCKET_EVENTS.displayRestartConfirm]: (payload: DisplayRestartConfirmMessage) => void;
  [SOCKET_EVENTS.displayRestartResult]: (payload: DisplayRestartResultMessage) => void;
}

export interface ServerToClientEvents {
  [SOCKET_EVENTS.screenTest]: (payload: ScreenTestPayload) => void;
  [SOCKET_EVENTS.displayState]: (payload: DisplayState) => void;
  [SOCKET_EVENTS.displayDiagnosticsResync]: (payload: DisplayDiagnosticsResyncMessage) => void;
  [SOCKET_EVENTS.displayRestartOffer]: (payload: DisplayRestartOfferMessage) => void;
  [SOCKET_EVENTS.displayRestartDecision]: (payload: DisplayRestartDecisionMessage) => void;
  [SOCKET_EVENTS.accessChanged]: (payload: AccessChangedPayload) => void;
  [SOCKET_EVENTS.accessRevoked]: (payload: AccessRevokedPayload) => void;
  [SOCKET_EVENTS.accessSetup]: (payload: AccessSetupPayload) => void;
  [SOCKET_EVENTS.configurationChanged]: (payload: ConfigurationChangedPayload) => void;
  [SOCKET_EVENTS.pageChanged]: (payload: PageChangedPayload) => void;
}

export interface SocketData {
  clientKind?: ClientKind | undefined;
  /** Authenticated device id for this socket (MC-003I2); never a secret. */
  deviceId?: string | undefined;
}

export * from "./access.js";
export * from "./configuration.js";
export * from "./pages.js";
export * from "./displayDiagnostics.js";
export * from "./displayRestart.js";
export * from "./displayState.js";
export * from "./widgets/diagnostics.js";
export * from "./widgets/manifest.js";
export * from "./widgets/settings.js";
export * from "./widgets/registry.js";
export * from "./widgets/generated/registry.js";
