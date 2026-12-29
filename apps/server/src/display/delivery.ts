/**
 * Per-socket delivery of display snapshots (MC-003G3).
 *
 * One G2 subscription per admitted display socket. The subscription is
 * registered and the first snapshot is read synchronously in the same
 * tick, so a state change racing the connection is neither lost nor
 * delivered twice: the service skips everything up to the snapshot it
 * cached at subscribe time, and `getSnapshot()` returns the latest state
 * including any reentrant change already queued inside the service.
 *
 * Every emission (first and subsequent) passes the caller's admission
 * check again, keeps a per-socket sequence boundary so the same stream
 * number is never sent twice on one connection, and stops immediately on
 * disconnect or application shutdown. No queue is kept for absent
 * clients: after unsubscribe nothing accumulates.
 */

import { SOCKET_EVENTS, type DisplayState } from "@miroli/shared";
import type { Socket } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents, SocketData } from "@miroli/shared";
import type { DisplayStateService } from "./service.js";

type DisplaySocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

/**
 * Subscribes `socket` to display updates and sends the current snapshot
 * synchronously. `canDeliver` is re-evaluated before every emission and
 * must include connection liveness, transport admission and shutdown
 * state. Returns an idempotent cleanup that unsubscribes and detaches
 * the disconnect hook.
 */
export function attachDisplayDelivery(
  socket: DisplaySocket,
  service: DisplayStateService,
  canDeliver: () => boolean,
): () => void {
  let active = true;
  let initializing = true;
  let sending = false;
  let pending: DisplayState | undefined;
  let sentStreamId: string | undefined;
  let sentSequence = 0;

  const deliver = (state: DisplayState, isInitial = false): void => {
    if (!active) return;
    if (initializing && !isInitial) {
      // Notified reentrantly from inside subscribe(), before the first
      // snapshot below has been read: keep only the newest and let the
      // initial snapshot (which is at least as new) supersede it.
      if (pending === undefined || state.sequence > pending.sequence) pending = state;
      return;
    }
    if (sending) {
      // Reentrant publication during an emission: keep only the newest.
      if (
        state.sequence > sentSequence &&
        (pending === undefined || state.sequence > pending.sequence)
      ) {
        pending = state;
      }
      return;
    }
    sending = true;
    try {
      let current: DisplayState | undefined = state;
      while (current !== undefined) {
        pending = undefined;
        if (!active || !canDeliver()) return;
        if (current.streamId === sentStreamId && current.sequence <= sentSequence) {
          current = undefined;
          break;
        }
        if (current.streamId !== sentStreamId) {
          sentStreamId = current.streamId;
          sentSequence = 0;
        }
        // Consume the sequence before emitting so a reentrant or repeated
        // delivery of the same state can never emit it twice.
        sentSequence = current.sequence;
        try {
          socket.emit(SOCKET_EVENTS.displayState, current);
        } catch {
          /* A failing socket must not break the publisher or other clients. */
        }
        current = pending;
      }
    } finally {
      sending = false;
    }
  };

  const unsubscribe = service.subscribe(deliver);
  const cleanup = (): void => {
    if (!active) return;
    active = false;
    pending = undefined;
    unsubscribe();
    socket.off("disconnect", cleanup);
  };
  socket.once("disconnect", cleanup);

  // Same synchronous tick as the subscription, by design (see header).
  deliver(service.getSnapshot(), true);
  initializing = false;
  if (pending !== undefined && active) {
    const queued = pending;
    pending = undefined;
    deliver(queued);
  }

  return cleanup;
}
