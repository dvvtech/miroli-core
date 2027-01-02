import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  MAX_ACCESS_DEVICES,
  sanitizeAccessDeviceName,
  type AccessDeviceRole,
  type AccessDocument,
  type AccessWriteResult,
  type StoredAccessDevice,
} from "./storage.js";
import { AccessStorage } from "./storage.js";

/**
 * In-memory access service (MC-003I1). Trusted devices, roles, the
 * protection flag and session verifiers are persisted (see storage.ts);
 * the one-time PIN, ownership-transfer proposals and connection state
 * live only in memory and die with the process.
 *
 * This module is not wired into buildApp/HTTP/Socket.IO yet (MC-003I2).
 * Callers inside the backend authenticate with the opaque session
 * secret; a public device id, an IP address, the `kind` handshake value
 * or a device name never authenticate anyone. Secrets appear only in
 * the direct redeem result — never in views, events or errors.
 *
 * Lost-secret limitation: if the redeem response carrying the first
 * session secret is lost after the device record was committed, the
 * secret cannot be re-issued by this module. Until physical recovery
 * (MC-008) the owner can revoke that device and enrol it again, or the
 * mirror stays as it is. No endpoint re-opens first assignment.
 */

export const PIN_TTL_MS = 120_000;
export const PIN_MAX_WRONG_ATTEMPTS = 5;
/** Mirror-wide pause after the wrong-attempt budget is exhausted. */
export const PIN_LOCKOUT_MS = 60_000;
export const OWNERSHIP_TRANSFER_TTL_MS = 300_000;
export const SESSION_SECRET_BYTES = 32;

export type AccessInviteRole = "owner" | "panel" | "display";

export type AccessPermission =
  | "ordinary.manage"
  | "configuration.read"
  | "configuration.write"
  | "pages.switch"
  | "devices.list"
  | "devices.rename"
  | "devices.revoke"
  | "devices.revokeOthers"
  | "device.logoutOwn"
  | "access.invite"
  | "access.protection"
  | "ownership.transfer.propose"
  | "ownership.transfer.accept"
  | "ownership.transfer.cancel"
  | "display.view";

export type AccessPrincipal =
  { kind: "device"; deviceId: string; name: string; role: AccessDeviceRole } | { kind: "unknown" };

export interface AccessDeviceView {
  id: string;
  name: string;
  role: AccessDeviceRole;
  createdAt: string;
  lastActivityAt: string;
  isCurrent: boolean;
  connected: boolean;
}

/** Safe invite status: no PIN, ever. */
export interface AccessInviteView {
  role: AccessInviteRole;
  expiresAt: string;
  attemptsRemaining: number;
}

/** Internal-only view for the local mirror screen; never sent to panels. */
export interface AccessLocalPinView {
  pin: string;
  role: AccessInviteRole;
  expiresAt: string;
}

export interface AccessTransferView {
  proposalId: string;
  fromDeviceId: string;
  toDeviceId: string;
  createdAt: string;
  expiresAt: string;
}

export type AccessServiceState =
  "not-opened" | "setup-pending" | "ready" | "closed" | "blocked" | "destroyed";

export interface AccessStatusView {
  state: AccessServiceState;
  /** Present only in the `closed` state; never a filesystem message. */
  closedReason?: "missing" | "invalid" | "unsupported-version" | "read-error" | undefined;
  protectionEnabled: boolean | null;
  hasOwner: boolean;
  deviceCount: number;
  invite: AccessInviteView | null;
  pinLockoutUntil: string | null;
  ownershipTransfer: AccessTransferView | null;
}

export type AccessChangeEvent =
  | { type: "device-added"; affectedDeviceIds: readonly string[] }
  | { type: "device-revoked"; affectedDeviceIds: readonly string[] }
  | { type: "devices-revoked"; affectedDeviceIds: readonly string[] }
  | { type: "device-renamed"; affectedDeviceIds: readonly string[] }
  | { type: "protection-changed"; affectedDeviceIds: readonly string[]; protectionEnabled: boolean }
  | { type: "ownership-transferred"; affectedDeviceIds: readonly string[] }
  | { type: "storage-blocked"; affectedDeviceIds: readonly string[] };

export type AccessListener = (event: AccessChangeEvent) => void;

export type AccessErrorCode =
  | "not-opened"
  | "closed"
  | "storage-blocked"
  | "destroyed"
  | "forbidden"
  | "sole-owner"
  | "not-found"
  | "invalid-name"
  | "invalid-target"
  | "invite-unavailable"
  | "invite-expired"
  | "invite-already-active"
  | "invalid-pin"
  | "pin-rate-limited"
  | "device-limit"
  | "storage-not-committed"
  | "transfer-already-pending"
  | "transfer-unavailable";

export interface AccessError {
  code: AccessErrorCode;
  /** Safe, secret-free extras for the PIN state machine only. */
  attemptsRemaining?: number | undefined;
  lockoutUntil?: string | undefined;
  expiresAt?: string | undefined;
}

export type AccessResult<T> = { ok: true; value: T } | { ok: false; error: AccessError };

export interface AccessServiceOptions {
  storage: AccessStorage;
  /** Millisecond clock; injectable for deterministic tests. */
  now?: () => number;
  /** Six-digit PIN source; defaults to the cryptographic generator. */
  generatePin?: () => string;
  /** Opaque session secret source; defaults to 32 random bytes, base64url. */
  generateSessionSecret?: () => string;
  /** Device/proposal id source; defaults to random UUIDs. */
  generateId?: () => string;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface ActiveInvite {
  pin: string;
  role: AccessInviteRole;
  generation: number;
  expiresAtMs: number;
  wrongAttempts: number;
}

interface ActiveTransfer {
  proposalId: string;
  fromDeviceId: string;
  toDeviceId: string;
  createdAtMs: number;
  expiresAtMs: number;
}

const ok = <T>(value: T): AccessResult<T> => ({ ok: true, value });
const err = <T>(error: AccessError): AccessResult<T> => ({ ok: false, error });

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("base64url");
}

function verifierMatches(candidate: string, stored: string): boolean {
  const a = Buffer.from(candidate, "base64url");
  const b = Buffer.from(stored, "base64url");
  return a.length === b.length && timingSafeEqual(a, b);
}

function cloneDocument(document: AccessDocument): AccessDocument {
  // Documents are validated plain JSON, so a JSON round-trip is exact.
  return JSON.parse(JSON.stringify(document)) as AccessDocument;
}

export class AccessService {
  readonly #storage: AccessStorage;
  readonly #now: () => number;
  readonly #generatePin: () => string;
  readonly #generateSessionSecret: () => string;
  readonly #generateId: () => string;
  readonly #setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;

  #document: AccessDocument | null = null;
  #opened = false;
  #closedReason: AccessStatusView["closedReason"];
  #blocked = false;
  #destroyed = false;

  #invite: ActiveInvite | null = null;
  #inviteGeneration = 0;
  #inviteTimer: unknown;
  #hasInviteTimer = false;
  #lockoutUntilMs: number | null = null;

  #transfer: ActiveTransfer | null = null;

  readonly #connected = new Map<string, Set<string>>();
  readonly #issued = new WeakSet<AccessPrincipal>();
  /** Heartbeat overlay: activity never writes the disk per beat. */
  readonly #lastActivity = new Map<string, string>();
  readonly #listeners = new Set<AccessListener>();

  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: AccessServiceOptions) {
    this.#storage = options.storage;
    this.#now = options.now ?? (() => Date.now());
    this.#generatePin =
      options.generatePin ?? (() => String(randomInt(0, 1_000_000)).padStart(6, "0"));
    this.#generateSessionSecret =
      options.generateSessionSecret ??
      (() => randomBytes(SESSION_SECRET_BYTES).toString("base64url"));
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.#setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.#clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Trusted one-time preparation of a clean store (see AccessStorage). */
  static prepareNew(storage: AccessStorage): Promise<AccessWriteResult> {
    return storage.prepareNew();
  }

  // ---------------------------------------------------------------- open

  /**
   * Ordinary opening. A missing/corrupt/unknown-version store closes
   * access (`closed`) instead of opening first assignment; only a
   * correctly prepared `new` document yields `setup-pending`.
   */
  open(): Promise<AccessStatusView> {
    return this.#enqueue(() => this.#open());
  }

  async #open(): Promise<AccessStatusView> {
    if (this.#destroyed) return this.getStatus();
    if (this.#blocked) return this.getStatus();
    if (this.#document !== null) return this.getStatus();
    const read = await this.#storage.read();
    if (this.#destroyed) return this.getStatus();
    this.#opened = true;
    switch (read.status) {
      case "ok":
        this.#document = read.value;
        this.#closedReason = undefined;
        break;
      case "missing":
        this.#document = null;
        this.#closedReason = "missing";
        break;
      case "unsupported-version":
        this.#document = null;
        this.#closedReason = "unsupported-version";
        break;
      case "invalid":
        this.#document = null;
        this.#closedReason = "invalid";
        break;
      case "error":
        this.#document = null;
        this.#closedReason = "read-error";
        break;
    }
    return this.getStatus();
  }

  getStatus(): AccessStatusView {
    this.#refreshEphemeral(this.#now());
    const document = this.#document;
    const state: AccessServiceState = this.#destroyed
      ? "destroyed"
      : this.#blocked
        ? "blocked"
        : !this.#opened
          ? "not-opened"
          : document === null
            ? "closed"
            : document.state === "new"
              ? "setup-pending"
              : "ready";
    return {
      state,
      ...(state === "closed" && this.#closedReason ? { closedReason: this.#closedReason } : {}),
      protectionEnabled: document?.protectionEnabled ?? null,
      hasOwner: document?.devices.some((d) => d.role === "owner") ?? false,
      deviceCount: document?.devices.length ?? 0,
      invite: this.#inviteView(),
      pinLockoutUntil:
        this.#lockoutUntilMs === null ? null : new Date(this.#lockoutUntilMs).toISOString(),
      ownershipTransfer: this.#transferView(),
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#clearInviteTimer();
    this.#invite = null;
    this.#inviteGeneration += 1;
    this.#transfer = null;
    this.#connected.clear();
    this.#lastActivity.clear();
    this.#listeners.clear();
  }

  // ---------------------------------------------------------- principals

  /** Resolves a session secret to a principal; anything else is unknown. */
  getPrincipal(sessionSecret: unknown): AccessPrincipal {
    const device = this.#deviceBySecret(sessionSecret);
    if (device === null) return { kind: "unknown" };
    const principal: AccessPrincipal = Object.freeze({
      kind: "device",
      deviceId: device.id,
      name: device.name,
      role: device.role,
    });
    this.#issued.add(principal);
    return principal;
  }

  /** Alias kept explicit for transport code in I2. */
  authenticate(sessionSecret: unknown): AccessPrincipal {
    return this.getPrincipal(sessionSecret);
  }

  /**
   * Permission matrix. The role comes only from the stored device
   * record, never from the caller. In open mode (protection off) an
   * unknown client gets ordinary management only — no device list, no
   * PIN/administration, no display stream. A display device stays
   * limited in both modes.
   */
  hasPermission(principal: AccessPrincipal, permission: AccessPermission): boolean {
    if (this.#destroyed || this.#blocked || this.#document === null) return false;
    if (principal.kind === "unknown") {
      // Open-mode guest (MC-004A, T5): ordinary management and page
      // switching only — never the configuration document itself.
      return (
        this.#document.protectionEnabled === false &&
        (permission === "ordinary.manage" || permission === "pages.switch")
      );
    }
    if (!this.#issued.has(principal)) return false;
    const current = this.#document.devices.find((d) => d.id === principal.deviceId);
    if (!current || current.role !== principal.role) return false;
    switch (current.role) {
      case "owner":
        return (
          permission !== "device.logoutOwn" &&
          permission !== "ownership.transfer.accept" &&
          permission !== "display.view"
        );
      case "panel":
        return (
          permission === "ordinary.manage" ||
          permission === "configuration.read" ||
          permission === "configuration.write" ||
          permission === "pages.switch" ||
          permission === "devices.list" ||
          permission === "devices.rename" ||
          permission === "device.logoutOwn" ||
          permission === "ownership.transfer.accept" ||
          permission === "ownership.transfer.cancel"
        );
      case "display":
        return permission === "display.view";
    }
  }

  /** Heartbeat: updates in-memory activity only, never the disk. */
  recordActivity(sessionSecret: unknown): boolean {
    const device = this.#deviceBySecret(sessionSecret);
    if (device === null) return false;
    this.#lastActivity.set(device.id, new Date(this.#now()).toISOString());
    return true;
  }

  /** Connection registry for safe device views (driven by I2 transport). */
  setDeviceConnected(deviceId: string, connected: boolean, connectionId = "default"): boolean {
    if (this.#destroyed || this.#blocked || this.#document === null) return false;
    if (!this.#document.devices.some((d) => d.id === deviceId)) return false;
    const live = this.#connected.get(deviceId) ?? new Set<string>();
    if (connected) live.add(connectionId);
    else live.delete(connectionId);
    if (live.size) this.#connected.set(deviceId, live);
    else this.#connected.delete(deviceId);
    return true;
  }

  listDevices(actorSecret: unknown): AccessResult<AccessDeviceView[]> {
    const actor = this.#deviceBySecret(actorSecret);
    if (actor === null || !this.hasPermission(this.getPrincipal(actorSecret), "devices.list")) {
      return err({ code: "forbidden" });
    }
    const document = this.#document as AccessDocument;
    return ok(document.devices.map((device) => this.#deviceView(device, actor.id)));
  }

  // -------------------------------------------------------------- invites

  /**
   * Issues (or reuses) the primary PIN for the local mirror screen.
   * Only in the prepared `new` state; the result never contains the PIN.
   * An expired setup code is renewed here and by the expiry timer —
   * never by a network client.
   */
  issueSetupPinForLocalDisplay(): Promise<AccessResult<AccessInviteView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const locked = this.#activeLockoutError();
      if (locked) return err(locked);
      const document = this.#document as AccessDocument;
      if (document.state !== "new") return err({ code: "forbidden" });
      if (this.#invite !== null) return ok(this.#inviteView() as AccessInviteView);
      const issued = this.#issueInvite("owner");
      if (!issued) return err({ code: "forbidden" });
      return ok(this.#inviteView() as AccessInviteView);
    });
  }

  /**
   * Internal-only secret read for the local mirror screen. Renews an
   * expired setup code (unless locked out) and drops an expired
   * additional invite. I2 must call this only for the physical screen.
   */
  readActivePinForLocalDisplay(): Promise<AccessResult<AccessLocalPinView | undefined>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const document = this.#document as AccessDocument;
      if (this.#invite === null && document.state === "new" && !this.#activeLockoutError()) {
        this.#issueInvite("owner");
      }
      if (this.#invite === null) return ok(undefined);
      return ok({
        pin: this.#invite.pin,
        role: this.#invite.role,
        expiresAt: new Date(this.#invite.expiresAtMs).toISOString(),
      });
    });
  }

  /** Owner-only: open `panel`/`display` enrolment. Result has no PIN. */
  createInvite(
    actorSecret: unknown,
    role: "panel" | "display",
  ): Promise<AccessResult<AccessInviteView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const document = this.#document as AccessDocument;
      if (document.state !== "active") return err({ code: "forbidden" });
      const actor = this.#requireOwner(actorSecret);
      if (!actor) return err({ code: "forbidden" });
      const locked = this.#activeLockoutError();
      if (locked) return err(locked);
      if (this.#invite !== null) return err({ code: "invite-already-active" });
      if (document.devices.length >= MAX_ACCESS_DEVICES) return err({ code: "device-limit" });
      if (!this.#issueInvite(role)) return err({ code: "forbidden" });
      return ok(this.#inviteView() as AccessInviteView);
    });
  }

  /** Owner-only cancellation of an additional invite. */
  cancelInvite(actorSecret: unknown): Promise<AccessResult<null>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      if (!this.#requireOwner(actorSecret)) return err({ code: "forbidden" });
      if (this.#invite === null) return err({ code: "invite-unavailable" });
      this.#clearInvite();
      return ok(null);
    });
  }

  /** Internal cancellation of the setup invite (physical/local action). */
  cancelSetupInvite(): Promise<AccessResult<null>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const document = this.#document as AccessDocument;
      if (document.state !== "new") return err({ code: "forbidden" });
      if (this.#invite === null) return err({ code: "invite-unavailable" });
      this.#clearInvite();
      return ok(null);
    });
  }

  /**
   * Redeems the single active PIN. The role is the one fixed at issue
   * time; the caller cannot choose another. A malformed or wrong PIN
   * counts against the mirror-wide budget; the fifth failure closes
   * the invite and starts the 60 s lockout.
   */
  redeemInvite(
    pin: unknown,
    deviceName: unknown,
  ): Promise<AccessResult<{ sessionSecret: string; device: AccessDeviceView }>> {
    return this.#enqueue(async () => {
      // Expiry is checked before any refresh/renewal so an expired code
      // reports `invite-expired` and never triggers setup renewal.
      if (this.#destroyed) return err({ code: "destroyed" });
      if (this.#blocked) return err({ code: "storage-blocked" });
      if (!this.#opened) return err({ code: "not-opened" });
      if (this.#document === null) return err({ code: "closed" });
      if (this.#invite !== null && this.#now() >= this.#invite.expiresAtMs) {
        this.#clearInvite();
        return err({ code: "invite-expired" });
      }
      this.#refreshEphemeral(this.#now());
      const name = sanitizeAccessDeviceName(deviceName);
      if (name === undefined) return err({ code: "invalid-name" });
      const locked = this.#activeLockoutError();
      if (locked) return err(locked);
      if (this.#invite === null) return err({ code: "invite-unavailable" });
      const invite = this.#invite;
      const candidate = typeof pin === "string" ? pin : "";
      const matches =
        /^\d{6}$/.test(candidate) &&
        timingSafeEqual(Buffer.from(candidate, "utf8"), Buffer.from(invite.pin, "utf8"));
      if (!matches) {
        invite.wrongAttempts += 1;
        const remaining = PIN_MAX_WRONG_ATTEMPTS - invite.wrongAttempts;
        if (invite.wrongAttempts >= PIN_MAX_WRONG_ATTEMPTS) {
          this.#clearInvite();
          this.#lockoutUntilMs = this.#now() + PIN_LOCKOUT_MS;
          return err({
            code: "invalid-pin",
            attemptsRemaining: 0,
            lockoutUntil: new Date(this.#lockoutUntilMs).toISOString(),
          });
        }
        return err({ code: "invalid-pin", attemptsRemaining: remaining });
      }
      const document = this.#document as AccessDocument;
      if (document.devices.length >= MAX_ACCESS_DEVICES) return err({ code: "device-limit" });
      const nowIso = new Date(this.#now()).toISOString();
      const sessionSecret = this.#generateSessionSecret();
      const device: StoredAccessDevice = {
        id: this.#generateId().toLowerCase(),
        name,
        role: invite.role,
        sessionVerifier: hashSecret(sessionSecret),
        createdAt: nowIso,
        lastActivityAt: nowIso,
      };
      const next = cloneDocument(document);
      next.devices.push(device);
      if (invite.role === "owner") next.state = "active";
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#clearInvite();
      this.#emit({ type: "device-added", affectedDeviceIds: [device.id] });
      return ok({ sessionSecret, device: this.#deviceView(device, device.id) });
    });
  }

  // ----------------------------------------------------------- management

  /** Owner renames any device; a trusted panel renames only itself. */
  renameDevice(
    actorSecret: unknown,
    deviceId: string,
    deviceName: unknown,
  ): Promise<AccessResult<AccessDeviceView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const actor = this.#deviceBySecret(actorSecret);
      if (actor === null) return err({ code: "forbidden" });
      const name = sanitizeAccessDeviceName(deviceName);
      if (name === undefined) return err({ code: "invalid-name" });
      const document = this.#document as AccessDocument;
      const target = document.devices.find((d) => d.id === deviceId);
      if (!target) return err({ code: "not-found" });
      if (actor.role !== "owner" && actor.id !== target.id) return err({ code: "forbidden" });
      if (actor.role === "display") return err({ code: "forbidden" });
      if (target.name === name) return ok(this.#deviceView(target, actor.id));
      const next = cloneDocument(document);
      const stored = next.devices.find((d) => d.id === target.id) as StoredAccessDevice;
      stored.name = name;
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      const updated = (this.#document as AccessDocument).devices.find(
        (d) => d.id === target.id,
      ) as StoredAccessDevice;
      this.#emit({ type: "device-renamed", affectedDeviceIds: [target.id] });
      return ok(this.#deviceView(updated, actor.id));
    });
  }

  /** Owner-only single revocation; the sole owner can never be revoked. */
  revokeDevice(actorSecret: unknown, deviceId: string): Promise<AccessResult<null>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      if (!this.#requireOwner(actorSecret)) return err({ code: "forbidden" });
      const document = this.#document as AccessDocument;
      const target = document.devices.find((d) => d.id === deviceId);
      if (!target) return err({ code: "not-found" });
      if (target.role === "owner") return err({ code: "sole-owner" });
      const next = cloneDocument(document);
      next.devices = next.devices.filter((d) => d.id !== target.id);
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#afterDevicesRemoved([target.id]);
      this.#emit({ type: "device-revoked", affectedDeviceIds: [target.id] });
      return ok(null);
    });
  }

  /** Owner-only: end every other device session in one commit. */
  revokeOtherDevices(actorSecret: unknown): Promise<AccessResult<{ revokedDeviceIds: string[] }>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      if (!this.#requireOwner(actorSecret)) return err({ code: "forbidden" });
      const document = this.#document as AccessDocument;
      const removed = document.devices.filter((d) => d.role !== "owner").map((d) => d.id);
      if (removed.length === 0) return ok({ revokedDeviceIds: [] });
      const next = cloneDocument(document);
      next.devices = next.devices.filter((d) => d.role === "owner");
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#afterDevicesRemoved(removed);
      this.#emit({ type: "devices-revoked", affectedDeviceIds: removed });
      return ok({ revokedDeviceIds: removed });
    });
  }

  /**
   * Trusted-panel self logout revokes that device. The sole owner
   * cannot log out this way — that would bypass the sole-owner rule.
   */
  logoutOwnDevice(actorSecret: unknown): Promise<AccessResult<null>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const actor = this.#deviceBySecret(actorSecret);
      if (actor === null || actor.role === "display") return err({ code: "forbidden" });
      if (actor.role === "owner") return err({ code: "sole-owner" });
      const next = cloneDocument(this.#document as AccessDocument);
      next.devices = next.devices.filter((d) => d.id !== actor.id);
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#afterDevicesRemoved([actor.id]);
      this.#emit({ type: "device-revoked", affectedDeviceIds: [actor.id] });
      return ok(null);
    });
  }

  /**
   * Owner-only protection toggle. Trusted records are kept either way;
   * enabling protection cuts guest rights immediately (the change event
   * is what I2 uses to drop guest connections).
   */
  setProtectionEnabled(
    actorSecret: unknown,
    enabled: boolean,
  ): Promise<AccessResult<AccessStatusView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      if (!this.#requireOwner(actorSecret)) return err({ code: "forbidden" });
      const document = this.#document as AccessDocument;
      if (document.protectionEnabled === enabled) return ok(this.getStatus());
      const next = cloneDocument(document);
      next.protectionEnabled = enabled;
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#emit({
        type: "protection-changed",
        affectedDeviceIds: [],
        protectionEnabled: enabled,
      });
      return ok(this.getStatus());
    });
  }

  // ------------------------------------------------------------- transfer

  /**
   * Owner proposes transfer to an existing trusted panel. The proposal
   * itself is the owner's explicit confirmation; it lives in memory
   * only and expires after OWNERSHIP_TRANSFER_TTL_MS. Re-proposing the
   * same target while pending returns the same proposal.
   */
  proposeOwnershipTransfer(
    actorSecret: unknown,
    targetDeviceId: string,
  ): Promise<AccessResult<AccessTransferView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const actor = this.#requireOwner(actorSecret);
      if (!actor) return err({ code: "forbidden" });
      const document = this.#document as AccessDocument;
      const target = document.devices.find((d) => d.id === targetDeviceId);
      if (!target) return err({ code: "not-found" });
      if (target.role !== "panel") return err({ code: "invalid-target" });
      if (this.#transfer !== null) {
        if (this.#transfer.fromDeviceId === actor.id && this.#transfer.toDeviceId === target.id) {
          return ok(this.#transferView() as AccessTransferView);
        }
        return err({ code: "transfer-already-pending" });
      }
      const nowMs = this.#now();
      this.#transfer = {
        proposalId: this.#generateId().toLowerCase(),
        fromDeviceId: actor.id,
        toDeviceId: target.id,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + OWNERSHIP_TRANSFER_TTL_MS,
      };
      return ok(this.#transferView() as AccessTransferView);
    });
  }

  /** Only the chosen panel may accept, with its own session secret. */
  acceptOwnershipTransfer(
    actorSecret: unknown,
    proposalId: string,
  ): Promise<AccessResult<AccessTransferView>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const actor = this.#deviceBySecret(actorSecret);
      if (actor === null || this.#transfer === null || this.#transfer.proposalId !== proposalId) {
        return err({ code: "transfer-unavailable" });
      }
      const transfer = this.#transfer;
      if (actor.id !== transfer.toDeviceId || actor.role !== "panel") {
        return err({ code: "forbidden" });
      }
      const document = this.#document as AccessDocument;
      const from = document.devices.find((d) => d.id === transfer.fromDeviceId);
      const to = document.devices.find((d) => d.id === transfer.toDeviceId);
      if (!from || from.role !== "owner" || !to || to.role !== "panel") {
        this.#transfer = null;
        return err({ code: "transfer-unavailable" });
      }
      const next = cloneDocument(document);
      for (const device of next.devices) {
        if (device.id === from.id) device.role = "panel";
        else if (device.id === to.id) device.role = "owner";
      }
      const committed = await this.#commit(next);
      if (!committed) return this.#commitFailure();
      this.#transfer = null;
      this.#clearInvite();
      this.#emit({
        type: "ownership-transferred",
        affectedDeviceIds: [from.id, to.id],
      });
      return ok({
        proposalId: transfer.proposalId,
        fromDeviceId: transfer.fromDeviceId,
        toDeviceId: transfer.toDeviceId,
        createdAt: new Date(transfer.createdAtMs).toISOString(),
        expiresAt: new Date(transfer.expiresAtMs).toISOString(),
      });
    });
  }

  /** Either participant may cancel a pending transfer. */
  cancelOwnershipTransfer(actorSecret: unknown, proposalId: string): Promise<AccessResult<null>> {
    return this.#enqueue(async () => {
      const unusable = this.#unusableError();
      if (unusable) return err(unusable);
      const actor = this.#deviceBySecret(actorSecret);
      if (
        actor === null ||
        this.#transfer === null ||
        this.#transfer.proposalId !== proposalId ||
        (actor.id !== this.#transfer.fromDeviceId && actor.id !== this.#transfer.toDeviceId)
      ) {
        return err({ code: "transfer-unavailable" });
      }
      this.#transfer = null;
      return ok(null);
    });
  }

  /**
   * Subscribes to access-change notifications for I2 transport cleanup.
   * Events fire only after a committed write (or when storage blocks);
   * a throwing listener never cancels the write. Returns an idempotent
   * unsubscribe.
   */
  subscribeAccessChange(listener: AccessListener): () => void {
    this.#listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------- internals

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(operation, operation);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  #unusableError(): AccessError | null {
    // Expiry is always evaluated at operation time, boundary included:
    // a code is valid only while now < expiresAtMs.
    this.#refreshEphemeral(this.#now());
    if (this.#destroyed) return { code: "destroyed" };
    if (this.#blocked) return { code: "storage-blocked" };
    if (!this.#opened) return { code: "not-opened" };
    if (this.#document === null) return { code: "closed" };
    return null;
  }

  #activeLockoutError(): AccessError | null {
    this.#refreshEphemeral(this.#now());
    if (this.#lockoutUntilMs === null) return null;
    return {
      code: "pin-rate-limited",
      lockoutUntil: new Date(this.#lockoutUntilMs).toISOString(),
    };
  }

  #refreshEphemeral(nowMs: number): void {
    if (this.#lockoutUntilMs !== null && nowMs >= this.#lockoutUntilMs) {
      this.#lockoutUntilMs = null;
    }
    if (this.#invite !== null && nowMs >= this.#invite.expiresAtMs) {
      // Lazy expiry only: an unknown client's redeem must not trigger
      // renewal. Renewal happens on the local-screen paths/timer.
      this.#clearInvite();
    }
    if (this.#transfer !== null && nowMs >= this.#transfer.expiresAtMs) {
      this.#transfer = null;
    }
  }

  #issueInvite(role: AccessInviteRole): boolean {
    const pin = this.#generatePin();
    if (!/^\d{6}$/.test(pin)) return false;
    this.#clearInviteTimer();
    this.#inviteGeneration += 1;
    const generation = this.#inviteGeneration;
    const expiresAtMs = this.#now() + PIN_TTL_MS;
    this.#invite = { pin, role, generation, expiresAtMs, wrongAttempts: 0 };
    this.#scheduleInviteTimer(generation, expiresAtMs);
    return true;
  }

  #scheduleInviteTimer(generation: number, expiresAtMs: number): void {
    const delay = Math.max(0, expiresAtMs - this.#now());
    this.#hasInviteTimer = true;
    this.#inviteTimer = this.#setTimer(() => {
      if (this.#destroyed || this.#blocked) return;
      if (this.#invite === null || this.#invite.generation !== generation) return;
      this.#hasInviteTimer = false;
      void this.#enqueue(async () => {
        if (this.#destroyed || this.#blocked) return;
        if (this.#invite === null || this.#invite.generation !== generation) return;
        this.#refreshEphemeral(this.#now());
        // Only the setup code auto-renews, and only for the local
        // screen path; additional invites simply close on expiry.
        const document = this.#document;
        if (
          this.#invite === null &&
          document !== null &&
          document.state === "new" &&
          this.#lockoutUntilMs === null
        ) {
          this.#issueInvite("owner");
        }
      }).catch(() => undefined);
    }, delay);
  }

  #clearInviteTimer(): void {
    if (this.#hasInviteTimer) {
      this.#hasInviteTimer = false;
      try {
        this.#clearTimer(this.#inviteTimer);
      } catch {
        // A broken timer backend must not break access operations; the
        // generation check still guards every stale callback.
      }
    }
  }

  #clearInvite(): void {
    this.#clearInviteTimer();
    this.#invite = null;
    this.#inviteGeneration += 1;
  }

  #inviteView(): AccessInviteView | null {
    if (this.#invite === null) return null;
    return {
      role: this.#invite.role,
      expiresAt: new Date(this.#invite.expiresAtMs).toISOString(),
      attemptsRemaining: PIN_MAX_WRONG_ATTEMPTS - this.#invite.wrongAttempts,
    };
  }

  #transferView(): AccessTransferView | null {
    if (this.#transfer === null) return null;
    return {
      proposalId: this.#transfer.proposalId,
      fromDeviceId: this.#transfer.fromDeviceId,
      toDeviceId: this.#transfer.toDeviceId,
      createdAt: new Date(this.#transfer.createdAtMs).toISOString(),
      expiresAt: new Date(this.#transfer.expiresAtMs).toISOString(),
    };
  }

  #deviceView(device: StoredAccessDevice, currentDeviceId: string | undefined): AccessDeviceView {
    return {
      id: device.id,
      name: device.name,
      role: device.role,
      createdAt: device.createdAt,
      lastActivityAt: this.#lastActivity.get(device.id) ?? device.lastActivityAt,
      isCurrent: currentDeviceId !== undefined && device.id === currentDeviceId,
      connected: this.#connected.has(device.id),
    };
  }

  #deviceBySecret(sessionSecret: unknown): StoredAccessDevice | null {
    if (this.#destroyed || this.#blocked || this.#document === null) return null;
    if (typeof sessionSecret !== "string" || sessionSecret === "") return null;
    const candidate = hashSecret(sessionSecret);
    let found: StoredAccessDevice | null = null;
    for (const device of this.#document.devices) {
      if (verifierMatches(candidate, device.sessionVerifier) && found === null) {
        found = device;
      }
    }
    return found;
  }

  #requireOwner(sessionSecret: unknown): StoredAccessDevice | null {
    const actor = this.#deviceBySecret(sessionSecret);
    return actor !== null && actor.role === "owner" ? actor : null;
  }

  async #commit(next: AccessDocument): Promise<boolean> {
    const result = await this.#storage.write(next);
    if (result.status === "saved") {
      if (this.#destroyed) return false;
      this.#document = result.value;
      return true;
    }
    if (result.status === "commit-uncertain") {
      this.#enterBlocked();
    }
    return false;
  }

  #commitFailure<T>(): AccessResult<T> {
    if (this.#destroyed) return err({ code: "destroyed" });
    if (this.#blocked) return err({ code: "storage-blocked" });
    return err({ code: "storage-not-committed" });
  }

  #enterBlocked(): void {
    if (this.#blocked) return;
    this.#blocked = true;
    this.#clearInvite();
    this.#transfer = null;
    this.#connected.clear();
    this.#emit({ type: "storage-blocked", affectedDeviceIds: [] });
  }

  #afterDevicesRemoved(deviceIds: readonly string[]): void {
    for (const id of deviceIds) {
      this.#connected.delete(id);
      this.#lastActivity.delete(id);
    }
    if (this.#transfer !== null && deviceIds.includes(this.#transfer.toDeviceId)) {
      this.#transfer = null;
    }
  }

  #emit(event: AccessChangeEvent): void {
    if (this.#destroyed && event.type !== "storage-blocked") return;
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A broken consumer never cancels a committed write; I2 cleanup
        // is idempotent and may be repeated on the next event.
      }
    }
  }
}
