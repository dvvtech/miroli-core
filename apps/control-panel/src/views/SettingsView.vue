<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { onBeforeRouteLeave, useRouter } from "vue-router";
import type { DeviceConfiguration, DeviceDateFormat, HourFormat } from "@miroli/shared";
import { panelContextKey } from "../context.js";
import { usePanelStore, type ExpectedVersion } from "../stores/panel.js";
import { storePanelLocale } from "../i18n.js";
import {
  canRenameDevice,
  canRevokeDevice,
  formatCountdown,
  formatDateTimeRu,
  roleLabel,
} from "../access/accessView.js";
import { outcomeMessageKey } from "../lib/saveErrors.js";
import { displayValue, fetchFreshDoc, threeWayMerge, type MergeConflict } from "../lib/merge.js";
import { editAllowed } from "../lib/guard.js";

const ctx = inject(panelContextKey)!;
const store = usePanelStore();
const { t, locale } = useI18n();
const router = useRouter();

const loc = (): "ru" | "en" => (locale.value === "en" ? "en" : "ru");
function setLocale(v: string) {
  locale.value = v === "en" ? "en" : "ru";
  storePanelLocale(locale.value);
}

// Mirror (device) settings — owner only; fields preserved verbatim as
// text/select. Base snapshot + pinned version: a background resync never
// silently re-bases old edits onto a fresh revision (F3).
const devName = ref("");
const devLanguage = ref("");
const devZone = ref("");
const devHour = ref<HourFormat>("24");
const devDate = ref<DeviceDateFormat>("inherit");
const devBase = ref<DeviceConfiguration | null>(null);
const devBaseVersion = ref<ExpectedVersion | null>(null);
const devError = ref<string | null>(null);
const devConflict = ref(false);
const devConflictInfo = ref<{
  fresh: import("../stores/panel.js").ConfirmedDoc;
  merged: DeviceConfiguration;
  conflicts: MergeConflict[];
} | null>(null);
const deviceFormsDisabled = computed(
  () =>
    !editAllowed({
      canEditRole: ctx.isOwner.value && store.config !== null,
      connected: ctx.connectionState.value === "connected",
      accessPending: ctx.accessCheckPending.value,
      saving: store.saving,
      writeBlocked: writeBlocked.value,
    }),
);
const writeBlocked = computed(() => (ctx.readyStatus.value?.writeObstacles.length ?? 0) > 0);
const devDirty = computed(() => {
  const b = devBase.value;
  if (!b) return false;
  return (
    devName.value !== b.name ||
    devLanguage.value !== b.language ||
    devZone.value !== b.timeZone ||
    devHour.value !== b.hourFormat ||
    devDate.value !== b.dateFormat
  );
});
function initDevice(force = false) {
  const d = store.config?.device;
  if (!d) return;
  if (!force && devDirty.value) return;
  devName.value = d.name;
  devLanguage.value = d.language;
  devZone.value = d.timeZone;
  devHour.value = d.hourFormat;
  devDate.value = d.dateFormat;
  devBase.value = { ...d };
  devBaseVersion.value = store.doc
    ? { generationId: store.doc.generationId, revision: store.doc.revision }
    : null;
  devConflict.value = false;
  devConflictInfo.value = null;
  devError.value = null;
}
watch(
  () => store.doc,
  () => initDevice(),
  { immediate: true },
);

async function saveDevice() {
  if (deviceFormsDisabled.value) return;
  devError.value = null;
  devConflict.value = false;
  devConflictInfo.value = null;
  const submitted: DeviceConfiguration = {
    name: devName.value.trim(),
    language: devLanguage.value.trim(),
    timeZone: devZone.value.trim(),
    hourFormat: devHour.value,
    dateFormat: devDate.value,
  };
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.device = { ...submitted };
    },
    ctx.isCurrentSession,
    devBaseVersion.value,
  );
  if (outcome === "saved") {
    const stillSame =
      devName.value === submitted.name &&
      devLanguage.value === submitted.language &&
      devZone.value === submitted.timeZone &&
      devHour.value === submitted.hourFormat &&
      devDate.value === submitted.dateFormat;
    devBase.value = { ...submitted };
    devBaseVersion.value = store.doc
      ? { generationId: store.doc.generationId, revision: store.doc.revision }
      : null;
    if (stillSame) initDevice(true);
  } else {
    devConflict.value = outcome === "conflict";
    devError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  }
}
async function rereadDevice() {
  const base = devBase.value;
  if (!base) return;
  const fresh = await fetchFreshDoc(ctx.panelFetch);
  if (!fresh || !ctx.isCurrentSession()) {
    devError.value = t("errors.rereadFailed");
    return;
  }
  const ours: DeviceConfiguration = {
    name: devName.value.trim(),
    language: devLanguage.value.trim(),
    timeZone: devZone.value.trim(),
    hourFormat: devHour.value,
    dateFormat: devDate.value,
  };
  const { merged, conflicts } = threeWayMerge({ ...base }, { ...fresh.configuration.device }, ours);
  devConflictInfo.value = { fresh, merged, conflicts };
  devError.value = null;
}
async function applyDeviceConflict() {
  const info = devConflictInfo.value;
  if (!info || deviceFormsDisabled.value) return;
  store.adoptDoc(info.fresh);
  devBase.value = { ...info.fresh.configuration.device };
  devBaseVersion.value = {
    generationId: info.fresh.generationId,
    revision: info.fresh.revision,
  };
  devName.value = info.merged.name;
  devLanguage.value = info.merged.language;
  devZone.value = info.merged.timeZone;
  devHour.value = info.merged.hourFormat;
  devDate.value = info.merged.dateFormat;
  devConflictInfo.value = null;
  devConflict.value = false;
  await saveDevice();
  if (!devError.value) initDevice(true);
}
function discardDeviceConflict() {
  const info = devConflictInfo.value;
  if (!info) return;
  store.adoptDoc(info.fresh);
  devConflictInfo.value = null;
  initDevice(true);
}
onBeforeRouteLeave(() => {
  if (!ctx.authorized.value) return true;
  if (devDirty.value && !window.confirm(t("pages.discardConfirm"))) return false;
  return true;
});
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
          :disabled="store.saving"
        />
        <label for="dev-lang">{{ t("settings.deviceLanguage") }}</label>
        <input
          id="dev-lang"
          v-model="devLanguage"
          type="text"
          data-testid="device-settings-language"
          :disabled="store.saving"
        />
        <label for="dev-zone">{{ t("settings.timeZone") }}</label>
        <input
          id="dev-zone"
          v-model="devZone"
          type="text"
          data-testid="device-settings-timezone"
          :disabled="store.saving"
        />
        <label for="dev-hour">{{ t("settings.hourFormat") }}</label>
        <select
          id="dev-hour"
          v-model="devHour"
          data-testid="device-settings-hour"
          :disabled="store.saving"
        >
          <option value="24">24</option>
          <option value="12">12</option>
        </select>
        <label for="dev-date">{{ t("settings.dateFormat") }}</label>
        <select
          id="dev-date"
          v-model="devDate"
          data-testid="device-settings-date"
          :disabled="store.saving"
        >
          <option v-for="f in dateFormats" :key="f" :value="f">{{ f }}</option>
        </select>
        <p class="hint">{{ t("settings.regionalNote") }}</p>
        <p v-if="devError" class="error" role="alert">{{ devError }}</p>
        <div v-if="devConflictInfo" class="confirm-block" data-testid="device-conflict-panel">
          <p>{{ t("pages.conflictTitle") }}</p>
          <p v-for="c in devConflictInfo.conflicts" :key="c.path" class="hint">
            {{
              t("pages.conflictField", {
                field: c.path,
                ours: displayValue(c.ours),
                theirs: displayValue(c.theirs),
              })
            }}
          </p>
          <div class="button-row">
            <button
              type="button"
              class="primary"
              data-testid="device-conflict-apply"
              :disabled="deviceFormsDisabled"
              @click="applyDeviceConflict"
            >
              {{ t("pages.conflictApply") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="device-conflict-discard"
              @click="discardDeviceConflict"
            >
              {{ t("pages.conflictDiscard") }}
            </button>
          </div>
        </div>
        <button
          v-if="devConflict"
          type="button"
          class="secondary"
          data-testid="device-settings-reread"
          @click="rereadDevice"
        >
          {{ t("pages.reread") }}
        </button>
        <button
          type="submit"
          class="primary"
          data-testid="device-settings-save"
          :disabled="deviceFormsDisabled || !devDirty"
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
        <span v-else-if="ctx.healthError.value" class="error">{{
          t("diag.unavailable", { error: ctx.healthError.value })
        }}</span>
        <span v-else>…</span>
      </p>
      <template v-if="ctx.readyStatus.value">
        <p class="row">
          <span>{{ t("diag.revision") }}:</span><span>{{ ctx.readyStatus.value.revision }}</span>
        </p>
        <p v-for="code in ctx.notices.value" :key="`w-${code}`" class="hint">
          {{ ctx.warningMessage(code) }}
        </p>
        <p v-if="ctx.readyStatus.value.writeObstacles.length > 0" class="error">
          {{ t("diag.writeBlockedLoaded") }}
        </p>
      </template>
      <p v-else-if="ctx.recoveryStatus.value" class="error">
        {{ ctx.recoveryMessage(ctx.recoveryStatus.value.code) }}
      </p>
      <p v-else-if="!ctx.configError.value" class="hint">{{ t("diag.loadingConfig") }}</p>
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
        {{ ctx.retrying.value ? t("diag.retryingLoad") : t("diag.retryLoad") }}
      </button>
      <button
        type="button"
        class="secondary"
        :disabled="ctx.retrying.value || ctx.accessCheckPending.value"
        @click="ctx.refreshAll()"
      >
        {{ t("diag.refreshState") }}
      </button>
      <button
        type="button"
        class="primary"
        data-testid="screen-test"
        :disabled="!ctx.commandsEnabled.value"
        @click="ctx.sendTest()"
      >
        {{ t("diag.screenTest") }}
      </button>
      <p v-if="ctx.lastSentAt.value" class="hint">{{ t("diag.testSent") }}</p>
    </section>

    <template v-if="ctx.canManageDevices.value">
      <section class="card" data-testid="devices-section">
        <h2>{{ t("access.devices") }}</h2>
        <p v-if="ctx.devices.value === null" class="hint">{{ t("access.loadingDevices") }}</p>
        <article v-for="device in ctx.devices.value ?? []" :key="device.id" class="device-card">
          <p class="device-title">
            <strong>{{ device.name }}</strong>
            <span v-if="device.isCurrent" class="badge">{{ t("access.thisDevice") }}</span>
          </p>
          <p class="row">
            <span>{{ t("access.role") }}:</span><span>{{ roleLabel(device.role, loc()) }}</span>
          </p>
          <p class="row">
            <span>{{ t("access.connectedAt") }}:</span>
            <span>{{ formatDateTimeRu(device.createdAt, loc()) }}</span>
          </p>
          <p class="row">
            <span>{{ t("access.lastActivity") }}:</span>
            <span>{{ formatDateTimeRu(device.lastActivityAt, loc()) }}</span>
          </p>
          <p class="row">
            <span>{{ t("access.connection") }}:</span>
            <span>{{
              device.connected ? t("access.connectedNow") : t("access.notConnected")
            }}</span>
          </p>
          <template
            v-if="ctx.currentRole.value && canRenameDevice(ctx.currentRole.value, device.isCurrent)"
          >
            <label :for="`rename-${device.id}`">{{ t("access.nameLabel") }}</label>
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
              {{ t("access.saveName") }}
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
              {{ t("access.revokeDevice") }}
            </button>
            <div
              v-if="ctx.pendingRevokeId.value === device.id"
              class="confirm-block"
              role="alertdialog"
            >
              <p>
                {{ t("access.revokeConfirm", { name: device.name }) }}
              </p>
              <div class="button-row">
                <button
                  type="button"
                  class="danger"
                  :data-testid="`revoke-confirm-${device.id}`"
                  :disabled="ctx.busyAction.value !== null"
                  @click="ctx.confirmRevoke(device)"
                >
                  {{ t("access.revokeYes") }}
                </button>
                <button
                  type="button"
                  class="secondary"
                  @click="
                    ctx.pendingRevokeId.value = null;
                    ctx.focusTestId(`revoke-${device.id}`);
                  "
                >
                  {{ t("common.cancel") }}
                </button>
              </div>
            </div>
          </template>
        </article>

        <template v-if="ctx.isOwner.value">
          <h3>{{ t("access.addDevice") }}</h3>
          <div v-if="ctx.invite.value" class="confirm-block" data-testid="invite-waiting">
            <p>
              {{ t("access.inviteWaiting", { role: roleLabel(ctx.invite.value.role, loc()) }) }}
            </p>
            <p class="row">
              <span>{{ t("access.timeLeft") }}:</span>
              <span>{{ formatCountdown(ctx.inviteRemaining.value, loc()) }}</span>
            </p>
            <p class="row">
              <span>{{ t("access.attemptsInput") }}:</span>
              <span>{{ ctx.invite.value.attemptsRemaining }}</span>
            </p>
            <button
              type="button"
              class="secondary"
              data-testid="invite-cancel"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitCancelInvite()"
            >
              {{ t("access.cancelInvite") }}
            </button>
          </div>
          <form v-else class="form" @submit.prevent="ctx.submitInvite()">
            <label>
              <input v-model="ctx.inviteRole.value" type="radio" value="panel" />
              {{ t("access.invitePanelRole") }}
            </label>
            <label>
              <input v-model="ctx.inviteRole.value" type="radio" value="display" />
              {{ t("access.inviteDisplayRole") }}
            </label>
            <button
              type="submit"
              class="primary"
              data-testid="invite-create"
              :disabled="ctx.busyAction.value !== null"
            >
              {{ t("access.openInvite") }}
            </button>
          </form>
          <p v-if="ctx.inviteNotice.value" class="hint" role="status">
            {{ ctx.inviteNotice.value }}
          </p>

          <h3>{{ t("access.revokeOthersTitle") }}</h3>
          <p class="hint">
            {{ t("access.revokeOthersHint") }}
          </p>
          <button
            v-if="!ctx.showRevokeOthersConfirm.value"
            type="button"
            class="secondary danger"
            data-testid="revoke-others"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.showRevokeOthersConfirm.value = true"
          >
            {{ t("access.revokeOthers") }}
          </button>
          <div v-else class="confirm-block" role="alertdialog">
            <p>{{ t("access.revokeOthersConfirmQ") }}</p>
            <div class="button-row">
              <button
                type="button"
                class="danger"
                data-testid="revoke-others-confirm"
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.confirmRevokeOthers()"
              >
                {{ t("access.revokeOthersYes") }}
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.showRevokeOthersConfirm.value = false;
                  ctx.focusTestId('revoke-others');
                "
              >
                {{ t("common.cancel") }}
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
            {{ t("access.logout") }}
          </button>
          <div v-else class="confirm-block" role="alertdialog">
            <p>
              {{ t("access.logoutConfirmQ") }}
            </p>
            <div class="button-row">
              <button
                type="button"
                class="danger"
                data-testid="logout-confirm"
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitLogout()"
              >
                {{ t("access.logoutYes") }}
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmLogout.value = false;
                  ctx.focusTestId('logout');
                "
              >
                {{ t("common.cancel") }}
              </button>
            </div>
          </div>
        </template>
      </section>

      <section v-if="ctx.isOwner.value" class="card" data-testid="security-section">
        <h2>{{ t("access.security") }}</h2>
        <p class="row">
          <span>{{ t("access.protectionLabel") }}:</span>
          <span>{{ ctx.access.value?.protectionEnabled ? t("access.on") : t("access.off") }}</span>
        </p>
        <template v-if="ctx.access.value?.protectionEnabled">
          <p class="hint">
            {{ t("access.protectionOffHint") }}
          </p>
          <button
            v-if="!ctx.confirmProtectionOff.value"
            type="button"
            class="secondary danger"
            data-testid="protection-off"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.confirmProtectionOff.value = true"
          >
            {{ t("access.protectionOff") }}
          </button>
          <div v-else class="confirm-block" role="alertdialog">
            <p>
              {{ t("access.protectionOffConfirmQ") }}
            </p>
            <div class="button-row">
              <button
                type="button"
                class="danger"
                data-testid="protection-off-confirm"
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitProtection(false)"
              >
                {{ t("access.protectionOffYes") }}
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmProtectionOff.value = false;
                  ctx.focusTestId('protection-off');
                "
              >
                {{ t("common.cancel") }}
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
          {{ t("access.protectionOnBtn") }}
        </button>
      </section>

      <section
        v-if="ctx.isOwner.value || ctx.isPanel.value"
        class="card"
        data-testid="transfer-section"
      >
        <h2>{{ t("access.transfer") }}</h2>
        <template
          v-if="
            ctx.transfer.value &&
            ctx.isOwner.value &&
            ctx.transfer.value.fromDeviceId === ctx.access.value?.device?.id
          "
        >
          <p>
            {{
              t("access.transferOffer", {
                when: formatDateTimeRu(ctx.transfer.value.expiresAt, loc()),
                time: formatCountdown(ctx.transferRemaining.value, loc()),
                name: ctx.transferToName.value,
              })
            }}
          </p>
          <button
            type="button"
            class="secondary"
            data-testid="transfer-cancel-owner"
            :disabled="ctx.busyAction.value !== null"
            @click="ctx.submitCancelTransfer(ctx.transfer.value.proposalId)"
          >
            {{ t("access.cancelOffer") }}
          </button>
        </template>
        <template v-else-if="ctx.isOwner.value">
          <p class="hint">
            {{ t("access.transferHint") }}
          </p>
          <label for="transfer-target">{{ t("access.transferTargetLabel") }}</label>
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
            {{ t("access.proposeTransfer") }}
          </button>
          <div v-else class="confirm-block" role="alertdialog">
            <p>
              {{ t("access.transferConfirmQ") }}
            </p>
            <div class="button-row">
              <button
                type="button"
                class="danger"
                data-testid="transfer-propose-confirm"
                :disabled="ctx.busyAction.value !== null"
                @click="ctx.submitProposeTransfer()"
              >
                {{ t("access.transferYes") }}
              </button>
              <button
                type="button"
                class="secondary"
                @click="
                  ctx.confirmTransfer.value = false;
                  ctx.focusTestId('transfer-propose');
                "
              >
                {{ t("common.cancel") }}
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
            {{
              t("access.ownerOffers", {
                from: ctx.transferFromName.value,
                time: formatCountdown(ctx.transferRemaining.value, loc()),
              })
            }}
          </p>
          <div class="button-row">
            <button
              type="button"
              class="danger"
              data-testid="transfer-accept"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitAcceptTransfer(ctx.transfer.value.proposalId)"
            >
              {{ t("access.acceptOwnership") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="transfer-cancel-panel"
              :disabled="ctx.busyAction.value !== null"
              @click="ctx.submitCancelTransfer(ctx.transfer.value.proposalId)"
            >
              {{ t("access.rejectOffer") }}
            </button>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>
