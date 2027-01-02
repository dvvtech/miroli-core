<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Ellipsis, GripVertical, Home, Plus } from "lucide-vue-next";
import type { PageConfiguration } from "@miroli/shared";
import { panelContextKey } from "../context.js";
import { usePanelStore } from "../stores/panel.js";
import PageThumbnail from "../components/PageThumbnail.vue";
import {
  cloneConfig,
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

// ---- Global rotation form (explicit save; confirmed doc untouched until PUT)
const rotEnabled = ref(false);
const rotH = ref(0);
const rotM = ref(0);
const rotS = ref(30);
const rotDirty = ref(false);
const rotError = ref<string | null>(null);
watch(
  () => store.config?.pageRotation,
  (v) => {
    if (!v || rotDirty.value) return;
    rotEnabled.value = v.enabled;
    const p = splitSeconds(v.intervalSeconds);
    rotH.value = p.h;
    rotM.value = p.m;
    rotS.value = p.s;
  },
  { immediate: true },
);
for (const r of [rotEnabled, rotH, rotM, rotS]) watch(r, () => (rotDirty.value = true));

async function saveRotation() {
  rotError.value = null;
  const total = joinSeconds(rotH.value, rotM.value, rotS.value);
  if (total === null || !validInterval(total)) {
    rotError.value = t("errors.invalid");
    return;
  }
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      draft.pageRotation = { enabled: rotEnabled.value, intervalSeconds: total };
    },
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) rotError.value = t(key);
  else rotDirty.value = false;
}

const participating = computed(() => (store.config ? participatingCount(store.config) : 0));

// ---- Page menu sheet state
const menuPageId = ref<string | null>(null);
const menuPage = computed(() => pages.value.find((p) => p.id === menuPageId.value) ?? null);
const renameDraft = ref("");
const menuError = ref<string | null>(null);
const pageAuto = ref(true);
const pageInherit = ref(true);
const pageH = ref(0);
const pageM = ref(0);
const pageS = ref(30);
const confirmDeletePage = ref(false);
const deleteReplacementStart = ref("");
const pages = computed(() => store.config?.pages ?? []);

function openMenu(page: PageConfiguration) {
  menuPageId.value = page.id;
  renameDraft.value = page.name;
  menuError.value = null;
  confirmDeletePage.value = false;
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
function closeMenu() {
  menuPageId.value = null;
  confirmDeletePage.value = false;
}

async function apply(
  op: (draftPages: PageConfiguration[], draft: ReturnType<typeof cloneConfig>) => void,
  extra?: (draft: ReturnType<typeof cloneConfig>) => void,
) {
  menuError.value = null;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      op(draft.pages, draft);
      extra?.(draft);
    },
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) menuError.value = t(key);
  else closeMenu();
  return outcome;
}

async function saveRename() {
  const page = menuPage.value;
  const name = renameDraft.value.trim();
  if (!page || !name) return;
  await apply((list) => {
    const p = list.find((x) => x.id === page.id);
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
  await apply((list) => {
    const p = list.find((x) => x.id === page.id);
    if (p) p.autoRotation = { enabled: pageAuto.value, intervalSeconds: interval };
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
  await apply((list) => list.push(copy));
}
async function setStartMenuPage() {
  const page = menuPage.value;
  if (!page) return;
  await apply(
    () => undefined,
    (draft) => {
      draft.activePageId = page.id;
    },
  );
}
async function moveMenuPage(delta: number) {
  const page = menuPage.value;
  if (!page) return;
  const from = pages.value.findIndex((p) => p.id === page.id);
  const to = from + delta;
  if (to < 0 || to >= pages.value.length) return;
  await apply((list) => {
    const moved = movePage(list, from, to);
    list.splice(0, list.length, ...moved);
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
  await apply(
    (list) => {
      const rest = removePage(list, page.id);
      if (rest) list.splice(0, list.length, ...rest);
    },
    (draft) => {
      if (draft.activePageId === page.id) {
        draft.activePageId =
          remaining.find((p) => p.id === deleteReplacementStart.value)?.id ?? remaining[0]!.id;
      }
    },
  );
}

// ---- Add page sheet
const addOpen = ref(false);
const addName = ref("");
const addError = ref<string | null>(null);
function openAdd() {
  addName.value = t("pages.newPageName");
  addError.value = null;
  addOpen.value = true;
}
async function saveAdd() {
  const name = addName.value.trim();
  if (!name) return;
  const page = newPage(name);
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => draft.pages.push(page),
    ctx.isCurrentSession,
  );
  const key = outcomeMessageKey(outcome);
  if (key) addError.value = t(key);
  else addOpen.value = false;
}

// ---- Select on tap (not from menu/drag)
async function selectPage(page: PageConfiguration) {
  if (draggingId.value) return;
  if (!ctx.commandsEnabled.value || store.switching) return;
  await store.switchPage(ctx.panelFetch, "select", page.id, ctx.isCurrentSession);
}

// ---- Long-press drag reorder (one PUT on release; Esc/cancel aborts)
const draggingId = ref<string | null>(null);
const dragOrder = ref<string[] | null>(null);
let holdTimer: ReturnType<typeof setTimeout> | undefined;
let dragFrom = -1;
function onHandleDown(
  e: { pointerId: number; currentTarget: object | null },
  page: PageConfiguration,
) {
  if (!canEdit.value) return;
  const target = e.currentTarget as HTMLElement;
  target.setPointerCapture?.(e.pointerId);
  dragFrom = pages.value.findIndex((p) => p.id === page.id);
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    draggingId.value = page.id;
    dragOrder.value = pages.value.map((p) => p.id);
  }, 450);
}
function onHandleMove(e: { clientX: number; clientY: number }) {
  if (!draggingId.value) return;
  const el = document
    .elementFromPoint(e.clientX, e.clientY)
    ?.closest<HTMLElement>("[data-page-id]");
  const toId = el?.dataset.pageId;
  if (!toId || !dragOrder.value) return;
  const ids = dragOrder.value.filter((id) => id !== draggingId.value);
  const at = ids.indexOf(toId);
  if (at < 0) return;
  ids.splice(e.clientY < window.innerHeight / 2 ? at : at + 1, 0, draggingId.value);
  dragOrder.value = ids;
}
async function onHandleUp() {
  clearTimeout(holdTimer);
  if (!draggingId.value || !dragOrder.value) {
    draggingId.value = null;
    return;
  }
  const from = dragFrom;
  const to = dragOrder.value.indexOf(draggingId.value);
  const id = draggingId.value;
  draggingId.value = null;
  dragOrder.value = null;
  if (to < 0 || to === from) return;
  const outcome = await store.save(
    ctx.panelFetch,
    (draft) => {
      const moved = movePage(draft.pages, from, to);
      draft.pages.splice(0, draft.pages.length, ...moved);
      void id;
    },
    ctx.isCurrentSession,
  );
  if (outcome !== "saved") menuError.value = t(outcomeMessageKey(outcome) ?? "errors.generic");
}
function onHandleCancel() {
  clearTimeout(holdTimer);
  draggingId.value = null;
  dragOrder.value = null;
}
const displayPages = computed<PageConfiguration[]>(() => {
  if (!dragOrder.value) return pages.value;
  const byId = new Map(pages.value.map((p) => [p.id, p]));
  return dragOrder.value.map((id) => byId.get(id)).filter((p): p is PageConfiguration => !!p);
});
function onKey(e: { key: string }) {
  if (e.key === "Escape") {
    onHandleCancel();
    if (menuPageId.value) closeMenu();
    addOpen.value = false;
  }
}
watch(menuPageId, (v) => {
  if (v) window.addEventListener("keydown", onKey);
  else window.removeEventListener("keydown", onKey);
});
</script>

<template>
  <div class="view">
    <h1 class="view-title">{{ t("pages.title") }}</h1>
    <p v-if="store.stale" class="hint" role="status">{{ t("common.stale") }}</p>
    <p v-if="menuError && !menuPageId" class="error" role="alert">{{ menuError }}</p>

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
      <div class="interval-row" :class="{ disabled: !rotEnabled }">
        <span>{{ t("pages.interval") }}</span>
        <label
          >{{ t("pages.hours")
          }}<input
            v-model.number="rotH"
            type="number"
            min="0"
            max="23"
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
        type="button"
        class="secondary"
        data-testid="rotation-save"
        :disabled="store.saving || !rotDirty"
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
            @click="openMenu(page)"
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
            @pointercancel="onHandleCancel"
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
      @click="openAdd"
    >
      <Plus :size="22" aria-hidden="true" /> {{ t("pages.add") }}
    </button>

    <!-- Page menu sheet -->
    <div v-if="menuPageId && menuPage && canEdit" class="sheet-backdrop" @click.self="closeMenu">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('pages.menu')">
        <h2>{{ menuPage.name }}</h2>
        <p v-if="menuError" class="error" role="alert">{{ menuError }}</p>
        <template v-if="!confirmDeletePage">
          <label for="rename-page">{{ t("pages.nameLabel") }}</label>
          <input id="rename-page" v-model="renameDraft" type="text" maxlength="128" />
          <button
            type="button"
            class="primary"
            data-testid="page-rename-save"
            :disabled="store.saving || !renameDraft.trim() || renameDraft.trim() === menuPage.name"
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
            :disabled="store.saving || store.config?.activePageId === menuPage.id"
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
          <div v-if="!pageInherit" class="interval-row">
            <label
              >{{ t("pages.hours") }}<input v-model.number="pageH" type="number" min="0" max="23"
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
          <button type="button" class="secondary" @click="closeMenu">
            {{ t("common.cancel") }}
          </button>
        </template>
        <template v-else>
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
              :disabled="store.saving || pages.length <= 1"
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
    <div v-if="addOpen && canEdit" class="sheet-backdrop" @click.self="addOpen = false">
      <section class="sheet" role="dialog" aria-modal="true" :aria-label="t('pages.add')">
        <h2>{{ t("pages.add") }}</h2>
        <p v-if="addError" class="error" role="alert">{{ addError }}</p>
        <label for="new-page-name">{{ t("pages.nameLabel") }}</label>
        <input id="new-page-name" v-model="addName" type="text" maxlength="128" />
        <button
          type="button"
          class="primary"
          data-testid="page-add-save"
          :disabled="store.saving || !addName.trim()"
          @click="saveAdd"
        >
          {{ t("common.save") }}
        </button>
        <button type="button" class="secondary" @click="addOpen = false">
          {{ t("common.cancel") }}
        </button>
      </section>
    </div>
  </div>
</template>
