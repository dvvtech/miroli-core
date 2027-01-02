<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, Maximize2, Pencil, X } from "lucide-vue-next";
import { panelContextKey } from "../context.js";
import { usePanelStore, type ConfirmedDoc, type ExpectedVersion } from "../stores/panel.js";
import { displayValue, fetchFreshDoc, threeWayMerge, type MergeConflict } from "../lib/merge.js";
import { editAllowed } from "../lib/guard.js";
import PageThumbnail from "../components/PageThumbnail.vue";
import { duplicatePage } from "../lib/pageOps.js";
import { isDuplicateSupported, outcomeMessageKey } from "../lib/saveErrors.js";
import type { MiroliConfiguration } from "@miroli/shared";

const ctx = inject(panelContextKey)!;
const store = usePanelStore();
const { t } = useI18n();

const pages = computed(() => store.config?.pages ?? []);
const pageViewPages = computed(() => store.pageView?.pages ?? []);
const pageCount = computed(() => (pages.value.length || pageViewPages.value.length) as number);
const currentId = computed(() => store.currentPageId);
const currentPage = computed(() => pages.value.find((p) => p.id === currentId.value) ?? null);
const currentName = computed(
  () =>
    currentPage.value?.name ??
    pageViewPages.value.find((p) => p.id === currentId.value)?.name ??
    t("mirror.noPages"),
);
const deviceName = computed(() => store.config?.device.name || t("mirror.fallbackName"));
const position = computed(() => {
  const list = pages.value.length ? pages.value : pageViewPages.value;
  const idx = list.findIndex((p) => p.id === currentId.value);
  return idx >= 0 ? t("mirror.position", { current: idx + 1, total: list.length }) : "";
});
const several = computed(() => pageCount.value > 1);
const canEdit = computed(() => (ctx.isOwner.value || ctx.isPanel.value) && store.config !== null);
const writeBlocked = computed(() => (ctx.readyStatus.value?.writeObstacles.length ?? 0) > 0);
const editDisabled = computed(
  () =>
    !editAllowed({
      canEditRole: canEdit.value,
      connected: ctx.connectionState.value === "connected",
      accessPending: ctx.accessCheckPending.value,
      saving: store.saving,
      writeBlocked: writeBlocked.value,
    }),
);

const statusLabel = computed(() => {
  if (ctx.connectionState.value === "connected")
    return ctx.accessCheckPending.value ? t("common.checkingAccess") : t("common.connected");
  if (ctx.connectionState.value === "disconnected") return t("common.disconnected");
  return t("common.connecting");
});

async function step(kind: "next" | "previous") {
  if (!several.value || !ctx.commandsEnabled.value || store.switching) return;
  const outcome = await store.switchPage(ctx.panelFetch, kind, undefined, ctx.isCurrentSession);
  const key = outcomeMessageKey(outcome);
  if (key) localError.value = t(key);
}

// Swipe: one gesture = one command; tap (click) opens preview; vertical scroll wins.
let startX = 0;
let startY = 0;
let suppressClick = false;
function onPointerDown(e: { clientX: number; clientY: number }) {
  startX = e.clientX;
  startY = e.clientY;
  suppressClick = false;
}
function onPointerUp(e: { clientX: number; clientY: number }) {
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) {
    suppressClick = true;
    void step(dx < 0 ? "next" : "previous");
  }
}
function onPointerCancel() {
  suppressClick = true;
  startX = 0;
  startY = 0;
}

// Fullscreen preview inside the panel
const previewOpen = ref(false);
const thumbButtonEl = ref<HTMLElement | null>(null);
const previewCloseEl = ref<HTMLElement | null>(null);
function onThumbClick() {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (!currentPage.value || !store.config) return;
  previewOpen.value = true;
  void nextTick(() => previewCloseEl.value?.focus({ preventScroll: true }));
}
function openPreview() {
  previewOpen.value = true;
  void nextTick(() => previewCloseEl.value?.focus({ preventScroll: true }));
}
function closePreview() {
  previewOpen.value = false;
  void nextTick(() => thumbButtonEl.value?.focus({ preventScroll: true }));
}
function onKey(e: { key: string }) {
  if (e.key === "Escape") {
    if (previewOpen.value) closePreview();
    else if (sheetOpen.value) closeSheet();
  }
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  onPointerCancel();
});

// Edit sheet: target page id, display name and base version are pinned at
// open time (F1). A later current-page switch never retargets actions.
const sheetOpen = ref(false);
const sheetTargetId = ref<string | null>(null);
const sheetTargetName = ref("");
const renameBaseName = ref("");
const sheetBase = ref<ExpectedVersion | null>(null);
const sheetToken = ref(0);
const conflictInfo = ref<{
  fresh: ConfirmedDoc;
  mergedName: string;
  conflicts: MergeConflict[];
} | null>(null);
const renameDraft = ref("");
const sheetError = ref<string | null>(null);
const sheetConflict = ref(false);
const localError = ref<string | null>(null);
const editButtonEl = ref<HTMLElement | null>(null);
const renameInputEl = ref<HTMLElement | null>(null);

const targetPage = computed(() => pages.value.find((p) => p.id === sheetTargetId.value) ?? null);
const targetGone = computed(
  () =>
    sheetOpen.value &&
    sheetTargetId.value !== null &&
    targetPage.value === null &&
    store.config !== null,
);

function openSheet() {
  const page = currentPage.value;
  if (!page || !store.doc) return;
  sheetToken.value += 1;
  sheetTargetId.value = page.id;
  sheetTargetName.value = page.name;
  renameBaseName.value = page.name;
  sheetBase.value = { generationId: store.doc.generationId, revision: store.doc.revision };
  renameDraft.value = page.name;
  sheetError.value = null;
  sheetConflict.value = false;
  conflictInfo.value = null;
  sheetOpen.value = true;
  void nextTick(() => renameInputEl.value?.focus({ preventScroll: true }));
}
function closeSheet(force = false) {
  if (
    !force &&
    sheetOpen.value &&
    renameDraft.value !== renameBaseName.value &&
    !window.confirm(t("pages.discardConfirm"))
  )
    return;
  sheetToken.value += 1;
  sheetOpen.value = false;
  conflictInfo.value = null;
  void nextTick(() => editButtonEl.value?.focus({ preventScroll: true }));
}
onBeforeRouteLeave(() => {
  if (!ctx.authorized.value) return true;
  if (
    sheetOpen.value &&
    renameDraft.value !== renameBaseName.value &&
    !window.confirm(t("pages.discardConfirm"))
  )
    return false;
  return true;
});
async function rereadSheet() {
  const id = sheetTargetId.value;
  if (!id) return;
  const fresh = await fetchFreshDoc(ctx.panelFetch);
  if (!fresh || !ctx.isCurrentSession()) {
    sheetError.value = t("errors.rereadFailed");
    return;
  }
  const freshPage = fresh.configuration.pages.find((p) => p.id === id);
  if (!freshPage) {
    sheetError.value = t("pages.targetGone");
    return;
  }
  const { merged, conflicts } = threeWayMerge(
    { name: renameBaseName.value },
    { name: freshPage.name },
    { name: renameDraft.value.trim() },
  );
  conflictInfo.value = { fresh, mergedName: merged.name, conflicts };
  sheetError.value = null;
}
async function applyConflict() {
  const info = conflictInfo.value;
  const id = sheetTargetId.value;
  if (!info || !id) return;
  const freshPage = info.fresh.configuration.pages.find((p) => p.id === id);
  if (!freshPage) {
    sheetError.value = t("pages.targetGone");
    return;
  }
  store.adoptDoc(info.fresh);
  sheetBase.value = { generationId: info.fresh.generationId, revision: info.fresh.revision };
  sheetTargetName.value = freshPage.name;
  renameBaseName.value = freshPage.name;
  renameDraft.value = info.mergedName;
  conflictInfo.value = null;
  sheetConflict.value = false;
  if (info.mergedName === freshPage.name) {
    closeSheet(true);
    return;
  }
  const name = info.mergedName;
  const ok = await sheetSave((draft) => {
    const p = draft.pages.find((x) => x.id === id);
    if (p) p.name = name;
  });
  if (ok) closeSheet(true);
}
function discardConflict() {
  const info = conflictInfo.value;
  const id = sheetTargetId.value;
  if (!info || !id) return;
  const freshPage = info.fresh.configuration.pages.find((p) => p.id === id);
  store.adoptDoc(info.fresh);
  conflictInfo.value = null;
  sheetConflict.value = false;
  sheetError.value = null;
  if (freshPage) {
    sheetBase.value = { generationId: info.fresh.generationId, revision: info.fresh.revision };
    sheetTargetName.value = freshPage.name;
    renameBaseName.value = freshPage.name;
    renameDraft.value = freshPage.name;
  }
  closeSheet(true);
}
async function sheetSave(mutate: (draft: MiroliConfiguration) => void): Promise<boolean> {
  sheetError.value = null;
  sheetConflict.value = false;
  if (targetGone.value || !targetPage.value) {
    sheetError.value = t("pages.targetGone");
    return false;
  }
  const outcome = await store.save(ctx.panelFetch, mutate, ctx.isCurrentSession, sheetBase.value);
  if (outcome === "saved") return true;
  sheetConflict.value = outcome === "conflict";
  sheetError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  return false;
}
async function saveRename() {
  const page = targetPage.value;
  if (!page) return;
  const name = renameDraft.value.trim();
  if (!name || name === page.name) return;
  const id = page.id;
  const ok = await sheetSave((draft) => {
    const p = draft.pages.find((x) => x.id === id);
    if (p) p.name = name;
  });
  if (ok) closeSheet(true);
}
async function duplicateCurrent() {
  const page = targetPage.value;
  if (!page) return;
  if (!isDuplicateSupported(page)) {
    sheetError.value = t("errors.unsupportedDuplicate");
    return;
  }
  const copy = duplicatePage(page, page.name + t("pages.copySuffix"));
  if (await sheetSave((draft) => void draft.pages.push(copy))) closeSheet(true);
}
async function setStartCurrent() {
  const id = sheetTargetId.value;
  if (!id) return;
  if (
    await sheetSave((draft) => {
      draft.activePageId = id;
    })
  )
    closeSheet(true);
}
const isStart = computed(
  () => !!sheetTargetId.value && store.config?.activePageId === sheetTargetId.value,
);
const renameUnchanged = computed(
  () => !targetPage.value || renameDraft.value.trim() === targetPage.value.name,
);
</script>

<template>
  <div class="view">
    <header class="mirror-head">
      <h1 class="device-name">{{ deviceName }}</h1>
      <p class="conn" :data-state="ctx.connectionState.value">
        <span class="conn-dot" aria-hidden="true" />
        {{ statusLabel }}
      </p>
    </header>
    <p v-if="store.stale" class="hint" role="status">{{ t("common.stale") }}</p>
    <p v-if="localError" class="error" role="alert">{{ localError }}</p>
    <p v-if="ctx.isGuest.value" class="hint" data-testid="guest-note">
      {{ t("mirror.guestNote") }}
    </p>

    <div class="mirror-stage">
      <button
        v-if="several"
        type="button"
        class="stage-arrow"
        :aria-label="t('mirror.previous')"
        data-testid="page-prev"
        :disabled="!ctx.commandsEnabled.value || store.switching"
        @click="step('previous')"
      >
        <ChevronLeft :size="28" aria-hidden="true" />
      </button>
      <div
        class="mirror-thumb-wrap"
        data-testid="mirror-thumb"
        @pointerdown="onPointerDown"
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
      >
        <button
          v-if="currentPage && store.config"
          ref="thumbButtonEl"
          type="button"
          class="thumb-main"
          data-testid="mirror-thumb-button"
          :aria-label="t('mirror.expand')"
          @click="onThumbClick"
        >
          <PageThumbnail :page="currentPage" :config="store.config" :now-ms="ctx.nowTick.value" />
        </button>
        <div v-else class="mirror-no-thumb">
          <span class="mirror-no-thumb-name">{{ currentName }}</span>
        </div>
        <button
          v-if="currentPage && store.config"
          type="button"
          class="expand-btn"
          :aria-label="t('mirror.expand')"
          data-testid="preview-open"
          @click.stop="openPreview"
        >
          <Maximize2 :size="20" aria-hidden="true" />
        </button>
      </div>
      <button
        v-if="several"
        type="button"
        class="stage-arrow"
        :aria-label="t('mirror.next')"
        data-testid="page-next"
        :disabled="!ctx.commandsEnabled.value || store.switching"
        @click="step('next')"
      >
        <ChevronRight :size="28" aria-hidden="true" />
      </button>
    </div>

    <h2 class="current-name">{{ currentName }}</h2>
    <p v-if="several" class="position">{{ position }}</p>

    <button
      v-if="canEdit"
      ref="editButtonEl"
      type="button"
      class="primary wide"
      data-testid="edit-current-page"
      @click="openSheet"
    >
      <Pencil :size="20" aria-hidden="true" /> {{ t("common.edit") }}
    </button>

    <div
      v-if="previewOpen && currentPage && store.config"
      class="preview-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="currentName"
    >
      <button
        ref="previewCloseEl"
        type="button"
        class="preview-close"
        data-testid="preview-close"
        :aria-label="t('common.close')"
        @click="closePreview"
      >
        <X :size="26" aria-hidden="true" />
      </button>
      <div class="preview-body">
        <PageThumbnail :page="currentPage" :config="store.config" :now-ms="ctx.nowTick.value" />
        <p class="preview-note">{{ t("common.previewNote") }}</p>
      </div>
    </div>

    <div v-if="sheetOpen && canEdit" class="sheet-backdrop" @click.self="() => closeSheet()">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('mirror.editPage')">
        <h2>{{ t("mirror.editPage") }}: {{ sheetTargetName }}</h2>
        <p v-if="sheetError" class="error" role="alert">{{ sheetError }}</p>
        <p v-if="targetGone" class="error" role="alert">{{ t("pages.targetGone") }}</p>
        <div v-if="conflictInfo" class="confirm-block" data-testid="mirror-conflict-panel">
          <p>{{ t("pages.conflictTitle") }}</p>
          <p v-for="c in conflictInfo.conflicts" :key="c.path" class="hint">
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
              data-testid="mirror-conflict-apply"
              :disabled="editDisabled"
              @click="applyConflict"
            >
              {{ t("pages.conflictApply") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="mirror-conflict-discard"
              @click="discardConflict"
            >
              {{ t("pages.conflictDiscard") }}
            </button>
          </div>
        </div>
        <label for="current-page-name">{{ t("pages.nameLabel") }}</label>
        <input
          id="current-page-name"
          ref="renameInputEl"
          v-model="renameDraft"
          type="text"
          maxlength="128"
          :disabled="targetGone || store.saving"
        />
        <button
          type="button"
          class="primary"
          data-testid="current-page-rename-save"
          :disabled="editDisabled || targetGone || !renameDraft.trim() || renameUnchanged"
          @click="saveRename"
        >
          {{ t("common.save") }}
        </button>
        <button
          type="button"
          class="secondary"
          data-testid="current-page-duplicate"
          :disabled="editDisabled || targetGone"
          @click="duplicateCurrent"
        >
          {{ t("pages.duplicate") }}
        </button>
        <button
          type="button"
          class="secondary"
          data-testid="current-page-set-start"
          :disabled="editDisabled || targetGone || isStart"
          @click="setStartCurrent"
        >
          {{ t("pages.setStart") }}
        </button>
        <button
          v-if="sheetConflict"
          type="button"
          class="secondary"
          data-testid="current-page-reread"
          @click="rereadSheet"
        >
          {{ t("pages.reread") }}
        </button>
        <button type="button" class="secondary" @click="() => closeSheet()">
          {{ t("common.cancel") }}
        </button>
      </section>
    </div>
  </div>
</template>
