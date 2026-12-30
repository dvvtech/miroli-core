/**
 * Socket wiring for Display diagnostics reception (MC-003H3, H-D6).
 *
 * Handlers are installed on an already-admitted Display socket before
 * the first `display:state` emission, so a fast client answer can never
 * arrive at a socket without a receiver. Each handler re-checks the
 * connection's liveness through the store connection (destroyed
 * connections and sockets that lost delivery admission stay inert) and
 * the cleanup removes exactly these listeners, once.
 */

import { SOCKET_EVENTS } from "@miroli/shared";
import type { DisplayDiagnosticsConnection } from "./diagnostics.js";

export interface DiagnosticsSocketLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  emit(event: string, payload: unknown): void;
  readonly connected: boolean;
}

export function attachDisplayDiagnostics(
  socket: DiagnosticsSocketLike,
  connection: DisplayDiagnosticsConnection,
): () => void {
  const onSnapshot = (...args: unknown[]): void => connection.handleSnapshot(...args);
  const onChanged = (...args: unknown[]): void => connection.handleChanged(...args);
  const onHeartbeat = (...args: unknown[]): void => connection.handleHeartbeat(...args);
  socket.on(SOCKET_EVENTS.displayDiagnosticsSnapshot, onSnapshot);
  socket.on(SOCKET_EVENTS.displayDiagnosticsChanged, onChanged);
  socket.on(SOCKET_EVENTS.displayDiagnosticsHeartbeat, onHeartbeat);

  let cleaned = false;
  return (): void => {
    if (cleaned) return;
    cleaned = true;
    socket.off(SOCKET_EVENTS.displayDiagnosticsSnapshot, onSnapshot);
    socket.off(SOCKET_EVENTS.displayDiagnosticsChanged, onChanged);
    socket.off(SOCKET_EVENTS.displayDiagnosticsHeartbeat, onHeartbeat);
    connection.destroy();
  };
}
