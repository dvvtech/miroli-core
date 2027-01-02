<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import { useI18n } from "vue-i18n";
import { Ellipsis, GripVertical, Home, Plus } from "lucide-vue-next";
import type { MiroliConfiguration, PageConfiguration } from "@miroli/shared";
import { panelContextKey } from "../context.js";
import { usePanelStore, type ExpectedVersion } from "../stores/panel.js";
import PageThumbnail from "../components/PageThumbnail.vue";
import {
  duplicatePage,
  joinSeconds,
  movePage,
  newPage,
  participatingCount,
  removePage,
  splitSeconds,
  validInterval,
} from "../lib/pageOps.js";
import { isDuplicateSupported, outcomeMessageKey } from "../lib/saveErrors.js";

const ctx = inject(panelContextKey)!;
const store = usePanelStore();
const { t } = useI18n();
const canEdit = computed(() => (ctx.isOwner.value || ctx.isPanel.value) && store.config !== null);
const writeBlocked = computed(() => (ctx.readyStatus.value?.writeObstacles.length ?? 0) > 0);
const formsDisabled = computed(
  () => store.saving || !ctx.commandsEnabled.value || writeBlocked.value,
);
function docVersion(): ExpectedVersion | null {
  return store.doc ? { generationId: store.doc.generationId, revision: store.doc.revision } : null;
}
function confirmDiscard(): boolean {
  return window.confirm(t("pages.discardConfirm"));
}

// ---- Global rotation form: base values + pinned version, explicit save.
const rotEnabled = ref(false);
const rotH = ref(0);
const rotM = ref(0);
const rotS = ref(30);
const rotBaseValues = ref({ enabled: false, h: 0, m: 0, s: 30 });
const rotBaseVersion = ref<ExpectedVersion | null>(null);
const rotError = ref<string | null>(null);
const rotConflict = ref(false);
const rotDirty = computed(
  () =>
    rotEnabled.value !== rotBaseValues.value.enabled ||
    rotH.value !== rotBaseValues.value.h ||
    rotM.value !== rotBaseValues.value.m ||
    rotS.value !== rotBaseValues.value.s,
);
function initRotation(force = false) {
  const cfg = store.config;
  if (!cfg) return;
  if (!force && rotDirty.value) return;
  const p = splitSeconds(cfg.pageRotation.intervalSeconds);
  rotEnabled.value = cfg.pageRotation.enabled;
  rotH.value = p.h;
  rotM.value = p.m;
  rotS.value = p.s;
  rotBaseValues.value = { enabled: cfg.pageRotation.enabled, h: p.h, m: p.m, s: p.s };
  rotBaseVersion.value = docVersion();
  rotConflict.value = false;
  rotError.value = null;
}
watch(
  () => store.doc,
  () => initRotation(),
  { immediate: true },
);

async function saveRotation() {
  rotError.value = null;
  rotConflict.value = false;
  const total = joinSeconds(rotH.value, rotM.value, rotS.value);
  if (total === null || !validInterval(total)) {
    rotError.value = t("errors.invalid");
    return;
  }
  const submitted = { enabled: rotEnabled.value, interval: total };
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.pageRotation = { enabled: submitted.enabled, intervalSeconds: submitted.interval };
    },
    ctx.isCurrentSession,
    rotBaseVersion.value,
  );
  if (outcome === "saved") {
    const stillSame =
      rotEnabled.value === submitted.enabled &&
      joinSeconds(rotH.value, rotM.value, rotS.value) === submitted.interval;
    const p = splitSeconds(submitted.interval);
    rotBaseValues.value = { enabled: submitted.enabled, h: p.h, m: p.m, s: p.s };
    rotBaseVersion.value = docVersion();
    if (stillSame) initRotation(true);
  } else {
    rotConflict.value = outcome === "conflict";
    rotError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  }
}
function rereadRotation() {
  initRotation(true);
}

const participating = computed(() => (store.config ? participatingCount(store.config) : 0));
const pages = computed(() => store.config?.pages ?? []);
const pageError = ref<string | null>(null);

// ---- Page menu sheet (pinned target id + base version at open)
const menuPageId = ref<string | null>(null);
const menuBase = ref<ExpectedVersion | null>(null);
const menuPage = computed(() => pages.value.find((p) => p.id === menuPageId.value) ?? null);
const menuTargetGone = computed(
  () => menuPageId.value !== null && menuPage.value === null && store.config !== null,
);
const renameDraft = ref("");
const menuError = ref<string | null>(null);
const menuConflict = ref(false);
const pageAuto = ref(true);
const pageInherit = ref(true);
const pageH = ref(0);
const pageM = ref(0);
const pageS = ref(30);
const confirmDeletePage = ref(false);
const deleteReplacementStart = ref("");
const menuInvoker = ref<HTMLElement | null>(null);
const renameInputEl = ref<HTMLElement | null>(null);
const addInvoker = ref<HTMLElement | null>(null);
const addInputEl = ref<HTMLElement | null>(null);

const menuDirty = computed(() => {
  const page = menuPage.value;
  if (!page) return false;
  if (renameDraft.value.trim() !== page.name) return true;
  if (pageAuto.value !== page.autoRotation.enabled) return true;
  if (pageInherit.value !== (page.autoRotation.intervalSeconds === null)) return true;
  if (!pageInherit.value && page.autoRotation.intervalSeconds !== null) {
    return joinSeconds(pageH.value, pageM.value, pageS.value) !== page.autoRotation.intervalSeconds;
  }
  return false;
});

function fillMenuFrom(page: PageConfiguration) {
  renameDraft.value = page.name;
  pageAuto.value = page.autoRotation.enabled;
  pageInherit.value = page.autoRotation.intervalSeconds === null;
  if (page.autoRotation.intervalSeconds !== null) {
    const p = splitSeconds(page.autoRotation.intervalSeconds);
    pageH.value = p.h;
    pageM.value = p.m;
    pageS.value = p.s;
  }
  deleteReplacementStart.value = pages.value.find((p) => p.id !== page.id)?.id ?? "";
}
function openMenu(page: PageConfiguration, e?: Event) {
  menuInvoker.value =
    (e?.currentTarget as HTMLElement | undefined) ?? (document.activeElement as HTMLElement | null);
  menuPageId.value = page.id;
  menuBase.value = docVersion();
  menuError.value = null;
  menuConflict.value = false;
  confirmDeletePage.value = false;
  fillMenuFrom(page);
  void nextTick(() => renameInputEl.value?.focus({ preventScroll: true }));
}
function closeMenu(force = false) {
  if (!force && menuDirty.value && !confirmDiscard()) return;
  menuPageId.value = null;
  menuBase.value = null;
  confirmDeletePage.value = false;
  menuConflict.value = false;
  void nextTick(() => menuInvoker.value?.focus({ preventScroll: true }));
}
function rereadMenu() {
  const page = menuPage.value;
  if (!page) {
    menuError.value = t("pages.targetGone");
    menuConflict.value = true;
    return;
  }
  menuBase.value = docVersion();
  fillMenuFrom(page);
  menuError.value = null;
  menuConflict.value = false;
  confirmDeletePage.value = false;
}

async function apply(op: (draft: MiroliConfiguration) => void): Promise<boolean> {
  menuError.value = null;
  menuConflict.value = false;
  if (menuTargetGone.value || !menuPage.value) {
    menuError.value = t("pages.targetGone");
    return false;
  }
  const outcome = await store.save(ctx.panelFetch, op, ctx.isCurrentSession, menuBase.value);
  if (outcome === "saved") {
    closeMenu(true);
    return true;
  }
  menuConflict.value = outcome === "conflict";
  menuError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  return false;
}

async function saveRename() {
  const page = menuPage.value;
  const name = renameDraft.value.trim();
  if (!page || !name) return;
  const id = page.id;
  await apply((draft) => {
    const p = draft.pages.find((x) => x.id === id);
    if (p) p.name = name;
  });
}
async function savePageRotation() {
  const page = menuPage.value;
  if (!page) return;
  let interval: number | null = null;
  if (!pageInherit.value) {
    const total = joinSeconds(pageH.value, pageM.value, pageS.value);
    if (total === null || !validInterval(total)) {
      menuError.value = t("errors.invalid");
      return;
    }
    interval = total;
  }
  const id = page.id;
  const enabled = pageAuto.value;
  await apply((draft) => {
    const p = draft.pages.find((x) => x.id === id);
    if (p) p.autoRotation = { enabled, intervalSeconds: interval };
  });
}
async function duplicateMenuPage() {
  const page = menuPage.value;
  if (!page) return;
  if (!isDuplicateSupported(page)) {
    menuError.value = t("errors.unsupportedDuplicate");
    return;
  }
  const copy = duplicatePage(page, page.name + t("pages.copySuffix"));
  await apply((draft) => void draft.pages.push(copy));
}
async function setStartMenuPage() {
  const id = menuPageId.value;
  if (!id) return;
  await apply((draft) => {
    draft.activePageId = id;
  });
}
async function moveMenuPage(delta: number) {
  const id = menuPageId.value;
  if (!id) return;
  const from = pages.value.findIndex((p) => p.id === id);
  const to = from + delta;
  if (to < 0 || to >= pages.value.length) return;
  await apply((draft) => {
    const at = draft.pages.findIndex((p) => p.id === id);
    const moved = movePage(draft.pages, at, at + delta);
    draft.pages.splice(0, draft.pages.length, ...moved);
  });
}
async function deleteMenuPage() {
  const page = menuPage.value;
  if (!page) return;
  const remaining = removePage(pages.value, page.id);
  if (!remaining) {
    menuError.value = t("pages.deleteLast");
    return;
  }
  const id = page.id;
  await apply((draft) => {
    const rest = removePage(draft.pages, id);
    if (rest) draft.pages.splice(0, draft.pages.length, ...rest);
    if (draft.activePageId === id) {
      draft.activePageId =
        remaining.find((p) => p.id === deleteReplacementStart.value)?.id ?? remaining[0]!.id;
    }
  });
}

// ---- Add page sheet
const addOpen = ref(false);
const addBase = ref<ExpectedVersion | null>(null);
const addName = ref("");
const addError = ref<string | null>(null);
function openAdd(e?: Event) {
  addInvoker.value = (e?.currentTarget as HTMLElement | undefined) ?? null;
  addName.value = t("pages.newPageName");
  addError.value = null;
  addBase.value = docVersion();
  addOpen.value = true;
  void nextTick(() => addInputEl.value?.focus({ preventScroll: true }));
}
function closeAdd(force = false) {
  if (
    !force &&
    addOpen.value &&
    addName.value.trim() !== "" &&
    addName.value.trim() !== t("pages.newPageName") &&
    !confirmDiscard()
  )
    return;
  addOpen.value = false;
  void nextTick(() => addInvoker.value?.focus({ preventScroll: true }));
}
async function saveAdd() {
  const name = addName.value.trim();
  if (!name) return;
  const page = newPage(name);
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => void draft.pages.push(page),
    ctx.isCurrentSession,
    addBase.value,
  );
  if (outcome === "saved") closeAdd(true);
  else addError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
}

// ---- Select on tap (not from menu/drag); surface every failure.
async function selectPage(page: { id: string }) {
  if (draggingId.value) return;
  if (!ctx.commandsEnabled.value || store.switching) return;
  pageError.value = null;
  const outcome = await store.switchPage(ctx.panelFetch, "select", page.id, ctx.isCurrentSession);
  const key = outcomeMessageKey(outcome);
  if (key) pageError.value = t(key);
}

// ---- Long-press drag reorder: one PUT on release, ids pinned, midpoint of
// the target card decides before/after (works in two columns and scrolled).
const draggingId = ref<string | null>(null);
const dragOrder = ref<string[] | null>(null);
const dragBase = ref<ExpectedVersion | null>(null);
let holdTimer: ReturnType<typeof setTimeout> | undefined;

function clearDragTimer() {
  if (holdTimer !== undefined) clearTimeout(holdTimer);
  holdTimer = undefined;
}
function cancelDrag() {
  clearDragTimer();
  draggingId.value = null;
  dragOrder.value = null;
  dragBase.value = null;
}
function onHandleDown(
  e: { pointerId: number; currentTarget: object | null },
  page: PageConfiguration,
) {
  if (!canEdit.value || formsDisabled.value) return;
  const target = e.currentTarget as HTMLElement;
  target.setPointerCapture?.(e.pointerId);
  dragBase.value = docVersion();
  clearDragTimer();
  holdTimer = setTimeout(() => {
    draggingId.value = page.id;
    dragOrder.value = pages.value.map((p) => p.id);
  }, 450);
}
function onHandleMove(e: { clientX: number; clientY: number }) {
  if (!draggingId.value || !dragOrder.value) return;
  const el = document
    .elementFromPoint(e.clientX, e.clientY)
    ?.closest<HTMLElement>("[data-page-id]");
  const toId = el?.dataset.pageId;
  if (!toId || toId === draggingId.value) return;
  const draggedEl = document.querySelector<HTMLElement>(`[data-page-id="${draggingId.value}"]`);
  const rect = el!.getBoundingClientRect();
  const sameRow = draggedEl
    ? Math.abs(draggedEl.getBoundingClientRect().top - rect.top) < 4
    : false;
  const after = sameRow
    ? e.clientX > rect.left + rect.width / 2
    : e.clientY > rect.top + rect.height / 2;
  const ids = dragOrder.value.filter((id) => id !== draggingId.value);
  const at = ids.indexOf(toId);
  if (at < 0) return;
  ids.splice(after ? at + 1 : at, 0, draggingId.value);
  dragOrder.value = ids;
}
async function onHandleUp() {
  clearDragTimer();
  if (!draggingId.value || !dragOrder.value) {
    return;
  }
  const id = draggingId.value;
  const order = dragOrder.value;
  const base = dragBase.value;
  cancelDrag();
  const current = pages.value.map((p) => p.id);
  const from = current.indexOf(id);
  const to = order.indexOf(id);
  if (from < 0 || to < 0 || from === to) return;
  pageError.value = null;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      const at = draft.pages.findIndex((p) => p.id === id);
      const moved = movePage(draft.pages, at, to);
      draft.pages.splice(0, draft.pages.length, ...moved);
    },
    ctx.isCurrentSession,
    base,
  );
  if (outcome !== "saved") pageError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
}
function onWindowBlur() {
  cancelDrag();
}
function onKey(e: { key: string }) {
  if (e.key !== "Escape") return;
  if (draggingId.value || holdTimer !== undefined) {
    cancelDrag();
    return;
  }
  if (addOpen.value) closeAdd();
  else if (menuPageId.value) closeMenu();
}
onMounted(() => {
  window.addEventListener("keydown", onKey);
  window.addEventListener("blur", onWindowBlur);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("blur", onWindowBlur);
  cancelDrag();
});
onBeforeRouteLeave(() => {
  if (!ctx.authorized.value) return true;
  const dirty = rotDirty.value || (menuPageId.value !== null && menuDirty.value) || addOpen.value;
  if (dirty && !confirmDiscard()) return false;
  return true;
});
const displayPages = computed<PageConfiguration[]>(() => {
  if (!dragOrder.value) return pages.value;
  const byId = new Map(pages.value.map((p) => [p.id, p]));
  return dragOrder.value.map((id) => byId.get(id)).filter((p): p is PageConfiguration => !!p);
});
</script>

<template>
  <div class="view">
    <h1 class="view-title">{{ t("pages.title") }}</h1>
    <p v-if="store.stale" class="hint" role="status">{{ t("common.stale") }}</p>
    <p v-if="menuError && !menuPageId" class="error" role="alert">{{ menuError }}</p>
    <p v-if="pageError" class="error" role="alert">{{ pageError }}</p>

    <section v-if="canEdit" class="rotation-block card-like">
      <div class="row-between">
        <label for="rotation-toggle">{{ t("pages.autoRotation") }}</label>
        <input
          id="rotation-toggle"
          v-model="rotEnabled"
          type="checkbox"
          class="switch"
          data-testid="rotation-enabled"
        />
      </div>
      <div v-if="rotEnabled" class="interval-row">
        <span>{{ t("pages.interval") }}</span>
        <label
          >{{ t("pages.hours")
          }}<input
            v-model.number="rotH"
            type="number"
            min="0"
            max="24"
            data-testid="rotation-hours"
        /></label>
        <label
          >{{ t("pages.minutes")
          }}<input
            v-model.number="rotM"
            type="number"
            min="0"
            max="59"
            data-testid="rotation-minutes"
        /></label>
        <label
          >{{ t("pages.seconds")
          }}<input
            v-model.number="rotS"
            type="number"
            min="0"
            max="59"
            data-testid="rotation-seconds"
        /></label>
      </div>
      <p v-if="rotEnabled && participating < 2" class="hint">
        {{ t("pages.participatingHint", { count: participating }) }}
      </p>
      <p v-if="rotError" class="error" role="alert">{{ rotError }}</p>
      <button
        v-if="rotConflict"
        type="button"
        class="secondary"
        data-testid="rotation-reread"
        @click="rereadRotation"
      >
        {{ t("pages.reread") }}
      </button>
      <button
        type="button"
        class="secondary"
        data-testid="rotation-save"
        :disabled="formsDisabled || !rotDirty"
        @click="saveRotation"
      >
        {{ t("common.save") }}
      </button>
    </section>

    <p v-if="canEdit" class="hint">{{ t("pages.dragHint") }}</p>

    <div class="pages-grid">
      <article
        v-for="page in displayPages"
        :key="page.id"
        class="page-card"
        :data-page-id="page.id"
        :class="{ 'is-current': page.id === store.currentPageId, dragging: draggingId === page.id }"
      >
        <div class="page-thumb-box">
          <button
            type="button"
            class="page-thumb-btn"
            :data-testid="`page-open-${page.id}`"
            :aria-label="page.name"
            @click="selectPage(page)"
          >
            <PageThumbnail
              v-if="store.config"
              :page="page"
              :config="store.config"
              :now-ms="ctx.nowTick.value"
            />
            <span v-else class="page-name-only">{{ page.name }}</span>
          </button>
          <span
            v-if="page.id === store.currentPageId"
            class="badge-on-mirror"
            data-testid="page-on-mirror"
            >{{ t("pages.onMirror") }}</span
          >
        </div>
        <div class="page-meta">
          <span class="page-name">
            <Home
              v-if="store.config?.activePageId === page.id"
              :size="18"
              :aria-label="t('pages.isStart')"
            />
            {{ page.name }}
          </span>
          <button
            v-if="canEdit"
            type="button"
            class="icon-btn"
            :data-testid="`page-menu-${page.id}`"
            :aria-label="`${t('pages.menu')}: ${page.name}`"
            @click="openMenu(page, $event)"
          >
            <Ellipsis :size="22" aria-hidden="true" />
          </button>
          <button
            v-if="canEdit"
            type="button"
            class="icon-btn drag-handle"
            :data-testid="`page-drag-${page.id}`"
            :aria-label="t('pages.dragHint')"
            @pointerdown="onHandleDown($event, page)"
            @pointermove="onHandleMove"
            @pointerup="onHandleUp"
            @pointercancel="cancelDrag"
            @lostpointercapture="cancelDrag"
          >
            <GripVertical :size="20" aria-hidden="true" />
          </button>
        </div>
      </article>

      <!-- Guest: names only, no document, no thumbnails -->
      <template v-if="ctx.isGuest.value">
        <article v-for="p in store.pageView?.pages ?? []" :key="p.id" class="page-card guest-card">
          <button
            type="button"
            class="guest-page-btn"
            :data-testid="`guest-page-${p.id}`"
            @click="selectPage(p as PageConfiguration)"
          >
            <span class="page-name">{{ p.name }}</span>
            <span v-if="p.id === store.currentPageId" class="badge-on-mirror static">{{
              t("pages.onMirror")
            }}</span>
          </button>
        </article>
      </template>
    </div>

    <button
      v-if="canEdit"
      type="button"
      class="primary wide"
      data-testid="page-add"
      @click="openAdd($event)"
    >
      <Plus :size="22" aria-hidden="true" /> {{ t("pages.add") }}
    </button>

    <!-- Page menu sheet -->
    <div v-if="menuPageId && canEdit" class="sheet-backdrop" @click.self="() => closeMenu()">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('pages.menu')">
        <h2>{{ menuPage?.name ?? t("pages.targetGone") }}</h2>
        <p v-if="menuError" class="error" role="alert">{{ menuError }}</p>
        <p v-if="menuTargetGone" class="error" role="alert">{{ t("pages.targetGone") }}</p>
        <button
          v-if="menuConflict"
          type="button"
          class="secondary"
          data-testid="page-menu-reread"
          @click="rereadMenu"
        >
          {{ t("pages.reread") }}
        </button>
        <template v-if="!confirmDeletePage && menuPage">
          <label for="rename-page">{{ t("pages.nameLabel") }}</label>
          <input
            id="rename-page"
            ref="renameInputEl"
            v-model="renameDraft"
            type="text"
            maxlength="128"
          />
          <button
            type="button"
            class="primary"
            data-testid="page-rename-save"
            :disabled="
              formsDisabled ||
              !menuPage ||
              !renameDraft.trim() ||
              renameDraft.trim() === menuPage.name
            "
            @click="saveRename"
          >
            {{ t("common.save") }}
          </button>
          <button
            type="button"
            class="secondary"
            data-testid="page-duplicate"
            :disabled="store.saving"
            @click="duplicateMenuPage"
          >
            {{ t("pages.duplicate") }}
          </button>
          <button
            type="button"
            class="secondary"
            data-testid="page-set-start"
            :disabled="formsDisabled || !menuPage || store.config?.activePageId === menuPage.id"
            @click="setStartMenuPage"
          >
            {{ t("pages.setStart") }}
          </button>
          <div class="row-between">
            <label for="page-auto">{{ t("pages.autoOn") }}</label>
            <input id="page-auto" v-model="pageAuto" type="checkbox" class="switch" />
          </div>
          <div class="row-between">
            <label for="page-inherit">{{ t("pages.inheritInterval") }}</label>
            <input id="page-inherit" v-model="pageInherit" type="checkbox" class="switch" />
          </div>
          <div v-if="pageAuto && !pageInherit" class="interval-row">
            <label
              >{{ t("pages.hours") }}<input v-model.number="pageH" type="number" min="0" max="24"
            /></label>
            <label
              >{{ t("pages.minutes") }}<input v-model.number="pageM" type="number" min="0" max="59"
            /></label>
            <label
              >{{ t("pages.seconds") }}<input v-model.number="pageS" type="number" min="0" max="59"
            /></label>
          </div>
          <button
            type="button"
            class="secondary"
            data-testid="page-rotation-save"
            :disabled="store.saving"
            @click="savePageRotation"
          >
            {{ t("common.save") }}
          </button>
          <div class="button-row">
            <button
              type="button"
              class="secondary"
              data-testid="page-move-up"
              :disabled="store.saving"
              @click="moveMenuPage(-1)"
            >
              {{ t("pages.moveUp") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="page-move-down"
              :disabled="store.saving"
              @click="moveMenuPage(1)"
            >
              {{ t("pages.moveDown") }}
            </button>
          </div>
          <button
            v-if="pages.length > 1"
            type="button"
            class="secondary danger"
            data-testid="page-delete"
            :disabled="store.saving"
            @click="confirmDeletePage = true"
          >
            {{ t("pages.delete") }}
          </button>
          <button type="button" class="secondary" @click="() => closeMenu()">
            {{ t("common.cancel") }}
          </button>
        </template>
        <template v-else-if="menuPage">
          <p>{{ t("pages.confirmDelete", { name: menuPage.name }) }}</p>
          <p v-if="pages.length <= 1" class="error">{{ t("pages.deleteLast") }}</p>
          <p v-if="store.config?.activePageId === menuPage.id" class="hint">
            {{ t("pages.deleteStartHint") }}
          </p>
          <p v-if="store.currentPageId === menuPage.id" class="hint">
            {{ t("pages.deleteCurrentHint") }}
          </p>
          <label v-if="store.config?.activePageId === menuPage.id" for="delete-start">
            {{ t("pages.setStart") }}
          </label>
          <select
            v-if="store.config?.activePageId === menuPage.id"
            id="delete-start"
            v-model="deleteReplacementStart"
            data-testid="page-delete-start"
          >
            <option
              v-for="p in pages.filter((x) => x.id !== menuPage!.id)"
              :key="p.id"
              :value="p.id"
            >
              {{ p.name }}
            </option>
          </select>
          <div class="button-row">
            <button
              type="button"
              class="danger"
              data-testid="page-delete-confirm"
              :disabled="formsDisabled || pages.length <= 1"
              @click="deleteMenuPage"
            >
              {{ t("pages.delete") }}
            </button>
            <button type="button" class="secondary" @click="confirmDeletePage = false">
              {{ t("common.cancel") }}
            </button>
          </div>
        </template>
      </section>
    </div>

    <!-- Add page sheet -->
    <div v-if="addOpen && canEdit" class="sheet-backdrop" @click.self="() => closeAdd()">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('pages.add')">
        <h2>{{ t("pages.add") }}</h2>
        <p v-if="addError" class="error" role="alert">{{ addError }}</p>
        <label for="new-page-name">{{ t("pages.nameLabel") }}</label>
        <input id="new-page-name" ref="addInputEl" v-model="addName" type="text" maxlength="128" />
        <button
          type="button"
          class="primary"
          data-testid="page-add-save"
          :disabled="store.saving || !addName.trim()"
          @click="saveAdd"
        >
          {{ t("common.save") }}
        </button>
        <button type="button" class="secondary" @click="() => closeAdd()">
          {{ t("common.cancel") }}
        </button>
      </section>
    </div>
  </div>
</template>
