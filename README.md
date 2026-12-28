# Miroli Core

Самостоятельная программная платформа для умных зеркал: backend на Fastify
и Socket.IO, экран зеркала (Display) и панель управления (Control Panel).
Проект не зависит от MagicMirror и Electron; в production интерфейс будет
открываться в Chromium в режиме kiosk на Raspberry Pi 3 Model B
(Raspberry Pi OS / Debian 13 ARM64). Отдельный проект настройки Wi-Fi
(`miroli-device-setup-service`) здесь не затрагивается.

## Архитектура

```text
┌──────────────────┐   REST / Socket.IO    ┌──────────────────┐
│ Control Panel    │ ◄───────────────────► │ Backend          │
│ (Vue 3)          │                       │ Fastify +        │
└──────────────────┘                       │ Socket.IO        │
┌──────────────────┐                       └──────────────────┘
│ Display          │ ◄───────────────────►        ▲
│ (Native DOM)     │   screen:test-request/-test │
└──────────────────┘                              │
        └── все пакеты используют общие контракты из @miroli/shared ──┘
```

- Клиенты при подключении к Socket.IO передают `kind=display` или
  `kind=control-panel` (handshake query). Backend пересылает тестовое
  событие только клиентам с `kind=display` и только от клиентов
  с `kind=control-panel`.
- Frontend-код не содержит жёстко заданных абсолютных URL backend:
  в dev-режиме запросы идут на тот же origin и проксируются Vite,
  в production всё раздаёт один Node-процесс.

## Структура каталогов

```text
apps/
  server/          Fastify + Socket.IO backend (TypeScript strict, ESM)
  display/         экран зеркала: Vite + Native DOM + TypeScript, без фреймворка
  control-panel/   панель управления: Vue 3 Composition API + Vite
packages/
  shared/          общие контракты: HealthResponse, Socket.IO events/payloads
# запланированы на будущее (пока отсутствуют):
# packages/widget-sdk, widgets/*
.github/workflows/  CI (GitHub Actions)
```

## Требования к окружению

- Node.js 22.x, npm 10+
- Windows или Linux (команды не привязаны к одной ОС)

## Установка

```sh
npm ci        # или npm install при первой установке
```

## Development mode

```sh
npm run dev
```

Поднимает три процесса (shared предварительно собирается в `dist`):

| Приложение    | Адрес                          |
| ------------- | ------------------------------ |
| Backend       | http://localhost:3000          |
| Control Panel | http://localhost:5173          |
| Display       | http://localhost:5174/display/ |

Vite проксирует `/api` и `/socket.io` (включая WebSocket upgrade) на backend.
Если backend запущен на другом порту, укажите
`MIROLI_BACKEND_ORIGIN=http://127.0.0.1:<port>` перед `npm run dev`.

Проверка связи Display ↔ Control Panel: откройте обе страницы, в Control
Panel нажмите «Проверить экран» — Display покажет «Miroli работает» на 3
секунды (без перезагрузки страницы). Статус подключения виден в обоих
интерфейсах; после перезапуска backend оба клиента переподключатся сами.

## Production mode

```sh
npm run build
npm start
```

Один Node.js процесс раздаёт всё (Vite не требуется):

- http://localhost:3000/ — Control Panel
- http://localhost:3000/display/ — Display
- http://localhost:3000/api/v1/health — `{"status":"ok","version":"0.1.0"}`

## Команды

| Команда                | Что делает                                                 |
| ---------------------- | ---------------------------------------------------------- |
| `npm run dev`          | все три приложения в dev-режиме                            |
| `npm run build`        | shared → display → control-panel → server                  |
| `npm start`            | production-процесс (нужен предварительный build)           |
| `npm test`             | Vitest: health, конфиг, жизненный цикл, Socket.IO, статика |
| `npm run lint`         | ESLint по всему репозиторию                                |
| `npm run typecheck`    | TypeScript + `vue-tsc` для Vue SFC                         |
| `npm run format`       | Prettier, форматирование                                   |
| `npm run format:check` | проверка форматирования                                    |

Интеграционные тесты используют динамические свободные порты (порт 0)
и не оставляют запущенных серверов после завершения.

## Переменные окружения

| Переменная              | По умолчанию            | Назначение                                                  |
| ----------------------- | ----------------------- | ----------------------------------------------------------- |
| `HOST`                  | `127.0.0.1`             | адрес прослушивания backend                                 |
| `PORT`                  | `3000`                  | порт backend (целое число 0–65535; 0 — случайный свободный) |
| `MIROLI_BACKEND_ORIGIN` | `http://127.0.0.1:3000` | только dev: цель Vite proxy                                 |

Невалидные `HOST`/`PORT` приводят к ошибке запуска с понятным сообщением.
Backend завершается по `SIGINT`/`SIGTERM` с закрытием HTTP и Socket.IO.

## CI

GitHub Actions (`.github/workflows/ci.yml`): Node 22 на Ubuntu и Windows —
`npm ci`, `format:check`, `lint`, `typecheck`, `build`, `test`.

## Текущие ограничения (MC-001)

- Нет widget runtime/SDK, layout engine, хранения конфигурации, каталога
  виджетов, авторизации, базы данных, systemd и интеграции с Raspberry Pi.
- Socket.IO идентификация клиента — только handshake query `kind`
  (bootstrap-этап, не механизм безопасности).
- Общие контракты лежат в `packages/shared` и собираются в `dist`;
  frontend во время разработки импортирует исходники напрямую через alias.
