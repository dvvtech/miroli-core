<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import type { DeviceDateFormat, HourFormat } from "@miroli/shared";
import { panelContextKey } from "../context.js";
import { usePanelStore } from "../stores/panel.js";
import { storePanelLocale } from "../i18n.js";
import {
  canRenameDevice,
  canRevokeDevice,
  formatCountdown,
  formatDateTimeRu,
  roleLabel,
} from "../access/accessView.js";
import { outcomeMessageKey } from "../lib/saveErrors.js";

const ctx = inject(panelContextKey)!;
const store = usePanelStore();
const { t, locale } = useI18n();
const router = useRouter();

function setLocale(v: string) {
  locale.value = v === "en" ? "en" : "ru";
  storePanelLocale(locale.value);
}

// Mirror (device) settings — owner only; fields preserved verbatim as text/select.
const devName = ref("");
const devLanguage = ref("");
const devZone = ref("");
const devHour = ref<HourFormat>("24");
const devDate = ref<DeviceDateFormat>("inherit");
const devDirty = ref(false);
const devError = ref<string | null>(null);
watch(
  () => store.config?.device,
  (d) => {
    if (!d || devDirty.value) return;
    devName.value = d.name;
    devLanguage.value = d.language;
    devZone.value = d.timeZone;
    devHour.value = d.hourFormat;
    devDate.value = d.dateFormat;
  },
  { immediate: true },
);
for (const r of [devName, devLanguage, devZone, devHour, devDate])
  watch(r, () => (devDirty.value = true));

async function saveDevice() {
  devError.value = null;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.device = {
        name: devName.value.trim(),
        language: devLanguage.value.trim(),
        timeZone: devZone.value.trim(),
        hourFormat: devHour.value,
        dateFormat: devDate.value,
      };
    },
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) devError.value = t(key);
  else devDirty.value = false;
}
const dateFormats: DeviceDateFormat[] = ["inherit", "long", "short", "dot", "dash", "slash"];
const canEditDevice = computed(() => ctx.isOwner.value && store.config !== null);
</script>

<template>
  <div class="view">
    <h1 class="view-title">{{ t("settings.title") }}</h1>

    <section class="card">
      <h2>{{ t("settings.language") }}</h2>
      <label for="panel-locale">{{ t("settings.language") }}</label>
      <select
        id="panel-locale"
        v-model="locale"
        data-testid="panel-locale"
        @change="setLocale(locale)"
      >
        <option value="ru">{{ t("settings.russian") }}</option>
        <option value="en">{{ t("settings.english") }}</option>
      </select>
    </section>

    <section v-if="canEditDevice" class="card" data-testid="mirror-settings">
      <h2>{{ t("settings.mirrorSettings") }}</h2>
      <form class="form" @submit.prevent="saveDevice">
        <label for="dev-name">{{ t("settings.deviceName") }}</label>
        <input
          id="dev-name"
          v-model="devName"
          type="text"
          maxlength="128"
          data-testid="device-settings-name"
        />
        <label for="dev-lang">{{ t("settings.deviceLanguage") }}</label>
        <input
          id="dev-lang"
          v-model="devLanguage"
          type="text"
          data-testid="device-settings-language"
        />
        <label for="dev-zone">{{ t("settings.timeZone") }}</label>
        <input id="dev-zone" v-model="devZone" type="text" data-testid="device-settings-timezone" />
        <label for="dev-hour">{{ t("settings.hourFormat") }}</label>
        <select id="dev-hour" v-model="devHour" data-testid="device-settings-hour">
          <option value="24">24</option>
          <option value="12">12</option>
        </select>
        <label for="dev-date">{{ t("settings.dateFormat") }}</label>
        <select id="dev-date" v-model="devDate" data-testid="device-settings-date">
          <option v-for="f in dateFormats" :key="f" :value="f">{{ f }}</option>
        </select>
        <p class="hint">{{ t("settings.regionalNote") }}</p>
        <p v-if="devError" class="error" role="alert">{{ devError }}</p>
        <button
          type="submit"
          class="primary"
          data-testid="device-settings-save"
          :disabled="store.saving || !devDirty"
        >
          {{ t("settings.saveMirror") }}
        </button>
      </form>
    </section>

    <section class="card">
      <h2>{{ t("pages.autoRotation") }}</h2>
      <button
        type="button"
        class="secondary"
        data-testid="settings-rotation-link"
        @click="router.push('/pages')"
      >
        {{ t("settings.autoRotationLink") }}
      </button>
    </section>

    <section v-if="ctx.isOwner.value && store.config" class="card">
      <h2>{{ t("settings.advanced") }}</h2>
      <p class="row">
        <span>{{ t("settings.rotation") }}:</span><span>{{ store.config.display.rotation }}°</span>
      </p>
      <p class="hint">{{ t("settings.rotationReadonly") }}</p>
    </section>

    <section class="card" data-testid="diagnostics-section">
      <h2>{{ t("settings.diagnostics") }}</h2>
      <p class="row">
        <span>Backend:</span>
        <span v-if="ctx.health.value">ok · v{{ ctx.health.value.version }}</span>
        <span v-else-if="ctx.healthError.value" class="error"
          >недоступен ({{ ctx.healthError.value }})</span
        >
        <span v-else>…</span>
      </p>
      <template v-if="ctx.readyStatus.value">
        <p class="row">
          <span>Ревизия:</span><span>{{ ctx.readyStatus.value.revision }}</span>
        </p>
        <p v-for="code in ctx.notices.value" :key="`w-${code}`" class="hint">
          {{ ctx.warningMessage(code) }}
        </p>
        <p v-if="ctx.readyStatus.value.writeObstacles.length > 0" class="error">
          Настройки загружены, сохранение заблокировано.
        </p>
      </template>
      <p v-else-if="ctx.recoveryStatus.value" class="error">
        {{ ctx.recoveryMessage(ctx.recoveryStatus.value.code) }}
      </p>
      <p v-else-if="!ctx.configError.value" class="hint">Получаем состояние конфигурации…</p>
      <p v-if="ctx.configError.value" class="error">{{ ctx.configError.value }}</p>
      <p v-if="ctx.retryNotice.value" class="hint">{{ ctx.retryNotice.value }}</p>
      <button
        v-if="ctx.configStatus.value?.canRetry"
        type="button"
        class="primary"
        data-testid="config-retry"
        :disabled="ctx.retrying.value || !ctx.commandsEnabled.value"
        @click="ctx.retryConfig()"
      >
        {{ ctx.retrying.value ? "Загружаем настройки…" : "Повторить загрузку" }}
      </button>
      <button
        type="button"
        class="secondary"
        :disabled="ctx.retrying.value || ctx.accessCheckPending.value"
        @click="ctx.refreshAll()"
      >
        Обновить состояние
      </button>
      <button
        type="button"
        class="primary"
        data-testid="screen-test"
        :disabled="!ctx.commandsEnabled.value"
        @click="ctx.sendTest()"
      >
        Проверить экран
      </button>
      <p v-if="ctx.lastSentAt.value" class="hint">Запрос отправлен, проверьте Display.</p>
    </section>

    <template v-if="ctx.canManageDevices.value">
      <section class="card" data-testid="devices-section">
        <h2>Устройства</h2>
        <p v-if="ctx.devices.value === null" class="hint">Загружаем список устройств…</p>
        <article v-for="device in ctx.devices.value ?? []" :key="device.id" class="device-card">
          <p class="device-title">
            <strong>{{ device.name }}</strong>
            <span v-if="device.isCurrent" class="badge">Это устройство</span>
          </p>
          <p class="row">
            <span>Роль:</span><span>{{ roleLabel(device.role) }}</span>
          </p>
          <p class="row">
            <span>Подключено:</span><span>{{ formatDateTimeRu(device.createdAt) }}</span>
          </p>
          <p class="row">
            <span>Последняя активность:</span
            ><span>{{ formatDateTimeRu(device.lastActivityAt) }}</span>
          </p>
          <p class="row">
            <span>Связь:</span
            ><span>{{ device.connected ? "Сейчас подключено" : "Не подключено" }}</span>
          </p>
          <template
            v-if="ctx.currentRole.value && canRenameDevice(ctx.currentRole.value, device.isCurrent)"
          >
            <label :for="`rename-${device.id}`">Название устройства</label>
            <input
              :id="`rename-${device.id}`"
              :data-testid="`rename-input-${device.id}`"
              type="text"
              maxlength="64"
              autocomplete="off"
              :value="ctx.draftFor(device)"
              :disabled="ctx.busyAction.value !== null"
              @input="ctx.onRenameInput(device.id, $event)"
            />
            <button
              type="button"
              class="secondary"
              :data-testid="`rename-save-${device.id}`"
              :disabled="!ctx.renameChanged(device) || ctx.busyAction.value !== null"
              @click="ctx.submitRename(device)"
            >
              Сохранить название
            </button>
          </template>
          <template
            v-if="
              ctx.currentRole.value &&
              canRevokeDevice(ctx.currentRole.value, device.role, device.isCurrent)
            "
          >
            <button
              type="button"
              class="secondary danger"
              :data-testid="`revoke-${device.id}`"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.pendingRevokeId.value = device.id"
            >
              Отозвать устройство
            </button>
            <div
              v-if="ctx.pendingRevokeId.value === device.id"
              class="confirm-block"
              role="alertdialog"
            >
              <p>
                Отозвать устройство «{{ device.name }}»? Оно потеряет доступ и для подключения
                потребуется новое приглашение.
              </p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  :data-testid="`revoke-confirm-${device.id}`"
                  :disabled="ctx.busyAction.value !== null"
                  @click="ctx.confirmRevoke(device)"
                >
                  Да, отозвать
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    ctx.pendingRevokeId.value = null;
                    ctx.focusTestId(`revoke-${device.id}`);
                  "
                >
                  Отмена
                </button>
              </div>
            </div>
          </template>
        </article>

        <template v-if="ctx.isOwner.value">
          <h3>Добавить устройство</h3>
          <div v-if="ctx.invite.value" class="confirm-block" data-testid="invite-waiting">
            <p>
              Ожидаем подключение: {{ roleLabel(ctx.invite.value.role) }}. Код и адрес показаны на
              экране зеркала.
            </p>
            <p class="row">
              <span>Осталось времени:</span
              ><span>{{ formatCountdown(ctx.inviteRemaining.value) }}</span>
            </p>
            <p class="row">
              <span>Осталось попыток ввода:</span
              ><span>{{ ctx.invite.value.attemptsRemaining }}</span>
            </p>
            <button
              type="button"
              class="secondary"
              data-testid="invite-cancel"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitCancelInvite()"
            >
              Отменить приглашение
            </button>
          </div>
          <form v-else class="form" @submit.prevent="ctx.submitInvite()">
            <label
              ><input v-model="ctx.inviteRole.value" type="radio" value="panel" /> Панель управления
              — обычное управление, список устройств и переименование себя</label
            >
            <label
              ><input v-model="ctx.inviteRole.value" type="radio" value="display" /> Дополнительный
              экран — только просмотр экрана зеркала</label
            >
            <button
              type="submit"
              class="primary"
              data-testid="invite-create"
              :disabled="ctx.busyAction.value !== null"
            >
              Открыть приглашение
            </button>
          </form>
          <p v-if="ctx.inviteNotice.value" class="hint" role="status">
            {{ ctx.inviteNotice.value }}
          </p>

          <h3>Завершить доступ остальных</h3>
          <p class="hint">
            Все устройства, кроме этого, потеряют доступ; для подключения потребуется новое
            приглашение.
          </p>
          <button
            v-if="!ctx.showRevokeOthersConfirm.value"
            type="button"
            class="secondary danger"
            data-testid="revoke-others"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.showRevokeOthersConfirm.value = true"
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
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.confirmRevokeOthers()"
              >
                Да, завершить остальные
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.showRevokeOthersConfirm.value = false;
                  ctx.focusTestId('revoke-others');
                "
              >
                Отмена
              </button>
            </div>
          </div>
        </template>

        <template v-if="ctx.isPanel.value">
          <button
            v-if="!ctx.confirmLogout.value"
            type="button"
            class="secondary danger"
            data-testid="logout"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.confirmLogout.value = true"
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
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitLogout()"
              >
                Да, выйти
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmLogout.value = false;
                  ctx.focusTestId('logout');
                "
              >
                Отмена
              </button>
            </div>
          </div>
        </template>
      </section>

      <section v-if="ctx.isOwner.value" class="card" data-testid="security-section">
        <h2>Безопасность</h2>
        <p class="row">
          <span>Защита доверенными устройствами:</span
          ><span>{{ ctx.access.value?.protectionEnabled ? "Включена" : "Выключена" }}</span>
        </p>
        <template v-if="ctx.access.value?.protectionEnabled">
          <p class="hint">
            Если выключить защиту, любое устройство в локальной сети получит обычное управление
            зеркалом без доверенного входа. Список устройств и административные действия останутся
            только у доверенных устройств.
          </p>
          <button
            v-if="!ctx.confirmProtectionOff.value"
            type="button"
            class="secondary danger"
            data-testid="protection-off"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.confirmProtectionOff.value = true"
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
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitProtection(false)"
              >
                Да, выключить защиту
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmProtectionOff.value = false;
                  ctx.focusTestId('protection-off');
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
          :disabled="ctx.busyAction.value !== null"
          @click="ctx.submitProtection(true)"
        >
          Включить защиту
        </button>
      </section>

      <section
        v-if="ctx.isOwner.value || ctx.isPanel.value"
        class="card"
        data-testid="transfer-section"
      >
        <h2>Передача владения</h2>
        <template
          v-if="
            ctx.transfer.value &&
            ctx.isOwner.value &&
            ctx.transfer.value.fromDeviceId === ctx.access.value?.device?.id
          "
        >
          <p>
            Предложение действует до {{ formatDateTimeRu(ctx.transfer.value.expiresAt) }} (осталось
            {{ formatCountdown(ctx.transferRemaining.value) }}). Адресат:
            {{ ctx.transferToName.value }}.
          </p>
          <button
            type="button"
            class="secondary"
            data-testid="transfer-cancel-owner"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.submitCancelTransfer(ctx.transfer.value.proposalId)"
          >
            Отменить предложение
          </button>
        </template>
        <template v-else-if="ctx.isOwner.value">
          <p class="hint">
            Выберите доверенную панель. После её принятия вы потеряете административные права и
            станете обычной панелью.
          </p>
          <label for="transfer-target">Панель для передачи владения</label>
          <select
            id="transfer-target"
            v-model="ctx.transferTargetId.value"
            data-testid="transfer-target"
            :disabled="ctx.busyAction.value !== null || ctx.panelDevices.value.length === 0"
          >
            <option v-for="device in ctx.panelDevices.value" :key="device.id" :value="device.id">
              {{ device.name }}
            </option>
          </select>
          <button
            v-if="!ctx.confirmTransfer.value"
            type="button"
            class="secondary"
            data-testid="transfer-propose"
            :disabled="ctx.busyAction.value !== null || ctx.transferTargetId.value === ''"
            @click="ctx.confirmTransfer.value = true"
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
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitProposeTransfer()"
              >
                Да, предложить передачу
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmTransfer.value = false;
                  ctx.focusTestId('transfer-propose');
                "
              >
                Отмена
              </button>
            </div>
          </div>
        </template>
        <template
          v-if="
            ctx.transfer.value &&
            ctx.isPanel.value &&
            ctx.transfer.value.toDeviceId === ctx.access.value?.device?.id
          "
        >
          <p role="alert">
            Владелец «{{ ctx.transferFromName.value }}» предлагает вам владение зеркалом. После
            принятия вы получите административное управление, а прежний владелец станет панелью.
            Осталось времени: {{ formatCountdown(ctx.transferRemaining.value) }}.
          </p>
          <div class="button-row">
            <button
              type="button"
              class="danger"
              data-testid="transfer-accept"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitAcceptTransfer(ctx.transfer.value.proposalId)"
            >
              Принять владение
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="transfer-cancel-panel"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitCancelTransfer(ctx.transfer.value.proposalId)"
            >
              Отклонить предложение
            </button>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>
