<script setup lang="ts">
import {
  SOCKET_EVENTS,
  type AccessSessionResponse,
  type ClientToServerEvents,
  type ConfigurationActionErrorResponse,
  type ConfigurationStatusResponse,
  type HealthResponse,
  type ServerToClientEvents,
} from "@miroli/shared";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { io, type Socket } from "socket.io-client";

type ConnectionState = "connected" | "connecting" | "disconnected";

const connectionState = ref<ConnectionState>("connecting");
const health = ref<HealthResponse | null>(null);
const healthError = ref<string | null>(null);
const lastSentAt = ref<number | null>(null);

// MC-003I2 starter gate: the full PIN form/cards arrive in I3. Until the
// backend confirms this browser may manage (trusted owner/panel session,
// or guest access while protection is off) no config requests are made.
const access = ref<AccessSessionResponse | null>(null);
const authorized = computed(() => {
  const current = access.value;
  if (current === null) return false;
  if (current.device !== null) return current.device.role !== "display";
  return current.protectionEnabled === false && current.state === "ready";
});

const configStatus = ref<ConfigurationStatusResponse | null>(null);
const configError = ref<string | null>(null);
const retryNotice = ref<string | null>(null);
const retrying = ref(false);
// Sequence guard: only the newest status/retry request may update the block,
// so a slow earlier GET cannot overwrite a fresher POST result.
let configSeq = 0;
let refreshAfterRetry = false;

let socket: Socket<ServerToClientEvents, ClientToServerEvents> | undefined;

async function loadHealth(): Promise<void> {
  healthError.value = null;
  try {
    const response = await fetch("/api/v1/health");
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    health.value = (await response.json()) as HealthResponse;
  } catch (error) {
    health.value = null;
    healthError.value = error instanceof Error ? error.message : "Неизвестная ошибка";
  }
}

async function loadConfigStatus(): Promise<void> {
  const token = ++configSeq;
  try {
    const response = await fetch("/api/v1/configuration/status", {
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
  // A reconnect can happen before the POST has finished updating the server.
  // Wait for that POST before issuing another status GET.
  if (retrying.value) {
    refreshAfterRetry = true;
    await loadHealth();
    return;
  }
  await Promise.all([loadHealth(), loadConfigStatus()]);
}

async function retryConfig(): Promise<void> {
  if (retrying.value) return;
  const token = ++configSeq;
  retrying.value = true;
  retryNotice.value = null;
  configError.value = null;
  try {
    const response = await fetch("/api/v1/configuration/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Miroli-Action": "retry" },
      body: "{}",
      cache: "no-store",
    });
    if (response.status === 409) {
      const body = (await response
        .json()
        .catch(() => null)) as ConfigurationActionErrorResponse | null;
      if (token !== configSeq || !authorized.value) return;
      const inProgress = body?.code === "retry-in-progress";
      // Re-read the status; the other attempt (if any) owns the outcome.
      await loadConfigStatus();
      retryNotice.value = inProgress
        ? "Загрузка уже выполняется. Обновите состояние после её завершения."
        : "Повторная загрузка сейчас недоступна.";
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as ConfigurationStatusResponse;
    if (token !== configSeq) return;
    configStatus.value = data;
    configError.value = null;
  } catch {
    if (token !== configSeq) return;
    retryNotice.value =
      "Не удалось выполнить повторную загрузку. Обновите состояние, чтобы проверить результат.";
  } finally {
    retrying.value = false;
    if (refreshAfterRetry && authorized.value) {
      refreshAfterRetry = false;
      void loadConfigStatus();
    }
  }
}

function sendTest(): void {
  lastSentAt.value = Date.now();
  socket?.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: lastSentAt.value });
}

// Sequence guard for access loads: a slow earlier response must never
// resurrect a stale authorization after a newer one decided otherwise.
let accessSeq = 0;
let retryAccessTimer: ReturnType<typeof setTimeout> | undefined;

function cancelAccessRetry(): void {
  if (retryAccessTimer !== undefined) clearTimeout(retryAccessTimer);
  retryAccessTimer = undefined;
}

async function loadAccess(): Promise<boolean | undefined> {
  cancelAccessRetry();
  const token = ++accessSeq;
  try {
    const response = await fetch("/api/v1/access/session", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (token !== accessSeq) return undefined;
    if (!response.ok) {
      if (response.status !== 401 && response.status !== 403) return undefined;
      access.value = null;
      return false;
    }
    const session = (await response.json()) as AccessSessionResponse;
    if (token !== accessSeq) return undefined;
    access.value = session;
    return authorized.value;
  } catch {
    return undefined;
  }
}

/** Re-read access; when it is gone, drop stale UI data and stop the socket. */
async function refreshAccessAndData(): Promise<void> {
  const pending = loadAccess();
  const token = accessSeq;
  const allowed = await pending;
  if (token !== accessSeq) return;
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
    configSeq += 1;
    configStatus.value = null;
    configError.value = null;
    retryNotice.value = null;
    health.value = null;
    lastSentAt.value = null;
    socket?.disconnect();
    connectionState.value = "disconnected";
    return;
  }
  if (socket?.connected) connectionState.value = "connected";
  await refreshAll();
}

onMounted(() => {
  void (async () => {
    if (!(await loadAccess())) return;
    void loadConfigStatus();
    connectSocket();
  })();
});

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
    // Reconnect (initial or after a drop) re-verifies access first: a
    // revocation or protection change during the outage must not keep
    // showing the old management state.
    void refreshAccessAndData();
  });
  socket.on(SOCKET_EVENTS.accessChanged, () => {
    void refreshAccessAndData();
  });
  function invalidatePanel(): void {
    cancelAccessRetry();
    accessSeq += 1;
    access.value = null;
    configSeq += 1;
    configStatus.value = null;
    retryNotice.value = null;
    refreshAfterRetry = false;
    lastSentAt.value = null;
    health.value = null;
  }
  socket.on(SOCKET_EVENTS.accessRevoked, invalidatePanel);
  socket.on("connect_error", (error) => {
    // A failed transport is not an access decision. Probe only when
    // Engine.IO actually answered the polling handshake with a refusal.
    const status = (error as { context?: { status?: number } }).context?.status;
    if (status === 400 || status === 401 || status === 403) void refreshAccessAndData();
  });
  socket.on("disconnect", (reason) => {
    connectionState.value = "disconnected";
    cancelAccessRetry();
    accessSeq += 1;
    if (reason === "io server disconnect") {
      invalidatePanel();
      void loadAccess();
    }
  });
  socket.io.on("reconnect_attempt", () => {
    connectionState.value = "connecting";
  });
  // No "reconnect" handler: socket.io-client emits "connect" again after a
  // successful reconnection, which already refreshes the state above.
}

onBeforeUnmount(() => {
  cancelAccessRetry();
  accessSeq += 1;
  configSeq += 1;
  socket?.removeAllListeners();
  socket?.disconnect();
  socket = undefined;
});

function statusText(): string {
  switch (connectionState.value) {
    case "connected":
      return "Подключено";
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

    <section v-if="access !== null && !authorized" class="card">
      <h2>Доступ ограничен</h2>
      <p v-if="access.state === 'closed' || access.state === 'blocked'">
        Хранилище доступа зеркала недоступно. Управление закрыто до восстановления на самом
        устройстве.
      </p>
      <p v-else>
        Защита включена. Подключите это устройство кодом с экрана зеркала (полная форма входа — в
        следующем этапе).
      </p>
    </section>

    <template v-if="authorized">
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
        <button type="button" class="secondary" :disabled="retrying" @click="refreshAll">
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
          :disabled="retrying"
          @click="retryConfig"
        >
          {{ retrying ? "Загружаем настройки…" : "Повторить загрузку" }}
        </button>
      </section>

      <section class="card">
        <button
          type="button"
          class="primary"
          :disabled="connectionState !== 'connected'"
          @click="sendTest"
        >
          Проверить экран
        </button>
        <p v-if="lastSentAt" class="hint">Запрос отправлен, проверьте Display.</p>
      </section>
    </template>
  </main>
</template>
