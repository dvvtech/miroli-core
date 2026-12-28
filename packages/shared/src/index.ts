export interface HealthResponse {
  status: "ok";
  version: string;
}

export type ClientKind = "display" | "control-panel";

export function isClientKind(value: unknown): value is ClientKind {
  return value === "display" || value === "control-panel";
}

export const SOCKET_EVENTS = {
  screenTestRequest: "screen:test-request",
  screenTest: "screen:test",
} as const;

export interface ScreenTestRequestPayload {
  requestedAt: number;
}

export interface ScreenTestPayload {
  requestedAt: number;
}

export interface ClientToServerEvents {
  [SOCKET_EVENTS.screenTestRequest]: (payload: ScreenTestRequestPayload) => void;
}

export interface ServerToClientEvents {
  [SOCKET_EVENTS.screenTest]: (payload: ScreenTestPayload) => void;
}

export interface SocketData {
  clientKind?: ClientKind | undefined;
}

export * from "./configuration.js";
