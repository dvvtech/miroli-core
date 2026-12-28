import { SOCKET_EVENTS, type ServerToClientEvents } from "@miroli/shared";
import { io, type Socket } from "socket.io-client";
import "./style.css";

const statusEl = document.querySelector<HTMLParagraphElement>("#connection-status");
const testMessageEl = document.querySelector<HTMLParagraphElement>("#test-message");

function setStatus(state: "connected" | "connecting" | "disconnected", text: string): void {
  if (!statusEl) return;
  statusEl.dataset.state = state;
  statusEl.textContent = text;
}

let hideTimer: ReturnType<typeof setTimeout> | undefined;

const socket: Socket<ServerToClientEvents> = io({
  query: { kind: "display" },
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
});

socket.on("connect", () => setStatus("connected", "Подключено"));
socket.on("disconnect", () => setStatus("disconnected", "Соединение потеряно, переподключение…"));
socket.io.on("reconnect_attempt", () => setStatus("connecting", "Переподключение…"));
socket.io.on("reconnect", () => setStatus("connected", "Подключено"));
setStatus("connecting", "Подключение…");

socket.on(SOCKET_EVENTS.screenTest, () => {
  if (!testMessageEl) return;
  testMessageEl.hidden = false;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    testMessageEl.hidden = true;
  }, 3000);
});
