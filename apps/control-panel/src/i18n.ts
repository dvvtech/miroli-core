import { createI18n } from "vue-i18n";
import { accessEn, accessRu, diagEn, diagRu } from "./access/messages.js";

export const PANEL_LOCALE_KEY = "miroli-panel-locale";

export function loadPanelLocale(storage: Pick<Storage, "getItem"> | null = safeStorage()): string {
  try {
    const v = storage?.getItem(PANEL_LOCALE_KEY);
    return v === "en" ? "en" : "ru";
  } catch {
    return "ru";
  }
}
export function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
export function storePanelLocale(locale: string): void {
  try {
    safeStorage()?.setItem(PANEL_LOCALE_KEY, locale);
  } catch {
    /* in-memory only */
  }
}

const ru = {
  nav: { mirror: "Зеркало", pages: "Страницы", settings: "Настройки" },
  common: {
    connected: "Подключено",
    connecting: "Подключение…",
    disconnected: "Соединение потеряно",
    checkingAccess: "Проверка доступа…",
    edit: "Редактировать",
    save: "Сохранить",
    cancel: "Отмена",
    close: "Закрыть",
    loading: "Загружаем…",
    stale: "Данные могли устареть. Проверьте соединение.",
    unknownWidget: "Неизвестный виджет",
    previewNote:
      "Пропорции показаны приблизительно: панель предполагает экран 1920×1080 (или 1080×1920 при повороте 90°/270°). Точная геометрия появится позже.",
    previewIncomplete: "Некоторые элементы не удалось показать в миниатюре.",
  },
  mirror: {
    title: "Зеркало",
    fallbackName: "Miroli",
    currentPage: "Текущая страница",
    previous: "Предыдущая страница",
    next: "Следующая страница",
    expand: "Открыть на весь экран",
    editPage: "Изменить страницу",
    guestNote: "Гостевой просмотр: доступны название страницы и ручное переключение.",
    noPages: "Нет страниц",
    position: "{current} из {total}",
  },
  pages: {
    title: "Страницы",
    autoRotation: "Автопереключение",
    interval: "Интервал",
    hours: "Часы",
    minutes: "Минуты",
    seconds: "Секунды",
    add: "Добавить страницу",
    duplicate: "Дублировать",
    rename: "Переименовать",
    setStart: "Назначить стартовой",
    isStart: "Стартовая страница",
    onMirror: "На зеркале",
    delete: "Удалить",
    moveUp: "Выше",
    moveDown: "Ниже",
    menu: "Действия со страницей",
    autoOn: "Участвует в автопереключении",
    inheritInterval: "Наследовать общий интервал",
    customInterval: "Свой интервал",
    participatingHint:
      "Для автопереключения нужны минимум две участвующие страницы. Сейчас участвуют: {count}.",
    deleteLast: "Последнюю страницу удалить нельзя.",
    deleteStartHint:
      "Удаляемая страница — стартовая. После удаления стартовой станет первая оставшаяся страница.",
    deleteCurrentHint: "Текущая страница будет заменена стартовой (или первой оставшейся).",
    confirmDelete: "Удалить страницу «{name}»?",
    newPageName: "Новая страница",
    copySuffix: " (копия)",
    dragHint: "Долгое нажатие и перетаскивание меняет порядок. Действие также доступно в меню «…».",
    nameLabel: "Название страницы",
    targetGone: "Страница больше не существует. Закройте форму и перечитайте список.",
    reread: "Перечитать с сервера",
    conflictTitle: "Конфликт с другой панелью. Ваш ввод сохранён — проверьте различия:",
    conflictField: "{field}: ваше «{ours}» / на сервере «{theirs}»",
    conflictApply: "Сохранить поверх свежих данных",
    conflictDiscard: "Отказаться от своих правок",
    discardConfirm: "Есть несохранённые правки. Выйти без сохранения?",
  },
  settings: {
    title: "Настройки",
    language: "Язык панели",
    russian: "Русский",
    english: "English",
    mirrorSettings: "Настройки зеркала",
    deviceName: "Имя устройства",
    deviceLanguage: "Язык зеркала (BCP 47)",
    timeZone: "Часовой пояс (IANA)",
    hourFormat: "Формат времени",
    dateFormat: "Формат даты",
    saveMirror: "Сохранить настройки зеркала",
    regionalNote:
      "Настройки формата на уровне зеркала — значения по умолчанию. Отдельные часы могут переопределять их в своих параметрах; здесь настройки экземпляров не меняются.",
    rotation: "Поворот экрана",
    rotationReadonly: "Только чтение: безопасный откат поворота появится в следующем этапе.",
    advanced: "Расширенные настройки",
    diagnostics: "Диагностика",
    system: "Сведения о системе",
    autoRotationLink: "Автопереключение страниц",
    security: "Безопасность и доступ",
  },
  errors: {
    conflict:
      "Конфигурация изменилась на другом устройстве. Ваши правки сохранены в форме — перечитайте данные и повторите действие осознанно.",
    forbidden: "Это действие недоступно для вашей роли.",
    invalid: "Сервер отклонил данные. Проверьте поля и повторите.",
    notReady: "Конфигурация ещё не готова.",
    writeBlocked: "Сохранение заблокировано состоянием конфигурации.",
    busy: "Зеркало сейчас занято другим сохранением. Повторите через момент.",
    uncertain:
      "Не удалось подтвердить результат. Не повторяли запись автоматически — проверьте актуальное состояние.",
    network: "Нет связи с зеркалом. Проверьте сеть и повторите.",
    pageNotFound: "Страница не найдена. Список будет обновлён.",
    revisionOverflow: "Достигнут предел ревизий. Обновите данные.",
    notCommitted:
      "Изменение не сохранено. Проверьте актуальное состояние и повторите действие осознанно.",
    rereadFailed: "Не удалось перечитать актуальные данные. Ваш ввод сохранён в форме.",
    generic: "Не удалось выполнить действие. Попробуйте ещё раз.",
    unsupportedDuplicate:
      "Невозможно продублировать: страница содержит виджет неподдерживаемого типа или будущей версии. Исходник не изменён.",
  },
};
const en: typeof ru = {
  nav: { mirror: "Mirror", pages: "Pages", settings: "Settings" },
  common: {
    connected: "Connected",
    connecting: "Connecting…",
    disconnected: "Connection lost",
    checkingAccess: "Checking access…",
    edit: "Edit",
    save: "Save",
    cancel: "Cancel",
    close: "Close",
    loading: "Loading…",
    stale: "Data may be stale. Check the connection.",
    unknownWidget: "Unknown widget",
    previewNote:
      "Proportions are approximate: the panel assumes a 1920×1080 screen (1080×1920 at 90°/270° rotation). Exact geometry comes later.",
    previewIncomplete: "Some elements could not be shown in the thumbnail.",
  },
  mirror: {
    title: "Mirror",
    fallbackName: "Miroli",
    currentPage: "Current page",
    previous: "Previous page",
    next: "Next page",
    expand: "Open fullscreen",
    editPage: "Edit page",
    guestNote: "Guest view: page name and manual switching are available.",
    noPages: "No pages",
    position: "{current} of {total}",
  },
  pages: {
    title: "Pages",
    autoRotation: "Auto-switching",
    interval: "Interval",
    hours: "Hours",
    minutes: "Minutes",
    seconds: "Seconds",
    add: "Add page",
    duplicate: "Duplicate",
    rename: "Rename",
    setStart: "Make startup page",
    isStart: "Startup page",
    onMirror: "On mirror",
    delete: "Delete",
    moveUp: "Move up",
    moveDown: "Move down",
    menu: "Page actions",
    autoOn: "Participates in auto-switching",
    inheritInterval: "Inherit global interval",
    customInterval: "Custom interval",
    participatingHint:
      "Auto-switching needs at least two participating pages. Currently participating: {count}.",
    deleteLast: "The last page cannot be deleted.",
    deleteStartHint:
      "This is the startup page. After deletion the first remaining page becomes startup.",
    deleteCurrentHint:
      "The current page will be replaced by the startup (or first remaining) page.",
    confirmDelete: "Delete page “{name}”?",
    newPageName: "New page",
    copySuffix: " (copy)",
    dragHint: "Long-press and drag to reorder. The same actions are available in the “…” menu.",
    nameLabel: "Page name",
    targetGone: "This page no longer exists. Close the form and reload the list.",
    reread: "Reload from server",
    conflictTitle: "Conflict with another panel. Your input is kept — review the differences:",
    conflictField: "{field}: yours “{ours}” / on server “{theirs}”",
    conflictApply: "Save on top of fresh data",
    conflictDiscard: "Discard my edits",
    discardConfirm: "You have unsaved edits. Leave without saving?",
  },
  settings: {
    title: "Settings",
    language: "Panel language",
    russian: "Русский",
    english: "English",
    mirrorSettings: "Mirror settings",
    deviceName: "Device name",
    deviceLanguage: "Mirror language (BCP 47)",
    timeZone: "Time zone (IANA)",
    hourFormat: "Time format",
    dateFormat: "Date format",
    saveMirror: "Save mirror settings",
    regionalNote:
      "Device-level format settings are defaults. Individual clocks may override them in their own settings; instances are not changed here.",
    rotation: "Screen rotation",
    rotationReadonly: "Read-only: safe rollback of rotation arrives in the next stage.",
    advanced: "Advanced settings",
    diagnostics: "Diagnostics",
    system: "System information",
    autoRotationLink: "Page auto-switching",
    security: "Security and access",
  },
  errors: {
    conflict:
      "Configuration changed on another device. Your edits are kept in the form — reload data and repeat deliberately.",
    forbidden: "This action is not available for your role.",
    invalid: "The server rejected the data. Check the fields and try again.",
    notReady: "Configuration is not ready yet.",
    writeBlocked: "Saving is blocked by the configuration state.",
    busy: "The mirror is busy with another save. Try again in a moment.",
    uncertain:
      "The result could not be confirmed. The write was not repeated automatically — check the current state.",
    network: "No connection to the mirror. Check the network and try again.",
    pageNotFound: "Page not found. The list will be refreshed.",
    revisionOverflow: "Revision limit reached. Refresh the data.",
    notCommitted: "The change was not saved. Check the current state and repeat deliberately.",
    rereadFailed: "Could not reload the current data. Your input is kept in the form.",
    generic: "Could not complete the action. Try again.",
    unsupportedDuplicate:
      "Cannot duplicate: the page contains an unsupported or future-version widget. The source is unchanged.",
  },
};

export function createPanelI18n(initial: string) {
  return createI18n({
    legacy: false,
    locale: initial,
    fallbackLocale: "ru",
    messages: {
      ru: { ...ru, access: accessRu, diag: diagRu },
      en: { ...en, access: accessEn, diag: diagEn },
    },
  });
}
export type PanelMessages = typeof ru;
