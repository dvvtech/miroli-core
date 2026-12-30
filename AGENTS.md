# Инструкции для агентов — Miroli Core

Miroli Core — локальный движок умного зеркала: backend на Fastify и Socket.IO, панель управления на Vue 3 и экран на TypeScript/DOM. Стек: Node.js 22, TypeScript strict, ESM, npm workspaces. Проект не требует MagicMirror, Electron и облачного аккаунта; целевое устройство — Raspberry Pi 3 Model B, но само развёртывание здесь не выполняется.

Читайте только раздел под свою задачу и связанные исходники; не нужно читать весь проект, прошлые чаты и старые отчёты. Подробности о запусках, контрактах и восстановлении — в [документации по архитектуре](docs/architecture.md), команды, переменные окружения и примеры документов — в [README](README.md).

## С чего начать

| Задача                                             | Начать с                                                                                                                                                                       | Тесты и детали                                                                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Сервер, маршруты, статика                          | `apps/server/src/app.ts`, `apps/server/src/index.ts`, `apps/server/src/config.ts`                                                                                              | `apps/server/test/app.test.ts`; [контракты](docs/architecture.md#контракты-http-и-socketio)                                                                                             |
| Модель v1, валидация, фабрика                      | `packages/shared/src/configuration.ts`, `apps/server/src/configuration/parse.ts`, `apps/server/src/configuration/createDefault.ts`                                             | `apps/server/test/configuration.test.ts`; [модель данных](docs/architecture.md#модель-данных)                                                                                           |
| Хранилище на диске                                 | `apps/server/src/configuration/storage.ts`                                                                                                                                     | `apps/server/test/storage.test.ts`; [диск и сбои](docs/architecture.md#хранилище-на-диске-и-сбои-записи)                                                                                |
| Загрузка, восстановление, миграции                 | `apps/server/src/configuration/loader.ts`                                                                                                                                      | `apps/server/test/loadConfiguration.test.ts`; [восстановление](docs/architecture.md#восстановление-при-загрузке)                                                                        |
| Сохранение, конфликты                              | `apps/server/src/configuration/manager.ts`                                                                                                                                     | `apps/server/test/manager.test.ts`; [изменения](docs/architecture.md#изменения-конфигурации)                                                                                            |
| Статус конфигурации по HTTP                        | `apps/server/src/configurationStatus.ts`, `packages/shared/src/index.ts`                                                                                                       | `apps/server/test/configurationEndpoint.test.ts`; [контракты](docs/architecture.md#контракты-http-и-socketio)                                                                           |
| Общие контракты                                    | `packages/shared/src/index.ts`, `packages/shared/src/configuration.ts`                                                                                                         | Импортируется всеми приложениями; в браузере допустимы только типы и чистые константы/функции без Node API                                                                              |
| Контракт состояния Display (MC-003G1)              | `packages/shared/src/displayState.ts`, `packages/shared/src/index.ts`                                                                                                          | `apps/server/test/displayState.test.ts`; [контракт доставки](docs/display-architecture.md#d3-контракт-доставки)                                                                         |
| Сервис состояния Display в памяти (MC-003G2)       | `apps/server/src/display/service.ts`, `apps/server/src/display/projection.ts`, `subscribeStateChange` в `apps/server/src/configuration/manager.ts`                             | `apps/server/test/displayStateService.test.ts`, `apps/server/test/displayProjection.test.ts`                                                                                            |
| Доставка состояния Display по Socket.IO (MC-003G3) | `apps/server/src/app.ts`, `apps/server/src/display/delivery.ts`, `apps/server/src/display/access.ts`, `parseDevDisplayIps` в `apps/server/src/config.ts`, оба `vite.config.ts` | `apps/server/test/displayDelivery.test.ts`, `displayAccess.test.ts`, `displayViteProxy.test.ts`; [контракт доставки](docs/display-architecture.md#d3-контракт-доставки)                 |
| Клиент синхронизации Display (MC-003G4)            | `apps/display/src/sync/displaySyncClient.ts`                                                                                                                                   | `apps/display/test/displaySyncClient.test.ts`, `apps/server/test/displaySyncClientIntegration.test.ts`; [клиент G4](docs/display-architecture.md#реализованный-клиент-синхронизации-g4) |
| Манифест и контракты виджетов                      | `packages/shared/src/widgets/manifest.ts`, `packages/shared/src/widgets/settings.ts`, `apps/display/src/runtime/contracts.ts`                                                  | `apps/server/test/widgetManifest.test.ts`, `apps/server/test/widgetSettings.test.ts`; [виджеты](docs/widget-architecture.md)                                                            |
| Реестр встроенных виджетов (MC-003C)               | `tools/widgets/generate.ts` (`npm run widgets:generate`), шим `tools/widgets/sharedShim.ts`, `packages/shared/src/widgets/registry.ts`                                         | `apps/server/test/widgetRegistry.test.ts`; сгенерированные `packages/shared/src/widgets/generated/`, `apps/display/src/generated/` не коммитятся                                        |
| Панель управления                                  | `apps/control-panel/src/App.vue`, `apps/control-panel/vite.config.ts`                                                                                                          | Ручная браузерная проверка; [контракты](docs/architecture.md#контракты-http-и-socketio)                                                                                                 |
| Экран (Display)                                    | `apps/display/src/main.ts`, `apps/display/src/displayApp.ts` (`mountDisplay`), `apps/display/vite.config.ts`                                                                   | `apps/display/test/displayApp.test.ts`; ручная проверка в Chromium; [компоненты](docs/architecture.md#компоненты-и-связи)                                                               |
| Служебный слой экрана (MC-003G6)                   | `apps/display/src/service/serviceLayer.ts`, `apps/display/src/displayApp.ts`, `apps/display/src/style.css`                                                                     | `apps/display/test/serviceLayer.test.ts`, `apps/display/test/displayApp.test.ts`; [состояния D8](docs/display-architecture.md#реализованный-служебный-слой-g6)                          |
| Демо-конфигурация и Chromium-стенд (MC-003G7)      | `examples/clock-demo/miroli.json`, `tools/display/run.ts` (`npm run test:chromium`, отдельно от CI)                                                                            | `apps/server/test/clockDemo.test.ts`; [пример и запуск](examples/clock-demo/README.md)                                                                                                  |
| Runtime экземпляров виджетов (MC-003D)             | `apps/display/src/runtime/runtime.ts`, контракты `apps/display/src/runtime/contracts.ts`                                                                                       | `apps/display/test/runtime.test.ts`; [виджеты](docs/widget-architecture.md#d4-жизненный-цикл)                                                                                           |
| Локальная диагностика виджетов (MC-003H2)          | `apps/display/src/runtime/runtime.ts`, словарь `packages/shared/src/widgets/diagnostics.ts`                                                                                    | `apps/display/test/runtimeDiagnostics.test.ts`, `apps/server/test/widgetDiagnostics.test.ts`; [диагностика](docs/widget-architecture.md#d8-ошибки-и-ресурсы)                            |
| Размещение виджетов и поворот экрана (MC-003E)     | `apps/display/src/placement/widgetPlacement.ts`, чистая геометрия `apps/display/src/placement/geometry.ts`                                                                     | `apps/display/test/geometry.test.ts`, `apps/display/test/placement.test.ts`; [виджеты](docs/widget-architecture.md#d3-отрисовка-и-размещение)                                           |
| Встроенные часы `miroli.clock` (MC-003F1/F3)       | `widgets/clock/index.ts`, `widgets/clock/format.ts`, `widgets/clock/layout.ts`, `widgets/clock/settings.ts`                                                                    | `apps/display/test/clock.test.ts`, `apps/display/test/clockFormat.test.ts`, `apps/display/test/clockLayout.test.ts`; [часы](docs/clock.md)                                              |
| Локальные шрифты Display (MC-003F2)                | `apps/display/src/fonts/fonts.ts`, `apps/display/src/fonts/assets/`, `apps/display/public/fonts/licenses/`                                                                     | `apps/display/test/fonts.test.ts`; [шрифты](docs/fonts.md)                                                                                                                              |
| Настройки запуска, каталог данных                  | `apps/server/src/config.ts`, `resolveDataDir` в `apps/server/src/configuration/storage.ts`                                                                                     | `apps/server/test/config.test.ts`; [запуск](docs/architecture.md#запуск)                                                                                                                |
| Первая инициализация                               | `apps/server/src/configInit.ts`                                                                                                                                                | Только явная подготовка; [запуск](docs/architecture.md#запуск)                                                                                                                          |

## Команды

Из корня репозитория, в порядке CI:

```sh
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
git diff --check
```

`npm run build`, `npm run typecheck` и `npm test` сначала пересобирают `@miroli/shared` в `dist` — некоторые тесты и сервер зависят от этой сборки. Отдельный файл тестов (после сборки shared):

```sh
npm run build --workspace=@miroli/shared
npm run test --workspace=@miroli/server -- test/manager.test.ts
```

`npm run dev` поднимает три приложения, `npm start` — production-процесс после `npm run build`; детали и адреса — в [README](README.md#development-mode). Полный список скриптов есть в `package.json`.

## Критичные правила

- Общие контракты в `packages/shared` должны работать в браузере: никаких Node API и серверных модулей.
- Рабочие изменения конфигурации проходят только через `ConfigurationManager` (`load`/`save`, снимки через `getSnapshot()`); напрямую файлы конфигурации не правят.
- Неизвестные данные виджетов сохранять как есть: `type`, `settingsVersion` и `settings` — отдельные поля экземпляра. Core сохраняет будущие версии настроек и неизвестные ключи в `settings`. Наоборот, неизвестные поля объектов самого Core отклоняются.
- Встроенные виджеты обнаруживаются автоматически из корневого `widgets/<имя>/` генератором MC-003C (`tools/widgets/generate.ts`); ручная регистрация типа не требуется и сгенерированные модули (`packages/shared/src/widgets/generated/`, `apps/display/src/generated/`) не коммитятся. Корневые `typecheck`/`build`/`test`/`dev` генерируют реестр до первого потребителя (отдельная сборка только `@miroli/shared` требует предварительного `npm run widgets:generate`), а `npm start` каталог не сканирует. Реальные примеры для проверок держите вне поставляемого `widgets/`; клиентский `index.ts` на этапе генерации не исполняется, доверенный `settings.ts` — только через шим валидаторов.
- При ошибке конфигурацию не сбрасывают и не пересоздают: фабрика по умолчанию автоматически не вызывается, будущая схема (`schemaVersion` > 1) не понижается и не перезаписывается.
- `config:init` не входит в обычный запуск (`npm start`, `npm run dev`) и не применяется к рабочим данным владельца. Проверки с записью проводите только в отдельном временном `MIROLI_DATA_DIR`.
- `GET /api/v1/health` означает лишь «процесс жив»; состояние конфигурации — отдельно через `/api/v1/configuration/status` (снимок из памяти, без документа и `generationId`). Заголовок `X-Miroli-Action` и handshake-параметр `kind` не являются авторизацией.
- В рабочих документах не привязывайтесь к номерам строк, SHA, числу тестов и результатам конкретного запуска CI — они устаревают. Пути проверяйте с учётом регистра для Linux.
- Не сохраняйте чужие локальные правки и не откатывайте изменения вне своей задачи; существующие данные зеркала (`MIROLI_DATA_DIR`) не трогайте без явного указания владельца.

## Завершение задачи

1. Проверьте `git status` и diff: только файлы текущей задачи, включая новые после добавления в индекс (`git diff --cached --check`).
2. Выполните проверки из задачи; о пропусках и ограничениях среды сообщите прямо.
3. Сообщите о замеченных расхождениях между документацией и реализацией, не исправляя продуктовый код вне задачи.
4. Остановитесь для ревью и не запускайте следующий этап самостоятельно.

Публикация — только по явному указанию владельца. Если запрошен push: перед коммитом сверьте локальный HEAD с удалённой веткой, опубликуйте один коммит и проверьте CI именно итогового SHA. Не воспроизводите уже опубликованный коммит из отставшей локальной копии.
