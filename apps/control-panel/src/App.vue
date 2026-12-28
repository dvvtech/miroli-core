<script setup lang="ts">
import {
  SOCKET_EVENTS,
  type ClientToServerEvents,
  type HealthResponse,
  type ServerToClientEvents,
} from "@miroli/shared";
import { onBeforeUnmount, onMounted, ref } from "vue";
import { io, type Socket } from "socket.io-client";

type ConnectionState = "connected" | "connecting" | "disconnected";

const connectionState = ref<ConnectionState>("connecting");
const health = ref<HealthResponse | null>(null);
const healthError = ref<string | null>(null);
const lastSentAt = ref<number | null>(null);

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

function sendTest(): void {
  lastSentAt.value = Date.now();
  socket?.emit(SOCKET_EVENTS.screenTestRequest, { requestedAt: lastSentAt.value });
}

onMounted(() => {
  socket = io({
    query: { kind: "control-panel" },
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });
  socket.on("connect", () => {
    connectionState.value = "connected";
    void loadHealth();
  });
  socket.on("disconnect", () => {
    connectionState.value = "disconnected";
  });
  socket.io.on("reconnect_attempt", () => {
    connectionState.value = "connecting";
  });
  // No "reconnect" handler: socket.io-client emits "connect" again after a
  // successful reconnection, which already refreshes health above.
});

onBeforeUnmount(() => {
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
</script>

<template>
  <main class="panel">
    <h1>Miroli</h1>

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
      <button type="button" class="secondary" @click="loadHealth">Обновить состояние</button>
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
  </main>
</template>
