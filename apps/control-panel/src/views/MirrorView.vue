<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, Maximize2, Pencil, X } from "lucide-vue-next";
import { panelContextKey } from "../context.js";
import { usePanelStore } from "../stores/panel.js";
import PageThumbnail from "../components/PageThumbnail.vue";
import { duplicatePage } from "../lib/pageOps.js";
import { isDuplicateSupported, outcomeMessageKey } from "../lib/saveErrors.js";

const ctx = inject(panelContextKey)!;
const store = usePanelStore();
const { t } = useI18n();

const pages = computed(() => store.config?.pages ?? []);
const pageViewPages = computed(() => store.pageView?.pages ?? []);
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
const several = computed(() => (pages.value.length || pageViewPages.value.length) > 1);
const canEdit = computed(() => (ctx.isOwner.value || ctx.isPanel.value) && store.config !== null);

const statusLabel = computed(() => {
  if (ctx.connectionState.value === "connected")
    return ctx.accessCheckPending.value ? t("common.checkingAccess") : t("common.connected");
  if (ctx.connectionState.value === "disconnected") return t("common.disconnected");
  return t("common.connecting");
});

async function step(kind: "next" | "previous" | "select", pageId?: string) {
  if (!ctx.commandsEnabled.value || store.switching) return;
  const outcome = await store.switchPage(ctx.panelFetch, kind, pageId, ctx.isCurrentSession);
  if (outcome === "forbidden") localError.value = t("errors.forbidden");
  else if (outcome === "uncertain") localError.value = t("errors.uncertain");
}

// Swipe: one gesture = one command; vertical scroll wins.
let startX = 0;
let startY = 0;
let swiped = false;
function onPointerDown(e: { clientX: number; clientY: number }) {
  startX = e.clientX;
  startY = e.clientY;
  swiped = false;
}
function onPointerUp(e: { clientX: number; clientY: number }) {
  if (swiped) return;
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) {
    swiped = true;
    void step(dx < 0 ? "next" : "previous");
  }
}

// Fullscreen preview inside the panel
const previewOpen = ref(false);
const previewReturn = ref<HTMLElement | null>(null);
function openPreview(e: Event) {
  previewReturn.value = e.currentTarget as HTMLElement;
  previewOpen.value = true;
}
function closePreview() {
  previewOpen.value = false;
  previewReturn.value?.focus();
}
function onKey(e: { key: string }) {
  if (e.key === "Escape" && previewOpen.value) closePreview();
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));

// Edit sheet for the current page (B: management menu, not the C editor)
const sheetOpen = ref(false);
const renameDraft = ref("");
const sheetError = ref<string | null>(null);
const localError = ref<string | null>(null);
watch(sheetOpen, (open) => {
  if (open) {
    renameDraft.value = currentPage.value?.name ?? "";
    sheetError.value = null;
  }
});
async function saveRename() {
  const page = currentPage.value;
  if (!page) return;
  const name = renameDraft.value.trim();
  if (!name || name === page.name) return;
  sheetError.value = null;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      const p = draft.pages.find((x) => x.id === page.id);
      if (p) p.name = name;
    },
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) sheetError.value = t(key);
  else sheetOpen.value = false;
}
async function duplicateCurrent() {
  const page = currentPage.value;
  if (!page) return;
  if (!isDuplicateSupported(page)) {
    sheetError.value = t("errors.unsupportedDuplicate");
    return;
  }
  const copy = duplicatePage(page, page.name + t("pages.copySuffix"));
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => draft.pages.push(copy),
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) sheetError.value = t(key);
  else sheetOpen.value = false;
}
async function setStartCurrent() {
  const page = currentPage.value;
  if (!page) return;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.activePageId = page.id;
    },
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) sheetError.value = t(key);
  else sheetOpen.value = false;
}
const isStart = computed(
  () => !!currentPage.value && store.config?.activePageId === currentPage.value.id,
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
      >
        <PageThumbnail
          v-if="currentPage && store.config"
          :page="currentPage"
          :config="store.config"
          :now-ms="ctx.nowTick.value"
        />
        <div v-else class="mirror-no-thumb">
          <span class="mirror-no-thumb-name">{{ currentName }}</span>
        </div>
        <button
          v-if="currentPage && store.config"
          type="button"
          class="expand-btn"
          :aria-label="t('mirror.expand')"
          data-testid="preview-open"
          @click="openPreview"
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
      type="button"
      class="primary wide"
      data-testid="edit-current-page"
      @click="sheetOpen = true"
    >
      <Pencil :size="20" aria-hidden="true" /> {{ t("common.edit") }}
    </button>

    <!-- Fullscreen preview -->
    <div
      v-if="previewOpen && currentPage && store.config"
      class="preview-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="currentName"
    >
      <button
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

    <!-- Edit current page sheet -->
    <div v-if="sheetOpen && canEdit" class="sheet-backdrop" @click.self="sheetOpen = false">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('mirror.editPage')">
        <h2>{{ t("mirror.editPage") }}</h2>
        <p v-if="sheetError" class="error" role="alert">{{ sheetError }}</p>
        <label for="current-page-name">{{ t("pages.nameLabel") }}</label>
        <input id="current-page-name" v-model="renameDraft" type="text" maxlength="128" />
        <button
          type="button"
          class="primary"
          data-testid="current-page-rename-save"
          :disabled="
            store.saving || !renameDraft.trim() || renameDraft.trim() === currentPage?.name
          "
          @click="saveRename"
        >
          {{ t("common.save") }}
        </button>
        <button
          type="button"
          class="secondary"
          data-testid="current-page-duplicate"
          :disabled="store.saving"
          @click="duplicateCurrent"
        >
          {{ t("pages.duplicate") }}
        </button>
        <button
          type="button"
          class="secondary"
          data-testid="current-page-set-start"
          :disabled="store.saving || isStart"
          @click="setStartCurrent"
        >
          {{ t("pages.setStart") }}
        </button>
        <button type="button" class="secondary" @click="sheetOpen = false">
          {{ t("common.cancel") }}
        </button>
      </section>
    </div>
  </div>
</template>
