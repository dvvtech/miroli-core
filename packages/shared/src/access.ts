/**
 * Access HTTP contract (MC-003I2, for MC-003I3).
 *
 * Browser-safe DTOs only: session secrets never appear here (the sole
 * carrier is the HttpOnly `miroli_session` cookie), the PIN appears only
 * in the local-display `access:setup` event, and error responses carry
 * safe codes plus PIN state-machine extras — never messages, paths or
 * stack text.
 */

export type AccessRole = "owner" | "panel" | "display";

export interface AccessSafeDevice {
  id: string;
  name: string;
  role: AccessRole;
}

export interface AccessSafeInvite {
  role: AccessRole;
  expiresAt: string;
  attemptsRemaining: number;
}

export interface AccessSafeTransfer {
  proposalId: string;
  fromDeviceId: string;
  toDeviceId: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Safe own-session view for `GET /api/v1/access/session`. Unknown clients
 * learn only availability (`state`, `protectionEnabled`, `hasOwner`,
 * `inviteAvailable`); device, invite and transfer details appear only
 * for the authenticated device they belong to.
 */
export interface AccessSessionResponse {
  /** Development-only reconnect hint. Socket admission remains independent. */
  devDisplayEligible?: boolean;
  state: "not-opened" | "setup-pending" | "ready" | "closed" | "blocked" | "destroyed";
  protectionEnabled: boolean | null;
  hasOwner: boolean;
  authenticated: boolean;
  device: AccessSafeDevice | null;
  inviteAvailable: boolean;
  invite: AccessSafeInvite | null;
  ownershipTransfer: AccessSafeTransfer | null;
}

export interface AccessDeviceListResponse {
  devices: Array<{
    id: string;
    name: string;
    role: AccessRole;
    createdAt: string;
    lastActivityAt: string;
    isCurrent: boolean;
    connected: boolean;
  }>;
}

export type AccessErrorCode =
  | "forbidden"
  | "access-unavailable"
  | "unsupported-media-type"
  | "invalid-body"
  | "invalid-name"
  | "not-found"
  | "sole-owner"
  | "invite-unavailable"
  | "invite-expired"
  | "invite-already-active"
  | "invalid-pin"
  | "pin-rate-limited"
  | "device-limit"
  | "session-already-active"
  | "transfer-already-pending"
  | "transfer-unavailable"
  | "invalid-target"
  | "too-many-requests"
  | "storage-not-committed";

export interface AccessErrorResponse {
  code: AccessErrorCode;
  attemptsRemaining?: number | undefined;
  lockoutUntil?: string | undefined;
  expiresAt?: string | undefined;
}

export interface RedeemRequest {
  pin: string;
  name: string;
}

export interface RenameDeviceRequest {
  name: string;
}

export interface CreateInviteRequest {
  role: "panel" | "display";
}

export interface SetProtectionRequest {
  protectionEnabled: boolean;
}

export interface ProposeTransferRequest {
  targetDeviceId: string;
}

export interface TransferRequest {
  proposalId: string;
}

/** Server -> panel: generic notice to re-read the permitted access state. */
export interface AccessChangedPayload {
  reason:
    | "device-added"
    | "device-revoked"
    | "devices-revoked"
    | "device-renamed"
    | "protection-changed"
    | "ownership-transferred"
    | "storage-blocked"
    | "invite-changed"
    | "transfer-changed"
    | "device-connection-changed";
}

/** Server -> the Display socket whose session was revoked, before disconnect. */
export interface AccessRevokedPayload {
  reason: "revoked" | "storage-blocked";
}

/**
 * Server -> verified local Display only (separate channel, never in
 * `display:state`). `pin: null` clears a stale code. `generation` is
 * monotonic per backend instance: clients ignore lower generations.
 */
export interface AccessSetupPayload {
  generation: number;
  pin: string | null;
  role: AccessRole | null;
  panelUrl: string | null;
  /**
   * IPv4 panel URL to show as a first-pairing fallback when `panelUrl`
   * uses the configured local hostname (MC-003J5B); absent on older
   * backends. Presence of a hostname is not proof it resolves.
   */
  panelFallbackUrl?: string | null;
  expiresAt: string | null;
}
