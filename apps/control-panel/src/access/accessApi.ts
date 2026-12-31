import type {
  AccessDeviceListResponse,
  AccessErrorCode,
  AccessErrorResponse,
  AccessSessionResponse,
} from "@miroli/shared";

/**
 * Typed client for the MC-003I2 access HTTP contract (MC-003I3).
 * Mutations carry the exact `X-Miroli-Action: access` header and JSON
 * bodies with no extra keys; the HttpOnly cookie is never read by JS.
 * Every request has a finite timeout, and a network failure is reported
 * as an uncertain outcome the caller must verify against server state.
 */

export type AccessFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface AccessApiErrorShape {
  code: string;
  status: number;
  attemptsRemaining?: number | undefined;
  lockoutUntil?: string | undefined;
  expiresAt?: string | undefined;
  /** True when the request may or may not have been committed. */
  uncertain: boolean;
}

export class AccessApiError extends Error implements AccessApiErrorShape {
  code: string;
  status: number;
  attemptsRemaining?: number | undefined;
  lockoutUntil?: string | undefined;
  expiresAt?: string | undefined;
  uncertain: boolean;

  constructor(shape: AccessApiErrorShape) {
    super(shape.code);
    this.name = "AccessApiError";
    this.code = shape.code;
    this.status = shape.status;
    this.attemptsRemaining = shape.attemptsRemaining;
    this.lockoutUntil = shape.lockoutUntil;
    this.expiresAt = shape.expiresAt;
    this.uncertain = shape.uncertain;
  }
}

const ACCESS_ACTION = "access";

export interface AccessApi {
  getSession(): Promise<AccessSessionResponse>;
  redeem(pin: string, name: string): Promise<{ device: unknown }>;
  logout(): Promise<unknown>;
  listDevices(): Promise<AccessDeviceListResponse>;
  renameDevice(deviceId: string, name: string): Promise<unknown>;
  revokeDevice(deviceId: string): Promise<unknown>;
  revokeOthers(): Promise<unknown>;
  createInvite(role: "panel" | "display"): Promise<unknown>;
  cancelInvite(): Promise<unknown>;
  setProtection(protectionEnabled: boolean): Promise<unknown>;
  proposeTransfer(targetDeviceId: string): Promise<unknown>;
  acceptTransfer(proposalId: string): Promise<unknown>;
  cancelTransfer(proposalId: string): Promise<unknown>;
}

export function createAccessApi(
  fetchFn: AccessFetch = (input, init) => fetch(input, init),
  timeoutMs = 10_000,
): AccessApi {
  async function request<T>(path: string, init: RequestInit, mutation: boolean): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = init.signal ?? controller.signal;
    try {
      const response = await fetchFn(path, { ...init, signal, cache: "no-store" });
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!response.ok) {
        const errorBody = body as Partial<AccessErrorResponse> | null;
        throw new AccessApiError({
          code: typeof errorBody?.code === "string" ? errorBody.code : "access-unavailable",
          status: response.status,
          attemptsRemaining: errorBody?.attemptsRemaining,
          lockoutUntil: errorBody?.lockoutUntil,
          expiresAt: errorBody?.expiresAt,
          uncertain: false,
        });
      }
      // A 2xx header alone cannot confirm a write if the JSON stream broke.
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("Missing access response");
      }
      return body as T;
    } catch (error) {
      if (error instanceof AccessApiError) throw error;
      throw new AccessApiError({
        code: "network",
        status: 0,
        uncertain: mutation,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const post = <T>(path: string, body: unknown): Promise<T> =>
    request<T>(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Miroli-Action": ACCESS_ACTION },
        body: JSON.stringify(body),
      },
      true,
    );

  return {
    getSession: () =>
      request<AccessSessionResponse>(
        "/api/v1/access/session",
        { headers: { Accept: "application/json" } },
        false,
      ),
    redeem: (pin, name) => post("/api/v1/access/redeem", { pin, name }),
    logout: () => post("/api/v1/access/logout", {}),
    listDevices: () =>
      request<AccessDeviceListResponse>(
        "/api/v1/access/devices",
        { headers: { Accept: "application/json" } },
        false,
      ),
    renameDevice: (deviceId, name) =>
      post(`/api/v1/access/devices/${encodeURIComponent(deviceId)}/rename`, { name }),
    revokeDevice: (deviceId) =>
      post(`/api/v1/access/devices/${encodeURIComponent(deviceId)}/revoke`, {}),
    revokeOthers: () => post("/api/v1/access/revoke-others", {}),
    createInvite: (role) => post("/api/v1/access/invites", { role }),
    cancelInvite: () => post("/api/v1/access/invites/cancel", {}),
    setProtection: (protectionEnabled) => post("/api/v1/access/protection", { protectionEnabled }),
    proposeTransfer: (targetDeviceId) =>
      post("/api/v1/access/ownership/propose", { targetDeviceId }),
    acceptTransfer: (proposalId) => post("/api/v1/access/ownership/accept", { proposalId }),
    cancelTransfer: (proposalId) => post("/api/v1/access/ownership/cancel", { proposalId }),
  };
}

/** Russian message for a server access error code (no raw codes shown). */
export function accessErrorMessage(code: string): string {
  switch (code) {
    case "invalid-pin":
      return "Неверный код. Попробуйте ещё раз.";
    case "pin-rate-limited":
      return "Слишком много неверных попыток. Подождите немного и повторите.";
    case "invite-expired":
      return "Код истёк. Попросите владельца открыть новое приглашение.";
    case "invite-unavailable":
      return "Сейчас нет активного приглашения. Попросите владельца открыть «Устройства» → «Добавить устройство».";
    case "invite-already-active":
      return "Приглашение уже открыто. Дождитесь его завершения или отмените его.";
    case "device-limit":
      return "Достигнуто максимальное число доверенных устройств.";
    case "invalid-name":
      return "Название не подходит: используйте от 1 до 64 символов без управляющих знаков.";
    case "invalid-body":
      return "Некорректные данные. Проверьте код и название.";
    case "forbidden":
      return "Это действие сейчас недоступно для вашей роли.";
    case "not-found":
      return "Устройство не найдено. Список будет обновлён.";
    case "sole-owner":
      return "Владельца нельзя отозвать или завершить его сессию таким способом.";
    case "transfer-already-pending":
      return "Предложение передачи уже активно.";
    case "transfer-unavailable":
      return "Предложение передачи недоступно или уже истекло.";
    case "invalid-target":
      return "Владение можно передать только доверенной панели.";
    case "too-many-requests":
      return "Зеркало сейчас перегружено. Попробуйте ещё раз чуть позже.";
    case "storage-not-committed":
      return "Изменение не сохранено. Проверьте состояние и повторите действие.";
    case "storage-blocked":
    case "access-unavailable":
      return "Хранилище доступа сейчас недоступно.";
    case "session-already-active":
      return "Сессия уже активна в этом браузере.";
    case "unsupported-media-type":
      return "Некорректный запрос. Обновите страницу и повторите.";
    case "network":
      return "Нет связи с зеркалом. Проверьте сеть и повторите.";
    default:
      return "Не удалось выполнить действие. Попробуйте ещё раз.";
  }
}

export type { AccessErrorCode };
