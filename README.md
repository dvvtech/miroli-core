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

## Конфигурация: модель v1 (MC-002A)

Общие типы документа лежат в `@miroli/shared`, фабрика и валидатор — в
`apps/server/src/configuration/` (`createDefaultConfiguration()`,
`parseConfiguration(input: unknown)`). Это только in-memory модель:
файловое хранение появится на следующих этапах. `apps/server/src/config.ts`
по-прежнему отвечает только за HOST/PORT запуска backend.

Правила формата:

- Поддерживается только `schemaVersion: 1`. Будущее целое значение > 1 даёт
  отдельную ошибку `unsupported_schema_version` до проверки структуры v1;
  отсутствие версии, строка, `0` или дробное значение — ошибка формата.
- Объекты Core строго типизированы: неизвестные поля отклоняются, строки
  в числа не конвертируются. Единственное место со значениями по умолчанию —
  поля `style` виджета (и сам `style`): применяются значения из канонического
  примера. Повреждённые обязательные поля молча не исправляются.
- `pages` — минимум одна страница, ID страниц — уникальные UUID,
  `activePageId` ссылается на существующую страницу; UUID экземпляров
  уникальны среди всех страниц, повторение типа виджета допустимо.
- `layouts` содержит хотя бы одну раскладку (`portrait`/`landscape`); вторая
  автоматически не создаётся. Координаты могут быть дробными, пересечения
  разрешены; размер холста на этом этапе не проверяется.
- `settings` виджета — произвольный JSON-объект: неизвестные ключи (включая
  `__proto__` на любом уровне) и данные недоступных виджетов (включая будущие
  `settingsVersion`) сохраняются как есть (глубокая копия), бизнес-правила
  виджета не проверяются. Глубина вложенности контейнеров в `settings` —
  не более 128, большие значения отклоняются без исключения.
- Только обычные JSON-объекты (допустим также null-прототип): `Date`, `Map`,
  `Set` и экземпляры классов отклоняются везде, обязательные поля должны быть
  собственными свойствами, разреженные массивы не допускаются. Часовой пояс —
  только именованный идентификатор IANA (`Europe/Moscow`, `UTC`,
  `Etc/GMT+3`…); числовые смещения вида `+03:00` отклоняются. Валидные UUID
  нормализуются к нижнему регистру в результате проверки.
- Цвета фона и оформления — только подмножество `#RRGGBB`, `#RRGGBBAA`
  и `transparent`. Произвольные CSS-выражения не поддерживаются.
- Ошибки валидации: `{ code, path, message }` (пути вида
  `pages[0].widgets[0].style.opacity`). Вход не изменяется, исходный
  документ и значения настроек в ошибки не попадают. Проверка не
  увеличивает `revision`.

`createDefaultConfiguration({ timeZone?, uuid? })` создаёт независимую
начальную конфигурацию: имя `Miroli`, язык `ru`, часовой пояс — системный
(при недоступности — `UTC`), одна пустая страница «Главная» с чёрным фоном.
`timeZone` и генератор UUID можно подставить в тестах; фабрика вызывается
только явно и никогда — автоматически при ошибке валидации.

Проверяемый пример: канонический документ с виджетом часов зафиксирован
типом `MiroliConfiguration` и прогоняется в
`apps/server/test/configuration.test.ts` (включая JSON round-trip):

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "device": { "name": "Miroli", "language": "ru", "timeZone": "Europe/Moscow" },
  "display": { "rotation": 90 },
  "editor": { "showGrid": true, "snapToGrid": true, "gridSize": 30 },
  "activePageId": "b294288c-e4fc-4473-96aa-38086abd2244",
  "pages": [
    {
      "id": "b294288c-e4fc-4473-96aa-38086abd2244",
      "name": "Главная",
      "background": { "color": "#000000" },
      "widgets": [
        {
          "id": "550e8400-e29b-41d4-a716-446655440000",
          "type": "clock",
          "settingsVersion": 1,
          "name": "Московское время",
          "visible": true,
          "layouts": {
            "portrait": {
              "x": 60,
              "y": 90,
              "width": 480,
              "height": 180,
              "zIndex": 0,
              "locked": false
            }
          },
          "style": {
            "opacity": 1,
            "backgroundColor": "transparent",
            "borderRadius": 0,
            "borderWidth": 0,
            "borderColor": "#FFFFFF",
            "padding": 0,
            "rotation": 0
          },
          "settings": { "showSeconds": true, "timeFormat": 24, "color": "#FFFFFF" }
        }
      ]
    }
  ]
}
```

## Файловое хранилище конфигурации (MC-002B)

Модуль `ConfigurationStorage` (`apps/server/src/configuration/storage.ts`)
хранит проверенный документ v1 в двух файлах: основной `miroli.json` и
предыдущая проверенная копия `miroli.json.bak`. Каталог по умолчанию —
`<корень репозитория>/data` (одинаково из корня, workspace и собранного кода);
переопределение — `MIROLI_DATA_DIR`, относительное значение разрешается от
корня репозитория, пустое значение — ошибка. На Raspberry Pi при установке
планируется `/var/lib/miroli/core`. В репозиторий данные не попадают
(`/data/` в `.gitignore`).

```ts
import {
  ConfigurationStorage,
  createDefaultConfiguration,
  resolveDataDir,
} from "./src/configuration/index.js";

const storage = new ConfigurationStorage(resolveDataDir());
await storage.createInitial(createDefaultConfiguration()); // явная первая запись
const primary = await storage.readPrimary(); // типизированный результат чтения
const saved = await storage.replace(nextCandidate); // saved | not-committed | commit-uncertain | busy
```

Гарантии и ограничения:

- Конструктор и чтение ничего не создают; каталог создаёт только явный
  `createInitial`, который отказывается перезаписывать существующие файлы
  (включая повреждённые и будущей версии). Автоматической инициализации
  при ошибках нет — это задача следующих этапов загрузки.
- Запись: кандидат синхронно проверяется через `parseConfiguration`
  (снимок не зависит от последующих изменений входного объекта), сериализуется
  в UTF-8 без BOM во временный файл рядом с целью (`wx`, режим `0600` на
  POSIX), синхронизируется и публикуется `rename` без предварительного
  удаления. Резервная копия — точные байты предыдущего проверенного основного
  файла. Пара файлов не является единой транзакцией: промежуточное состояние
  «основной и резервный содержат одну предыдущую версию» допустимо.
- Один процесс-писатель; параллельная запись на том же экземпляре
  отклоняется как `busy`, блокировка освобождается при любом исходе.
  Символические ссылки в позициях обоих файлов не обрабатываются.
  Внешние конкурирующие писатели не предполагаются (доверенный каталог).
- POSIX: после каждой публикации синхронизируется каталог данных;
  Windows: синхронизация каталога недоступна, используется замена через
  `rename` поверх существующего файла и `FileHandle.sync()` содержимого.
  Если каталог данных создаётся впервые, запись его имени в родительском
  каталоге отдельно не синхронизируется — гарантия начинается с созданного
  каталога. Исход `commit-uncertain` означает, что замена могла состояться:
  вызывающий код должен перечитать файлы, а не повторять запись вслепую.
- Это не обещание защиты от физического повреждения накопителя: при сбое
  питания или ошибках носителя возможны потери, не покрываемые `fsync`.

## Текущие ограничения (MC-001)

- Нет widget runtime/SDK, layout engine, каталога виджетов, авторизации,
  базы данных, systemd и интеграции с Raspberry Pi. Хранилище конфигурации
  (MC-002B) не подключено к запуску сервера: загрузка, восстановление после
  повреждения и Configuration Manager — следующие этапы (MC-002C–E).
- Socket.IO идентификация клиента — только handshake query `kind`
  (bootstrap-этап, не механизм безопасности).
- Общие контракты лежат в `packages/shared` и собираются в `dist`;
  frontend во время разработки импортирует исходники напрямую через alias.
