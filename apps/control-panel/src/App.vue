<script setup lang="ts">
import {
  SOCKET_EVENTS,
  type AccessRole,
  type AccessSessionResponse,
  type ClientToServerEvents,
  type ConfigurationActionErrorResponse,
  type ConfigurationStatusResponse,
  type HealthResponse,
  type ServerToClientEvents,
} from "@miroli/shared";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { io, type Socket } from "socket.io-client";
import {
  type AccessFetch,
  AccessApiError,
  accessErrorMessage,
  createAccessApi,
} from "./access/accessApi";
import {
  browserSuggestedName,
  canRenameDevice,
  canRevokeDevice,
  formatCountdown,
  formatDateTimeRu,
  remainingMs,
  roleLabel,
  sanitizePinInput,
  validateDeviceName,
} from "./access/accessView";

type ConnectionState = "connected" | "connecting" | "disconnected";
type AccessDeviceEntry = {
  id: string;
  name: string;
  role: AccessRole;
  createdAt: string;
  lastActivityAt: string;
  isCurrent: boolean;
  connected: boolean;
};

const lifetime = new window.AbortController();
const panelFetch: AccessFetch = (url, init) => {
  const signal = window.AbortSignal.any([
    lifetime.signal,
    init?.signal ?? window.AbortSignal.timeout(10_000),
  ]);
  return fetch(url, { ...init, signal });
};
const api = createAccessApi(panelFetch);
const connectionState = ref<ConnectionState>("connecting");
const health = ref<HealthResponse | null>(null);
const healthError = ref<string | null>(null);
const lastSentAt = ref<number | null>(null);

const access = ref<AccessSessionResponse | null>(null);
const accessLoadState = ref<"loading" | "unavailable" | "ready">("loading");
const accessCheckPending = ref(false);
const authorized = computed(() => {
  const current = access.value;
  if (current === null) return false;
  if (current.device !== null) return current.device.role !== "display";
  return current.protectionEnabled === false && current.state === "ready";
});
const currentRole = computed<AccessRole | null>(() => access.value?.device?.role ?? null);
const isOwner = computed(() => currentRole.value === "owner");
const isPanel = computed(() => currentRole.value === "panel");
const isGuest = computed(() => authorized.value && access.value?.device === null);
const canManageDevices = computed(() => isOwner.value || isPanel.value);
const commandsEnabled = computed(
  () => authorized.value && connectionState.value === "connected" && !accessCheckPending.value,
);

const configStatus = ref<ConfigurationStatusResponse | null>(null);
const configError = ref<string | null>(null);
const retryNotice = ref<string | null>(null);
const retrying = ref(false);
let configSeq = 0;
let refreshAfterRetry = false;

let socket: Socket<ServerToClientEvents, ClientToServerEvents> | undefined;

// --- Access session / devices state (MC-003I3) ---
let accessSeq = 0;
let devicesSeq = 0;
/** Bumped whenever the effective session is dropped or changes identity. */
let sessionEpoch = 0;
let retryAccessTimer: ReturnType<typeof setTimeout> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let backgroundTimer: ReturnType<typeof setInterval> | undefined;
let lastBackgroundCheckAt = 0;
let lastExpiryRefreshAt = 0;
let redirectedToDisplay = false;

const devices = ref<AccessDeviceEntry[] | null>(null);
const renameDrafts = ref<Record<string, string>>({});
const previousServerNames = new Map<string, string>();

const pin = ref("");
const deviceNameInput = ref("");
const redeeming = ref(false);
const redeemError = ref<string | null>(null);
const lockoutUntil = ref<string | null>(null);
const inviteClosedNotice = ref<string | null>(null);

const busyAction = ref<string | null>(null);
const actionError = ref<string | null>(null);
const pendingRevokeId = ref<string | null>(null);
const showRevokeOthersConfirm = ref(false);
const confirmLogout = ref(false);
const confirmProtectionOff = ref(false);
const confirmTransfer = ref(false);

const inviteRole = ref<"panel" | "display">("panel");
const inviteNotice = ref<string | null>(null);
let inviteBaselineCount: number | null = null;

const transferTargetId = ref("");
const nowTick = ref(Date.now());

function cancelAccessRetry(): void {
  if (retryAccessTimer !== undefined) clearTimeout(retryAccessTimer);
  retryAccessTimer = undefined;
}

function clearPrivateData(): void {
  sessionEpoch += 1;
  devicesSeq += 1;
  devices.value = null;
  renameDrafts.value = {};
  previousServerNames.clear();
  pendingRevokeId.value = null;
  showRevokeOthersConfirm.value = false;
  confirmLogout.value = false;
  confirmProtectionOff.value = false;
  confirmTransfer.value = false;
  transferTargetId.value = "";
  inviteNotice.value = null;
  actionError.value = null;
  inviteBaselineCount = null;
}

function focusTestId(testId: string): void {
  void nextTick(() => {
    document
      .querySelector<HTMLElement>(`[data-testid="${testId}"]`)
      ?.focus({ preventScroll: true });
  });
}

async function loadHealth(): Promise<void> {
  const epoch = sessionEpoch;
  healthError.value = null;
  try {
    const response = await panelFetch("/api/v1/health");
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as HealthResponse;
    if (epoch === sessionEpoch) health.value = data;
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    health.value = null;
    healthError.value = error instanceof Error ? error.message : "Неизвестная ошибка";
  }
}

async function loadConfigStatus(): Promise<void> {
  const token = ++configSeq;
  try {
    const response = await panelFetch("/api/v1/configuration/status", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as ConfigurationStatusResponse;
    if (token !== configSeq) return;
    configStatus.value = data;
    configError.value = null;
    retryNotice.value = null;
  } catch {
    if (token !== configSeq) return;
    configError.value = "Не удалось получить состояние конфигурации.";
  }
}

async function refreshAll(): Promise<void> {
  if (retrying.value) {
    refreshAfterRetry = true;
    await loadHealth();
    return;
  }
  await Promise.all([loadHealth(), loadConfigStatus()]);
}

async function retryConfig(): Promise<void> {
  if (retrying.value || !commandsEnabled.value) return;
  const token = ++configSeq;
  const epoch = sessionEpoch;
  retrying.value = true;
  retryNotice.value = null;
  configError.value = null;
  try {
    const response = await panelFetch("/api/v1/configuration/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Miroli-Action": "retry" },
      body: "{}",
      cache: "no-store",
    });
    if (response.status === 409) {
      const body = (await response
        .json()
        .catch(() => null)) as ConfigurationActionErrorResponse | null;
      if (token !== configSeq || epoch !== sessionEpoch || !authorized.value) return;
      const inProgress = body?.code === "retry-in-progress";
      await loadConfigStatus();
      if (epoch !== sessionEpoch || !authorized.value) return;
      retryNotice.value = inProgress
        ? "Загрузка уже выполняется. Обновите состояние после её завершения."
        : "Повторная загрузка сейчас недоступна.";
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as ConfigurationStatusResponse;
    if (token !== configSeq || epoch !== sessionEpoch) return;
    configStatus.value = data;
    configError.value = null;
  } catch {
    if (token !== configSeq || epoch !== sessionEpoch) return;
    retryNotice.value =
      "Не удалось выполнить повторную загрузку. Обновите состояние, чтобы проверить результат.";
  } finally {
    retrying.value = false;
    if (refreshAfterRetry && authorized.value && !lifetime.signal.aborted) {
      refreshAfterRetry = false;
      void loadConfigStatus();
    }
  }
}

function sendTest(): void {
  if (!commandsEnabled.value) return;
  lastSentAt.value = Date.now();
  socket?.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: lastSentAt.value });
}

function sameDeviceIdentity(
  a: AccessSessionResponse["device"],
  b: AccessSessionResponse["device"],
): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.role === b.role;
}

/**
 * Loads the session. Returns the authorized verdict, `false` when the
 * backend answered but this browser may not manage, and `undefined`
 * when the check could not be completed (no stale UI change then).
 * The token is re-checked after the body is parsed, so a slow earlier
 * response can never resurrect a stale role.
 */
async function loadAccess(): Promise<boolean | undefined> {
  cancelAccessRetry();
  const token = ++accessSeq;
  accessCheckPending.value = true;
  try {
    const session = await api.getSession();
    if (token !== accessSeq) return undefined;
    const previous = access.value;
    if (previous !== null && !sameDeviceIdentity(previous.device, session.device)) {
      clearPrivateData();
      // A role change on the same device keeps its transport. A different
      // browser session (including a guest) needs a fresh handshake.
      if (previous.device?.id !== session.device?.id) {
        dropSocket();
        connectionState.value = "connecting";
      }
    }
    access.value = session;
    accessLoadState.value = "ready";
    return authorized.value;
  } catch (error) {
    if (token !== accessSeq) return undefined;
    const status = error instanceof AccessApiError ? error.status : 0;
    if (status === 401 || status === 403) {
      access.value = null;
      accessLoadState.value = "unavailable";
      return false;
    }
    accessLoadState.value = "unavailable";
    return undefined;
  } finally {
    if (token === accessSeq) accessCheckPending.value = false;
  }
}

async function loadDevices(): Promise<void> {
  if (!canManageDevices.value) return;
  const token = ++devicesSeq;
  const epoch = sessionEpoch;
  try {
    const data = await api.listDevices();
    if (token !== devicesSeq || epoch !== sessionEpoch || !canManageDevices.value) return;
    const drafts = { ...renameDrafts.value };
    const present = new Set<string>();
    for (const device of data.devices) {
      present.add(device.id);
      const previousName = previousServerNames.get(device.id);
      if (!(device.id in drafts) || drafts[device.id] === previousName) {
        drafts[device.id] = device.name;
      }
      previousServerNames.set(device.id, device.name);
    }
    for (const id of Object.keys(drafts)) {
      if (!present.has(id)) delete drafts[id];
    }
    renameDrafts.value = drafts;
    devices.value = data.devices;
    if (inviteBaselineCount !== null && data.devices.length > inviteBaselineCount) {
      inviteBaselineCount = null;
      inviteNotice.value = "Новое устройство подключено.";
    }
    const selected = devices.value.find((d) => d.role === "panel");
    if (transferTargetId.value === "" && selected) transferTargetId.value = selected.id;
  } catch {
    if (token !== devicesSeq || epoch !== sessionEpoch) return;
    // A failed list refresh keeps the last known list; the next
    // access:changed event or explicit refresh read repairs it.
  }
}

function dropSocket(): void {
  socket?.removeAllListeners();
  socket?.disconnect();
  socket = undefined;
}

function ensureSocket(): void {
  if (socket !== undefined) return;
  connectSocket();
}

function sessionIsDisplay(): boolean {
  return access.value?.device?.role === "display";
}

function redirectToDisplay(): void {
  if (redirectedToDisplay) return;
  redirectedToDisplay = true;
  try {
    window.location.replace("/display/");
  } catch {
    // Navigation is best-effort in embedded test environments.
  }
}

async function enterAuthorized(): Promise<void> {
  if (sessionIsDisplay()) {
    redirectToDisplay();
    return;
  }
  ensureSocket();
  if (socket?.connected) connectionState.value = "connected";
  const epoch = sessionEpoch;
  await loadDevices();
  if (epoch === sessionEpoch && authorized.value) await refreshAll();
}

/** Re-read access; when it is gone, drop stale UI data and stop the socket. */
async function refreshAccessAndData(): Promise<void> {
  const pending = loadAccess();
  const token = accessSeq;
  const allowed = await pending;
  if (token !== accessSeq) return;
  if (sessionIsDisplay()) {
    await enterAuthorized();
    return;
  }
  if (allowed === undefined) {
    if (socket?.connected) {
      connectionState.value = "connecting";
      retryAccessTimer = setTimeout(() => {
        retryAccessTimer = undefined;
        if (token === accessSeq && socket?.connected) void refreshAccessAndData();
      }, 2000);
    }
    return;
  }
  if (!allowed) {
    clearPrivateData();
    configSeq += 1;
    configStatus.value = null;
    configError.value = null;
    retryNotice.value = null;
    health.value = null;
    lastSentAt.value = null;
    dropSocket();
    connectionState.value = "disconnected";
    return;
  }
  await enterAuthorized();
}

async function retryAccessNow(): Promise<void> {
  lastBackgroundCheckAt = Date.now();
  await refreshAccessAndData();
}

function connectSocket(): void {
  socket = io({
    query: { kind: "control-panel" },
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });
  socket.on("connect", () => {
    connectionState.value = "connecting";
    void refreshAccessAndData();
  });
  socket.on(SOCKET_EVENTS.accessChanged, () => {
    void refreshAccessAndData();
  });
  function invalidatePanel(): void {
    cancelAccessRetry();
    accessSeq += 1;
    access.value = null;
    accessLoadState.value = "loading";
    configSeq += 1;
    configStatus.value = null;
    retryNotice.value = null;
    refreshAfterRetry = false;
    lastSentAt.value = null;
    health.value = null;
    clearPrivateData();
  }
  socket.on(SOCKET_EVENTS.accessRevoked, invalidatePanel);
  socket.on("connect_error", (error) => {
    const status = (error as { context?: { status?: number } }).context?.status;
    if (status === 400 || status === 401 || status === 403) void refreshAccessAndData();
  });
  socket.on("disconnect", (reason) => {
    connectionState.value = "disconnected";
    cancelAccessRetry();
    accessSeq += 1;
    if (reason === "io server disconnect") {
      invalidatePanel();
      dropSocket();
      void refreshAccessAndData();
    }
  });
  socket.io.on("reconnect_attempt", () => {
    connectionState.value = "connecting";
  });
}

// --- Limited background discovery for unknown clients ---
async function backgroundRefresh(force = false): Promise<void> {
  if (access.value?.device !== null && access.value !== null) return;
  if (redeeming.value) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const now = Date.now();
  if (!force && now - lastBackgroundCheckAt < 4_000) return;
  lastBackgroundCheckAt = now;
  const wasInviteAvailable = access.value?.inviteAvailable ?? false;
  const allowed = await loadAccess();
  if (allowed === undefined) return;
  if (sessionIsDisplay()) {
    redirectToDisplay();
    return;
  }
  if (!access.value?.device) {
    if (wasInviteAvailable && access.value && !access.value.inviteAvailable) {
      pin.value = "";
      redeemError.value = null;
      inviteClosedNotice.value =
        "Приглашение больше не активно. Если вы не подключались, попросите владельца открыть новое.";
    }
    if (allowed) await enterAuthorized();
    return;
  }
  if (allowed) await enterAuthorized();
}

function onVisibilityOrFocus(): void {
  void backgroundRefresh();
}

// --- Redeem ---
function onPinInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  pin.value = sanitizePinInput(input.value);
  input.value = pin.value;
}

function redeemErrorFor(error: unknown): string {
  if (!(error instanceof AccessApiError)) return "Не удалось выполнить подключение.";
  let message = accessErrorMessage(error.code);
  if (error.code === "invalid-pin" && error.attemptsRemaining !== undefined) {
    message += ` Осталось попыток: ${error.attemptsRemaining}.`;
  }
  if (error.lockoutUntil !== undefined) {
    lockoutUntil.value = error.lockoutUntil;
    message += ` Повторите после паузы: ${formatDateTimeRu(error.lockoutUntil)}.`;
  }
  return message;
}

async function submitRedeem(): Promise<void> {
  if (redeeming.value) return;
  if (pin.value.length !== 6) {
    redeemError.value = "Введите шесть цифр кода с экрана зеркала.";
    return;
  }
  const name = validateDeviceName(deviceNameInput.value);
  if (!name.ok) {
    redeemError.value = accessErrorMessage("invalid-name");
    return;
  }
  redeeming.value = true;
  redeemError.value = null;
  const epoch = sessionEpoch;
  try {
    let uncertain = false;
    try {
      await api.redeem(pin.value, name.value);
    } catch (error) {
      if (!(error instanceof AccessApiError && error.uncertain)) throw error;
      uncertain = true;
    }
    if (epoch !== sessionEpoch) return;
    // A lost response may have installed the cookie. Verify once, without
    // repeating the mutation or relying on a second read to start the socket.
    const pending = loadAccess();
    const token = accessSeq;
    const allowed = await pending;
    if (token !== accessSeq) return;
    if (sessionIsDisplay() || allowed) await enterAuthorized();
    if (token !== accessSeq || access.value?.device) return;
    redeemError.value =
      uncertain || allowed === undefined
        ? "Не удалось подтвердить результат подключения. Проверьте связь с зеркалом и обновите страницу."
        : "Подключение не подтверждено. Обновите страницу и повторите.";
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    redeemError.value = redeemErrorFor(error);
    if (
      error instanceof AccessApiError &&
      (error.code === "invite-unavailable" || error.code === "invite-expired")
    ) {
      void loadAccess();
    }
  } finally {
    pin.value = "";
    redeeming.value = false;
  }
}

// --- Mutations ---
type MutationOutcome = "ok" | "uncertain" | "failed";

async function runMutation(action: string, fn: () => Promise<unknown>): Promise<MutationOutcome> {
  if (busyAction.value !== null) return "failed";
  busyAction.value = action;
  actionError.value = null;
  const epoch = sessionEpoch;
  try {
    await fn();
    if (epoch !== sessionEpoch) return "failed";
    await refreshAccessAndData();
    return epoch === sessionEpoch ? "ok" : "failed";
  } catch (error) {
    if (epoch !== sessionEpoch) return "failed";
    if (error instanceof AccessApiError && error.uncertain) {
      await refreshAccessAndData();
      if (epoch !== sessionEpoch) return "failed";
      actionError.value = "Не удалось подтвердить результат действия. Проверьте состояние зеркала.";
      return "uncertain";
    }
    const code = error instanceof AccessApiError ? error.code : "network";
    actionError.value = accessErrorMessage(code);
    if (code === "forbidden" || code === "not-found" || code === "sole-owner") {
      await refreshAccessAndData();
    }
    return "failed";
  } finally {
    if (busyAction.value === action) busyAction.value = null;
  }
}

async function submitRename(device: AccessDeviceEntry): Promise<void> {
  const name = validateDeviceName(renameDrafts.value[device.id] ?? "");
  if (!name.ok) {
    actionError.value = accessErrorMessage("invalid-name");
    return;
  }
  await runMutation(`rename:${device.id}`, () => api.renameDevice(device.id, name.value));
}

async function confirmRevoke(device: AccessDeviceEntry): Promise<void> {
  pendingRevokeId.value = null;
  await runMutation(`revoke:${device.id}`, () => api.revokeDevice(device.id));
}

async function confirmRevokeOthers(): Promise<void> {
  showRevokeOthersConfirm.value = false;
  await runMutation("revoke-others", () => api.revokeOthers());
}

async function submitLogout(): Promise<void> {
  confirmLogout.value = false;
  // runMutation reconciles both success and lost responses with the server.
  // Never tear down a session the server just confirmed is still active.
  await runMutation("logout", () => api.logout());
}

async function submitInvite(): Promise<void> {
  inviteBaselineCount = devices.value?.length ?? null;
  inviteNotice.value = null;
  const outcome = await runMutation("invite", () => api.createInvite(inviteRole.value));
  if (outcome !== "ok") inviteBaselineCount = null;
}

async function submitCancelInvite(): Promise<void> {
  inviteBaselineCount = null;
  const outcome = await runMutation("invite-cancel", () => api.cancelInvite());
  if (outcome === "ok") inviteNotice.value = "Приглашение отменено.";
}

async function submitProtection(enabled: boolean): Promise<void> {
  confirmProtectionOff.value = false;
  await runMutation("protection", () => api.setProtection(enabled));
}

async function submitProposeTransfer(): Promise<void> {
  confirmTransfer.value = false;
  const target = transferTargetId.value;
  if (target === "") return;
  await runMutation("transfer-propose", () => api.proposeTransfer(target));
}

async function submitAcceptTransfer(proposalId: string): Promise<void> {
  await runMutation("transfer-accept", () => api.acceptTransfer(proposalId));
}

async function submitCancelTransfer(proposalId: string): Promise<void> {
  await runMutation("transfer-cancel", () => api.cancelTransfer(proposalId));
}

const showLoginForm = computed(
  () =>
    access.value !== null &&
    access.value.device === null &&
    access.value.inviteAvailable &&
    (access.value.state === "ready" || access.value.state === "setup-pending"),
);
const storageClosed = computed(
  () =>
    access.value !== null &&
    (access.value.state === "closed" ||
      access.value.state === "blocked" ||
      access.value.state === "destroyed" ||
      access.value.state === "not-opened"),
);
const invite = computed(() => access.value?.invite ?? null);
const transfer = computed(() => access.value?.ownershipTransfer ?? null);
const inviteRemaining = computed(() =>
  invite.value ? remainingMs(invite.value.expiresAt, nowTick.value) : 0,
);
const transferRemaining = computed(() =>
  transfer.value ? remainingMs(transfer.value.expiresAt, nowTick.value) : 0,
);
const lockoutRemaining = computed(() =>
  lockoutUntil.value ? remainingMs(lockoutUntil.value, nowTick.value) : 0,
);
const panelDevices = computed(() => (devices.value ?? []).filter((d) => d.role === "panel"));
const transferFromName = computed(() => {
  const current = transfer.value;
  if (!current) return "";
  return devices.value?.find((d) => d.id === current.fromDeviceId)?.name ?? "текущий владелец";
});
const transferToName = computed(() => {
  const current = transfer.value;
  if (!current) return "";
  return devices.value?.find((d) => d.id === current.toDeviceId)?.name ?? "выбранная панель";
});

function draftFor(device: AccessDeviceEntry): string {
  return renameDrafts.value[device.id] ?? device.name;
}

function renameChanged(device: AccessDeviceEntry): boolean {
  return validateDeviceName(draftFor(device)).ok && draftFor(device).trim() !== device.name;
}

function onRenameInput(deviceId: string, event: Event): void {
  renameDrafts.value = {
    ...renameDrafts.value,
    [deviceId]: (event.target as HTMLInputElement).value,
  };
}

onMounted(() => {
  deviceNameInput.value = browserSuggestedName();
  nowTick.value = Date.now();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
    if (lockoutUntil.value && remainingMs(lockoutUntil.value, nowTick.value) === 0) {
      lockoutUntil.value = null;
      if (redeemError.value?.startsWith("Слишком много")) redeemError.value = null;
    }
    const expiryDue =
      (invite.value !== null && inviteRemaining.value === 0) ||
      (transfer.value !== null && transferRemaining.value === 0);
    if (expiryDue && Date.now() - lastExpiryRefreshAt > 3_000) {
      lastExpiryRefreshAt = Date.now();
      if (invite.value !== null && inviteRemaining.value === 0 && isOwner.value) {
        inviteNotice.value = "Приглашение истекло и больше не действует.";
        inviteBaselineCount = null;
      }
      void refreshAccessAndData();
    }
  }, 1000);
  backgroundTimer = setInterval(() => void backgroundRefresh(), 15_000);
  document.addEventListener("visibilitychange", onVisibilityOrFocus);
  window.addEventListener("focus", onVisibilityOrFocus);
  void (async () => {
    const allowed = await loadAccess();
    if (allowed || sessionIsDisplay()) await enterAuthorized();
  })();
});

onBeforeUnmount(() => {
  lifetime.abort();
  cancelAccessRetry();
  if (tickTimer !== undefined) clearInterval(tickTimer);
  if (backgroundTimer !== undefined) clearInterval(backgroundTimer);
  document.removeEventListener("visibilitychange", onVisibilityOrFocus);
  window.removeEventListener("focus", onVisibilityOrFocus);
  accessSeq += 1;
  devicesSeq += 1;
  configSeq += 1;
  sessionEpoch += 1;
  dropSocket();
});

function statusText(): string {
  switch (connectionState.value) {
    case "connected":
      return accessCheckPending.value ? "Проверка доступа…" : "Подключено";
    case "disconnected":
      return "Соединение потеряно, переподключение…";
    default:
      return "Подключение…";
  }
}

function recoveryMessage(code: string): string {
  if (code === "initialization-not-allowed") {
    return "Конфигурация не найдена. Проверьте наличие данных на устройстве.";
  }
  if (code.includes("unsupported-version")) {
    return "Конфигурация сохранена в более новой версии. Проверьте версию Miroli.";
  }
  if (code === "write-commit-uncertain" || code === "commit-uncertain") {
    return "Результат записи неопределён. Проверьте состояние данных и повторите загрузку.";
  }
  if (code.includes("damaged") || code.includes("damaged-no-usable-backup")) {
    return "Настройки повреждены, восстановить из резервной копии не удалось. Проверьте файлы конфигурации и копии.";
  }
  if (
    code.includes("unavailable") ||
    code.includes("symlink") ||
    code.includes("not-regular-file") ||
    code.includes("validation-unverifiable")
  ) {
    return "Не удалось прочитать конфигурацию. Проверьте доступ к данным и наличие файлов, затем повторите загрузку.";
  }
  if (code.startsWith("initialization-")) {
    return "Не удалось подтвердить первоначальную настройку. Проверьте каталог данных и повторите загрузку.";
  }
  if (code === "load-failed") {
    return "Не удалось загрузить конфигурацию. Повторите загрузку после проверки данных.";
  }
  if (
    code === "write-busy" ||
    code === "write-not-committed" ||
    code === "configuration-changed-during-load" ||
    code === "migration-failed"
  ) {
    return "Загрузка не завершена. Устраните причину и повторите загрузку.";
  }
  return "Конфигурация недоступна. Проверьте данные и повторите загрузку.";
}

function warningMessage(code: string): string {
  switch (code) {
    case "backup-damaged":
      return "Резервная копия повреждена. Основные настройки доступны.";
    case "backup-unverifiable":
      return "Резервную копию не удалось проверить. Основные настройки доступны.";
    case "backup-unsupported-version":
      return "Резервная копия сохранена в более новой версии. Проверьте версию Miroli.";
    case "backup-symlink":
      return "Резервная копия недоступна по ссылке. Основные настройки доступны.";
    case "backup-not-regular-file":
      return "Резервная копия не является обычным файлом. Основные настройки доступны.";
    case "backup-unavailable":
      return "Резервная копия недоступна. Основные настройки доступны.";
    case "interrupted-write-remnants":
      return "Обнаружены остатки прерванной записи. Основные настройки доступны.";
    default:
      return "Есть предупреждение о конфигурации. Основные настройки доступны.";
  }
}

const readyStatus = computed(() =>
  configStatus.value?.status === "ready" ? configStatus.value : null,
);
const notices = computed(() => {
  const ready = readyStatus.value;
  return ready ? [...new Set([...ready.warnings, ...ready.writeObstacles])] : [];
});
const recoveryStatus = computed(() =>
  configStatus.value?.status === "recovery" ? configStatus.value : null,
);
</script>

<template>
  <main class="panel">
    <h1>Miroli</h1>

    <section v-if="accessLoadState === 'loading'" class="card" aria-live="polite">
      <p class="message">Проверяем доступ…</p>
    </section>

    <section v-else-if="accessLoadState === 'unavailable'" class="card">
      <h2>Нет связи с зеркалом</h2>
      <p class="message">
        Не удалось проверить доступ. Проверьте, что зеркало включено и вы в той же локальной сети,
        затем повторите попытку.
      </p>
      <button
        type="button"
        class="primary"
        data-testid="retry-access"
        :disabled="accessCheckPending"
        @click="retryAccessNow"
      >
        Повторить проверку
      </button>
    </section>

    <section v-if="storageClosed" class="card">
      <h2>Доступ закрыт</h2>
      <p class="message">
        Хранилище доступа зеркала недоступно. Управление закрыто до восстановления на самом
        устройстве.
      </p>
    </section>

    <section v-else-if="showLoginForm" class="card">
      <h2>Подключение устройства</h2>
      <p class="message hint">
        Код показан на экране зеркала. Введите шесть цифр и название этого устройства.
      </p>
      <form class="form" @submit.prevent="submitRedeem">
        <label for="access-pin">Код с экрана зеркала</label>
        <input
          id="access-pin"
          v-model="pin"
          data-testid="access-pin"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          pattern="[0-9]*"
          maxlength="6"
          placeholder="Например, 012345"
          :disabled="redeeming || lockoutRemaining > 0"
          @input="onPinInput"
        />
        <label for="device-name">Название устройства</label>
        <input
          id="device-name"
          v-model="deviceNameInput"
          data-testid="device-name"
          type="text"
          maxlength="64"
          autocomplete="off"
          :disabled="redeeming"
        />
        <button
          type="submit"
          class="primary"
          data-testid="redeem-submit"
          :disabled="redeeming || pin.length !== 6 || lockoutRemaining > 0"
        >
          {{ redeeming ? "Подключаем…" : "Подключиться" }}
        </button>
      </form>
      <p v-if="lockoutRemaining > 0" class="error" role="alert">
        Пауза после неверных попыток: ещё {{ formatCountdown(lockoutRemaining) }}.
      </p>
      <p v-if="redeemError" class="error" role="alert">{{ redeemError }}</p>
      <p v-if="inviteClosedNotice" class="hint">{{ inviteClosedNotice }}</p>
      <p class="hint">
        После подключения доступ хранится в этом браузере на этом адресе зеркала. Очистка данных
        браузера или смена адреса может потребовать нового подключения; физического восстановления в
        этой версии нет.
      </p>
    </section>

    <section
      v-else-if="
        access !== null &&
        access.device === null &&
        access.protectionEnabled &&
        access.state === 'ready'
      "
      class="card"
    >
      <h2>Защита включена</h2>
      <p class="message">
        Попросите владельца открыть на своём устройстве «Устройства» → «Добавить устройство», затем
        откройте эту страницу снова или нажмите проверку.
      </p>
      <button
        type="button"
        class="secondary"
        data-testid="check-invite"
        :disabled="accessCheckPending"
        @click="backgroundRefresh(true)"
      >
        Проверить доступность
      </button>
    </section>

    <template v-if="authorized">
      <section v-if="isGuest" class="card" data-testid="guest-banner">
        <h2>Гостевой режим</h2>
        <p class="message">
          Защита выключена: вам доступно обычное управление. Список устройств и административные
          действия недоступны.
        </p>
      </section>

      <p v-if="actionError" class="error card-message" role="alert">{{ actionError }}</p>

      <section class="card">
        <p class="row">
          <span>Соединение с backend:</span>
          <span class="status" :data-state="connectionState">{{ statusText() }}</span>
        </p>
        <p class="row">
          <span>Backend:</span>
          <span v-if="health">ok · v{{ health.version }}</span>
          <span v-else-if="healthError" class="error">недоступен ({{ healthError }})</span>
          <span v-else>…</span>
        </p>
        <button
          type="button"
          class="secondary"
          :disabled="retrying || accessCheckPending"
          @click="refreshAll"
        >
          Обновить состояние
        </button>
      </section>

      <section class="card">
        <h2>Конфигурация зеркала</h2>
        <template v-if="readyStatus">
          <p v-if="readyStatus.source === 'recovery'" class="message">
            Настройки восстановлены из резервной копии.
          </p>
          <p v-else class="message">Настройки загружены.</p>
          <p class="row">
            <span>Ревизия:</span>
            <span>{{ readyStatus.revision }}</span>
          </p>
          <p v-for="code in notices" :key="`w-${code}`" class="hint">
            {{ warningMessage(code) }}
          </p>
          <p v-if="readyStatus.writeObstacles.length > 0" class="error">
            Настройки загружены, сохранение заблокировано.
          </p>
        </template>
        <p v-else-if="recoveryStatus" class="error">
          {{ recoveryMessage(recoveryStatus.code) }}
        </p>
        <p v-else-if="!configError" class="hint">Получаем состояние конфигурации…</p>
        <p v-if="configError" class="error">{{ configError }}</p>
        <p v-if="retryNotice" class="hint">{{ retryNotice }}</p>
        <button
          v-if="configStatus?.canRetry"
          type="button"
          class="primary"
          :disabled="retrying || !commandsEnabled"
          @click="retryConfig"
        >
          {{ retrying ? "Загружаем настройки…" : "Повторить загрузку" }}
        </button>
      </section>

      <section class="card">
        <button
          type="button"
          class="primary"
          data-testid="screen-test"
          :disabled="!commandsEnabled"
          @click="sendTest"
        >
          Проверить экран
        </button>
        <p v-if="lastSentAt" class="hint">Запрос отправлен, проверьте Display.</p>
      </section>

      <template v-if="canManageDevices">
        <section class="card" data-testid="devices-section">
          <h2>Устройства</h2>
          <p v-if="devices === null" class="hint">Загружаем список устройств…</p>
          <article v-for="device in devices ?? []" :key="device.id" class="device-card">
            <p class="device-title">
              <strong>{{ device.name }}</strong>
              <span v-if="device.isCurrent" class="badge">Это устройство</span>
            </p>
            <p class="row">
              <span>Роль:</span>
              <span>{{ roleLabel(device.role) }}</span>
            </p>
            <p class="row">
              <span>Подключено:</span>
              <span>{{ formatDateTimeRu(device.createdAt) }}</span>
            </p>
            <p class="row">
              <span>Последняя активность:</span>
              <span>{{ formatDateTimeRu(device.lastActivityAt) }}</span>
            </p>
            <p class="row">
              <span>Связь:</span>
              <span>{{ device.connected ? "Сейчас подключено" : "Не подключено" }}</span>
            </p>
            <template v-if="canRenameDevice(currentRole!, device.isCurrent)">
              <label :for="`rename-${device.id}`">Название устройства</label>
              <input
                :id="`rename-${device.id}`"
                :data-testid="`rename-input-${device.id}`"
                type="text"
                maxlength="64"
                autocomplete="off"
                :value="draftFor(device)"
                :disabled="busyAction !== null"
                @input="onRenameInput(device.id, $event)"
              />
              <button
                type="button"
                class="secondary"
                :data-testid="`rename-save-${device.id}`"
                :disabled="!renameChanged(device) || busyAction !== null"
                @click="submitRename(device)"
              >
                Сохранить название
              </button>
            </template>
            <template v-if="canRevokeDevice(currentRole!, device.role, device.isCurrent)">
              <button
                type="button"
                class="secondary danger"
                :data-testid="`revoke-${device.id}`"
                :disabled="busyAction !== null"
                @click="pendingRevokeId = device.id"
              >
                Отозвать устройство
              </button>
              <div v-if="pendingRevokeId === device.id" class="confirm-block" role="alertdialog">
                <p>
                  Отозвать устройство «{{ device.name }}»? Оно потеряет доступ и для подключения
                  потребуется новое приглашение.
                </p>
                <div class="button-row">
                  <button
                    type="button"
                    class="danger"
                    :data-testid="`revoke-confirm-${device.id}`"
                    :disabled="busyAction !== null"
                    @click="confirmRevoke(device)"
                  >
                    Да, отозвать
                  </button>
                  <button
                    type="button"
                    class="secondary"
                    @click="
                      pendingRevokeId = null;
                      focusTestId(`revoke-${device.id}`);
                    "
                  >
                    Отмена
                  </button>
                </div>
              </div>
            </template>
          </article>

          <template v-if="isOwner">
            <h3>Добавить устройство</h3>
            <div v-if="invite" class="confirm-block" data-testid="invite-waiting">
              <p>
                Ожидаем подключение: {{ roleLabel(invite.role) }}. Код и адрес показаны на экране
                зеркала.
              </p>
              <p class="row">
                <span>Осталось времени:</span>
                <span>{{ formatCountdown(inviteRemaining) }}</span>
              </p>
              <p class="row">
                <span>Осталось попыток ввода:</span>
                <span>{{ invite.attemptsRemaining }}</span>
              </p>
              <button
                type="button"
                class="secondary"
                data-testid="invite-cancel"
                :disabled="busyAction !== null"
                @click="submitCancelInvite"
              >
                Отменить приглашение
              </button>
            </div>
            <form v-else class="form" @submit.prevent="submitInvite">
              <label>
                <input v-model="inviteRole" type="radio" value="panel" />
                Панель управления — обычное управление, список устройств и переименование себя
              </label>
              <label>
                <input v-model="inviteRole" type="radio" value="display" />
                Дополнительный экран — только просмотр экрана зеркала
              </label>
              <button
                type="submit"
                class="primary"
                data-testid="invite-create"
                :disabled="busyAction !== null"
              >
                Открыть приглашение
              </button>
            </form>
            <p v-if="inviteNotice" class="hint" role="status">{{ inviteNotice }}</p>

            <h3>Завершить доступ остальных</h3>
            <p class="hint">
              Все устройства, кроме этого, потеряют доступ; для подключения потребуется новое
              приглашение.
            </p>
            <button
              v-if="!showRevokeOthersConfirm"
              type="button"
              class="secondary danger"
              data-testid="revoke-others"
              :disabled="busyAction !== null"
              @click="showRevokeOthersConfirm = true"
            >
              Завершить все остальные сессии
            </button>
            <div v-else class="confirm-block" role="alertdialog">
              <p>Завершить доступ всех остальных устройств?</p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  data-testid="revoke-others-confirm"
                  :disabled="busyAction !== null"
                  @click="confirmRevokeOthers"
                >
                  Да, завершить остальные
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    showRevokeOthersConfirm = false;
                    focusTestId('revoke-others');
                  "
                >
                  Отмена
                </button>
              </div>
            </div>
          </template>

          <template v-if="isPanel">
            <button
              v-if="!confirmLogout"
              type="button"
              class="secondary danger"
              data-testid="logout"
              :disabled="busyAction !== null"
              @click="confirmLogout = true"
            >
              Выйти с этого устройства
            </button>
            <div v-else class="confirm-block" role="alertdialog">
              <p>
                Выйти и удалить доступ этого устройства? Для повторного входа понадобится новое
                приглашение владельца.
              </p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  data-testid="logout-confirm"
                  :disabled="busyAction !== null"
                  @click="submitLogout"
                >
                  Да, выйти
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    confirmLogout = false;
                    focusTestId('logout');
                  "
                >
                  Отмена
                </button>
              </div>
            </div>
          </template>
        </section>

        <section v-if="isOwner" class="card" data-testid="security-section">
          <h2>Безопасность</h2>
          <p class="row">
            <span>Защита доверенными устройствами:</span>
            <span>{{ access?.protectionEnabled ? "Включена" : "Выключена" }}</span>
          </p>
          <template v-if="access?.protectionEnabled">
            <p class="hint">
              Если выключить защиту, любое устройство в локальной сети получит обычное управление
              зеркалом без доверенного входа. Список устройств и административные действия останутся
              только у доверенных устройств.
            </p>
            <button
              v-if="!confirmProtectionOff"
              type="button"
              class="secondary danger"
              data-testid="protection-off"
              :disabled="busyAction !== null"
              @click="confirmProtectionOff = true"
            >
              Выключить защиту
            </button>
            <div v-else class="confirm-block" role="alertdialog">
              <p>
                Выключить защиту для всех клиентов локальной сети? Гости сразу получат обычное
                управление.
              </p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  data-testid="protection-off-confirm"
                  :disabled="busyAction !== null"
                  @click="submitProtection(false)"
                >
                  Да, выключить защиту
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    confirmProtectionOff = false;
                    focusTestId('protection-off');
                  "
                >
                  Отмена
                </button>
              </div>
            </div>
          </template>
          <button
            v-else
            type="button"
            class="primary"
            data-testid="protection-on"
            :disabled="busyAction !== null"
            @click="submitProtection(true)"
          >
            Включить защиту
          </button>
        </section>

        <section v-if="isOwner || isPanel" class="card" data-testid="transfer-section">
          <h2>Передача владения</h2>
          <template v-if="transfer && isOwner && transfer.fromDeviceId === access?.device?.id">
            <p>
              Предложение действует до {{ formatDateTimeRu(transfer.expiresAt) }} (осталось
              {{ formatCountdown(transferRemaining) }}). Адресат: {{ transferToName }}.
            </p>
            <button
              type="button"
              class="secondary"
              data-testid="transfer-cancel-owner"
              :disabled="busyAction !== null"
              @click="submitCancelTransfer(transfer.proposalId)"
            >
              Отменить предложение
            </button>
          </template>
          <template v-else-if="isOwner">
            <p class="hint">
              Выберите доверенную панель. После её принятия вы потеряете административные права и
              станете обычной панелью.
            </p>
            <label for="transfer-target">Панель для передачи владения</label>
            <select
              id="transfer-target"
              v-model="transferTargetId"
              data-testid="transfer-target"
              :disabled="busyAction !== null || panelDevices.length === 0"
            >
              <option v-for="device in panelDevices" :key="device.id" :value="device.id">
                {{ device.name }}
              </option>
            </select>
            <button
              v-if="!confirmTransfer"
              type="button"
              class="secondary"
              data-testid="transfer-propose"
              :disabled="busyAction !== null || transferTargetId === ''"
              @click="confirmTransfer = true"
            >
              Предложить передачу владения
            </button>
            <div v-else class="confirm-block" role="alertdialog">
              <p>
                Передать владение выбранной панели? Вы потеряете административные права после её
                принятия.
              </p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  data-testid="transfer-propose-confirm"
                  :disabled="busyAction !== null"
                  @click="submitProposeTransfer"
                >
                  Да, предложить передачу
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    confirmTransfer = false;
                    focusTestId('transfer-propose');
                  "
                >
                  Отмена
                </button>
              </div>
            </div>
          </template>
          <template v-if="transfer && isPanel && transfer.toDeviceId === access?.device?.id">
            <p role="alert">
              Владелец «{{ transferFromName }}» предлагает вам владение зеркалом. После принятия вы
              получите административное управление, а прежний владелец станет панелью. Осталось
              времени: {{ formatCountdown(transferRemaining) }}.
            </p>
            <div class="button-row">
              <button
                type="button"
                class="danger"
                data-testid="transfer-accept"
                :disabled="busyAction !== null"
                @click="submitAcceptTransfer(transfer.proposalId)"
              >
                Принять владение
              </button>
              <button
                type="button"
                class="secondary"
                data-testid="transfer-cancel-panel"
                :disabled="busyAction !== null"
                @click="submitCancelTransfer(transfer.proposalId)"
              >
                Отклонить предложение
              </button>
            </div>
          </template>
        </section>
      </template>
    </template>
  </main>
</template>
