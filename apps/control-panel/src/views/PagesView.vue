<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import { useI18n } from "vue-i18n";
import { Ellipsis, GripVertical, Home, Plus } from "lucide-vue-next";
import type { MiroliConfiguration, PageConfiguration } from "@miroli/shared";
import { panelContextKey } from "../context.js";
import { usePanelStore, type ConfirmedDoc, type ExpectedVersion } from "../stores/panel.js";
import { displayValue, fetchFreshDoc, threeWayMerge, type MergeConflict } from "../lib/merge.js";
import { editAllowed } from "../lib/guard.js";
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
  () =>
    !editAllowed({
      canEditRole: canEdit.value,
      connected: ctx.connectionState.value === "connected",
      accessPending: ctx.accessCheckPending.value,
      saving: store.saving,
      writeBlocked: writeBlocked.value,
    }),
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
const rotConflictInfo = ref<{
  fresh: ConfirmedDoc;
  merged: { enabled: boolean; intervalSeconds: number };
  conflicts: MergeConflict[];
} | null>(null);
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
  rotConflictInfo.value = null;
  rotError.value = null;
}
watch(
  () => store.doc,
  () => initRotation(),
  { immediate: true },
);

async function saveRotation() {
  if (formsDisabled.value) return;
  rotError.value = null;
  rotConflict.value = false;
  rotConflictInfo.value = null;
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
async function rereadRotation() {
  const total = joinSeconds(rotH.value, rotM.value, rotS.value);
  if (total === null) {
    rotError.value = t("errors.invalid");
    return;
  }
  const fresh = await fetchFreshDoc(ctx.panelFetch);
  if (!fresh || !ctx.isCurrentSession()) {
    rotError.value = t("errors.rereadFailed");
    return;
  }
  const { merged, conflicts } = threeWayMerge(
    {
      enabled: rotBaseValues.value.enabled,
      intervalSeconds: joinSeconds(
        rotBaseValues.value.h,
        rotBaseValues.value.m,
        rotBaseValues.value.s,
      ) as number,
    },
    { ...fresh.configuration.pageRotation },
    { enabled: rotEnabled.value, intervalSeconds: total },
  );
  rotConflictInfo.value = { fresh, merged, conflicts };
  rotError.value = null;
}
async function applyRotationConflict() {
  const info = rotConflictInfo.value;
  if (!info || formsDisabled.value) return;
  if (!validInterval(info.merged.intervalSeconds)) {
    rotError.value = t("errors.invalid");
    return;
  }
  store.adoptDoc(info.fresh);
  const submitted = { ...info.merged };
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.pageRotation = { ...submitted };
    },
    ctx.isCurrentSession,
    { generationId: info.fresh.generationId, revision: info.fresh.revision },
  );
  if (outcome === "saved") {
    rotConflictInfo.value = null;
    rotConflict.value = false;
    initRotation(true);
  } else {
    rotConflict.value = outcome === "conflict";
    rotError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  }
}
function discardRotationConflict() {
  const info = rotConflictInfo.value;
  if (!info) return;
  store.adoptDoc(info.fresh);
  rotConflictInfo.value = null;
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
const menuToken = ref(0);
interface MenuSnapshot {
  name: string;
  auto: boolean;
  inherit: boolean;
  h: number;
  m: number;
  s: number;
  interval: number | null;
}
const menuSnapshot = ref<MenuSnapshot | null>(null);
const menuConflictInfo = ref<{
  fresh: ConfirmedDoc;
  merged: { name: string; autoEnabled: boolean; autoInterval: number | null };
  conflicts: MergeConflict[];
} | null>(null);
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
  const snap = menuSnapshot.value;
  if (!snap) return false;
  if (renameDraft.value.trim() !== snap.name) return true;
  if (pageAuto.value !== snap.auto) return true;
  if (pageInherit.value !== snap.inherit) return true;
  if (!pageInherit.value) {
    return joinSeconds(pageH.value, pageM.value, pageS.value) !== snap.interval;
  }
  return false;
});
function snapshotFrom(page: PageConfiguration): MenuSnapshot {
  const interval = page.autoRotation.intervalSeconds;
  const p =
    interval !== null ? splitSeconds(interval) : { h: pageH.value, m: pageM.value, s: pageS.value };
  return {
    name: page.name,
    auto: page.autoRotation.enabled,
    inherit: interval === null,
    h: p.h,
    m: p.m,
    s: p.s,
    interval,
  };
}
function setDraftsFromFlat(v: { name: string; autoEnabled: boolean; autoInterval: number | null }) {
  renameDraft.value = v.name;
  pageAuto.value = v.autoEnabled;
  pageInherit.value = v.autoInterval === null;
  if (v.autoInterval !== null) {
    const p = splitSeconds(v.autoInterval);
    pageH.value = p.h;
    pageM.value = p.m;
    pageS.value = p.s;
  }
}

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
  menuToken.value += 1;
  menuPageId.value = page.id;
  menuBase.value = docVersion();
  menuError.value = null;
  menuConflict.value = false;
  menuConflictInfo.value = null;
  confirmDeletePage.value = false;
  fillMenuFrom(page);
  menuSnapshot.value = snapshotFrom(page);
  void nextTick(() => renameInputEl.value?.focus({ preventScroll: true }));
}
function closeMenu(force = false) {
  if (!force && menuDirty.value && !confirmDiscard()) return;
  menuToken.value += 1;
  menuPageId.value = null;
  menuBase.value = null;
  menuSnapshot.value = null;
  menuConflictInfo.value = null;
  confirmDeletePage.value = false;
  menuConflict.value = false;
  void nextTick(() => menuInvoker.value?.focus({ preventScroll: true }));
}
async function rereadMenu() {
  const id = menuPageId.value;
  const snap = menuSnapshot.value;
  if (!id || !snap) return;
  const fresh = await fetchFreshDoc(ctx.panelFetch);
  if (!fresh || !ctx.isCurrentSession()) {
    menuError.value = t("errors.rereadFailed");
    return;
  }
  const freshPage = fresh.configuration.pages.find((p) => p.id === id);
  if (!freshPage) {
    menuSnapshot.value = null;
    menuError.value = t("pages.targetGone");
    return;
  }
  const oursInterval = pageInherit.value
    ? null
    : joinSeconds(pageH.value, pageM.value, pageS.value);
  if (!pageInherit.value && oursInterval === null) {
    menuError.value = t("errors.invalid");
    return;
  }
  const { merged, conflicts } = threeWayMerge(
    { name: snap.name, autoEnabled: snap.auto, autoInterval: snap.interval },
    {
      name: freshPage.name,
      autoEnabled: freshPage.autoRotation.enabled,
      autoInterval: freshPage.autoRotation.intervalSeconds,
    },
    { name: renameDraft.value.trim(), autoEnabled: pageAuto.value, autoInterval: oursInterval },
  );
  menuConflictInfo.value = { fresh, merged, conflicts };
  menuError.value = null;
}
async function applyMenuConflict() {
  const info = menuConflictInfo.value;
  const id = menuPageId.value;
  if (!info || !id || formsDisabled.value) return;
  const freshPage = info.fresh.configuration.pages.find((p) => p.id === id);
  if (!freshPage) {
    menuError.value = t("pages.targetGone");
    return;
  }
  store.adoptDoc(info.fresh);
  menuBase.value = { generationId: info.fresh.generationId, revision: info.fresh.revision };
  menuSnapshot.value = snapshotFrom(freshPage);
  setDraftsFromFlat(info.merged);
  menuConflictInfo.value = null;
  menuConflict.value = false;
  const merged = { ...info.merged };
  const theirs = {
    name: freshPage.name,
    autoEnabled: freshPage.autoRotation.enabled,
    autoInterval: freshPage.autoRotation.intervalSeconds,
  };
  if (JSON.stringify(merged) === JSON.stringify(theirs)) {
    closeMenu(true);
    return;
  }
  await apply(
    (draft) => {
      const p = draft.pages.find((x) => x.id === id);
      if (p) {
        p.name = merged.name;
        p.autoRotation = { enabled: merged.autoEnabled, intervalSeconds: merged.autoInterval };
      }
    },
    () => {
      if (menuSnapshot.value) {
        menuSnapshot.value = {
          ...menuSnapshot.value,
          name: merged.name,
          auto: merged.autoEnabled,
          inherit: merged.autoInterval === null,
          interval: merged.autoInterval,
        };
      }
    },
  );
}
function discardMenuConflict() {
  const info = menuConflictInfo.value;
  const id = menuPageId.value;
  if (!info || !id) return;
  const freshPage = info.fresh.configuration.pages.find((p) => p.id === id);
  store.adoptDoc(info.fresh);
  menuConflictInfo.value = null;
  menuConflict.value = false;
  menuError.value = null;
  if (freshPage) {
    menuBase.value = { generationId: info.fresh.generationId, revision: info.fresh.revision };
    fillMenuFrom(freshPage);
    menuSnapshot.value = snapshotFrom(freshPage);
  }
  closeMenu(true);
}

async function apply(
  op: (draft: MiroliConfiguration) => void,
  updateSnapshot?: () => void,
): Promise<boolean> {
  if (formsDisabled.value) return false;
  menuError.value = null;
  menuConflict.value = false;
  if (menuTargetGone.value || !menuPage.value) {
    menuError.value = t("pages.targetGone");
    return false;
  }
  const token = menuToken.value;
  const outcome = await store.save(ctx.panelFetch, op, ctx.isCurrentSession, menuBase.value);
  if (outcome === "saved") {
    // A form reopened for another page during the flight is not ours to close.
    if (token !== menuToken.value) return true;
    updateSnapshot?.();
    menuBase.value = docVersion();
    if (!menuDirty.value) closeMenu(true);
    return true;
  }
  if (token === menuToken.value) {
    menuConflict.value = outcome === "conflict";
    menuError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  }
  return false;
}

async function saveRename() {
  const page = menuPage.value;
  const name = renameDraft.value.trim();
  if (!page || !name) return;
  const id = page.id;
  await apply(
    (draft) => {
      const p = draft.pages.find((x) => x.id === id);
      if (p) p.name = name;
    },
    () => {
      if (menuSnapshot.value) menuSnapshot.value = { ...menuSnapshot.value, name };
    },
  );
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
  const inherit = pageInherit.value;
  const submitted = { h: pageH.value, m: pageM.value, s: pageS.value };
  await apply(
    (draft) => {
      const p = draft.pages.find((x) => x.id === id);
      if (p) p.autoRotation = { enabled, intervalSeconds: interval };
    },
    () => {
      if (menuSnapshot.value)
        menuSnapshot.value = {
          ...menuSnapshot.value,
          auto: enabled,
          inherit,
          interval,
          h: submitted.h,
          m: submitted.m,
          s: submitted.s,
        };
    },
  );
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
const addConflict = ref(false);
function openAdd(e?: Event) {
  addInvoker.value = (e?.currentTarget as HTMLElement | undefined) ?? null;
  addName.value = t("pages.newPageName");
  addError.value = null;
  addConflict.value = false;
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
  if (formsDisabled.value) return;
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
  else {
    addConflict.value = outcome === "conflict";
    addError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
  }
}
async function rereadAdd() {
  const fresh = await fetchFreshDoc(ctx.panelFetch);
  if (!fresh || !ctx.isCurrentSession()) {
    addError.value = t("errors.rereadFailed");
    return;
  }
  store.adoptDoc(fresh);
  addBase.value = { generationId: fresh.generationId, revision: fresh.revision };
  addConflict.value = false;
  addError.value = null;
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
        <label>
          {{ t("pages.hours") }}
          <input
            v-model.number="rotH"
            type="number"
            min="0"
            max="24"
            data-testid="rotation-hours"
            :disabled="store.saving"
          />
        </label>
        <label>
          {{ t("pages.minutes") }}
          <input
            v-model.number="rotM"
            type="number"
            min="0"
            max="59"
            data-testid="rotation-minutes"
            :disabled="store.saving"
          />
        </label>
        <label>
          {{ t("pages.seconds") }}
          <input
            v-model.number="rotS"
            type="number"
            min="0"
            max="59"
            data-testid="rotation-seconds"
            :disabled="store.saving"
          />
        </label>
      </div>
      <p v-if="rotEnabled && participating < 2" class="hint">
        {{ t("pages.participatingHint", { count: participating }) }}
      </p>
      <p v-if="rotError" class="error" role="alert">{{ rotError }}</p>
      <div v-if="rotConflictInfo" class="confirm-block" data-testid="rotation-conflict-panel">
        <p>{{ t("pages.conflictTitle") }}</p>
        <p v-for="c in rotConflictInfo.conflicts" :key="c.path" class="hint">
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
            data-testid="rotation-conflict-apply"
            :disabled="formsDisabled"
            @click="applyRotationConflict"
          >
            {{ t("pages.conflictApply") }}
          </button>
          <button
            type="button"
            class="secondary"
            data-testid="rotation-conflict-discard"
            @click="discardRotationConflict"
          >
            {{ t("pages.conflictDiscard") }}
          </button>
        </div>
      </div>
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
          >
            {{ t("pages.onMirror") }}
          </span>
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
        <div v-if="menuConflictInfo" class="confirm-block" data-testid="page-conflict-panel">
          <p>{{ t("pages.conflictTitle") }}</p>
          <p v-for="c in menuConflictInfo.conflicts" :key="c.path" class="hint">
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
              data-testid="page-conflict-apply"
              :disabled="formsDisabled"
              @click="applyMenuConflict"
            >
              {{ t("pages.conflictApply") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="page-conflict-discard"
              @click="discardMenuConflict"
            >
              {{ t("pages.conflictDiscard") }}
            </button>
          </div>
        </div>
        <template v-if="!confirmDeletePage && menuPage">
          <label for="rename-page">{{ t("pages.nameLabel") }}</label>
          <input
            id="rename-page"
            ref="renameInputEl"
            v-model="renameDraft"
            type="text"
            maxlength="128"
            :disabled="store.saving"
          />
          <button
            type="button"
            class="primary"
            data-testid="page-rename-save"
            :disabled="
              formsDisabled ||
              !menuPage ||
              !renameDraft.trim() ||
              renameDraft.trim() === (menuSnapshot?.name ?? menuPage.name)
            "
            @click="saveRename"
          >
            {{ t("common.save") }}
          </button>
          <button
            type="button"
            class="secondary"
            data-testid="page-duplicate"
            :disabled="formsDisabled"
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
            <input
              id="page-auto"
              v-model="pageAuto"
              type="checkbox"
              class="switch"
              :disabled="store.saving"
            />
          </div>
          <div class="row-between">
            <label for="page-inherit">{{ t("pages.inheritInterval") }}</label>
            <input
              id="page-inherit"
              v-model="pageInherit"
              type="checkbox"
              class="switch"
              :disabled="store.saving"
            />
          </div>
          <div v-if="pageAuto && !pageInherit" class="interval-row">
            <label>
              {{ t("pages.hours") }}
              <input
                v-model.number="pageH"
                type="number"
                min="0"
                max="24"
                :disabled="store.saving"
              />
            </label>
            <label>
              {{ t("pages.minutes") }}
              <input
                v-model.number="pageM"
                type="number"
                min="0"
                max="59"
                :disabled="store.saving"
              />
            </label>
            <label>
              {{ t("pages.seconds") }}
              <input
                v-model.number="pageS"
                type="number"
                min="0"
                max="59"
                :disabled="store.saving"
              />
            </label>
          </div>
          <button
            type="button"
            class="secondary"
            data-testid="page-rotation-save"
            :disabled="formsDisabled"
            @click="savePageRotation"
          >
            {{ t("common.save") }}
          </button>
          <div class="button-row">
            <button
              type="button"
              class="secondary"
              data-testid="page-move-up"
              :disabled="formsDisabled"
              @click="moveMenuPage(-1)"
            >
              {{ t("pages.moveUp") }}
            </button>
            <button
              type="button"
              class="secondary"
              data-testid="page-move-down"
              :disabled="formsDisabled"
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
            :disabled="formsDisabled"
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
        <input
          id="new-page-name"
          ref="addInputEl"
          v-model="addName"
          type="text"
          maxlength="128"
          :disabled="store.saving"
        />
        <button
          v-if="addConflict"
          type="button"
          class="secondary"
          data-testid="page-add-reread"
          @click="rereadAdd"
        >
          {{ t("pages.reread") }}
        </button>
        <button
          type="button"
          class="primary"
          data-testid="page-add-save"
          :disabled="formsDisabled || !addName.trim()"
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
