<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { MiroliConfiguration, PageConfiguration, WidgetInstance } from "@miroli/shared";
import { asRecord, clockFontStack, clockPreviewText, num, str } from "../lib/clockPreview.js";
import { orientationFor, referenceViewport } from "../lib/pageOps.js";

const props = defineProps<{
  page: PageConfiguration;
  config: MiroliConfiguration;
  nowMs: number;
}>();

const rootEl = ref<HTMLElement | null>(null);
const containerW = ref(0);
let observer: InstanceType<typeof globalThis.ResizeObserver> | undefined;

const viewport = computed(() => referenceViewport(props.config.display.rotation));
const orientation = computed(() => orientationFor(props.config.display.rotation));
const scale = computed(() => (containerW.value > 0 ? containerW.value / viewport.value.width : 0));

onMounted(() => {
  const RO = globalThis.ResizeObserver;
  if (rootEl.value && typeof RO === "function") {
    observer = new RO((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) containerW.value = w;
    });
    observer.observe(rootEl.value);
  }
});
onBeforeUnmount(() => observer?.disconnect());
watch(
  () => props.page.background.color,
  () => undefined,
);

interface Placed {
  widget: WidgetInstance;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

const placed = computed<Placed[]>(() => {
  const list: Placed[] = [];
  for (const widget of props.page.widgets) {
    if (!widget.visible) continue;
    const layout =
      widget.layouts[orientation.value] ?? widget.layouts.landscape ?? widget.layouts.portrait;
    if (!layout) continue;
    list.push({
      widget,
      x: layout.x,
      y: layout.y,
      w: layout.width,
      h: layout.height,
      z: layout.zIndex,
    });
  }
  return list.sort((a, b) => a.z - b.z);
});

function clockView(widget: WidgetInstance) {
  return clockPreviewText(
    props.nowMs,
    widget.settings as Record<string, unknown>,
    props.config.device.language,
    props.config.device.timeZone,
  );
}
const hasClockError = computed(() =>
  placed.value.some((p) => p.widget.type === "miroli.clock" && clockView(p.widget).error),
);
defineExpose({ hasClockError });

function styleOf(widget: WidgetInstance): Record<string, string> {
  const s = widget.style;
  return {
    opacity: String(s.opacity),
    backgroundColor: s.backgroundColor,
    borderRadius: `${s.borderRadius}px`,
    borderWidth: `${s.borderWidth}px`,
    borderColor: s.borderColor,
    borderStyle: s.borderWidth > 0 ? "solid" : "none",
    padding: `${s.padding}px`,
    transform: s.rotation ? `rotate(${s.rotation}deg)` : "",
  };
}
function timeSize(widget: WidgetInstance, h: number): number {
  const pct = num(asRecord(widget.settings).timeFontSize, 100) / 100;
  return Math.max(8, h * 0.52 * pct);
}
function fontFor(widget: WidgetInstance, prefix: string): string {
  return clockFontStack(asRecord(widget.settings)[`${prefix}Font`]);
}
function colorFor(widget: WidgetInstance, key: string, fallback: string): string {
  return str(asRecord(widget.settings)[key], fallback);
}
function alignFor(widget: WidgetInstance, key: string): "left" | "center" | "right" {
  const v = str(asRecord(widget.settings)[key], "center");
  return v === "left" || v === "right" ? v : "center";
}
function vertFor(widget: WidgetInstance): "top" | "center" | "bottom" {
  const v = str(asRecord(widget.settings).verticalAlignment, "center");
  return v === "top" || v === "bottom" ? v : "center";
}
</script>

<template>
  <div
    ref="rootEl"
    class="thumb-root"
    :style="{
      background: page.background.color,
      aspectRatio: `${viewport.width} / ${viewport.height}`,
    }"
    data-testid="page-thumbnail"
  >
    <div
      v-if="scale > 0"
      class="thumb-stage"
      :style="{
        width: `${viewport.width}px`,
        height: `${viewport.height}px`,
        transform: `scale(${scale})`,
      }"
    >
      <div
        v-for="item in placed"
        :key="item.widget.id"
        class="thumb-widget"
        :style="{
          left: `${item.x}px`,
          top: `${item.y}px`,
          width: `${item.w}px`,
          height: `${item.h}px`,
          zIndex: item.z,
          ...styleOf(item.widget),
        }"
      >
        <template v-if="item.widget.type === 'miroli.clock'">
          <div
            class="clock-body"
            :style="{
              alignItems:
                alignFor(item.widget, 'horizontalAlignment') === 'left'
                  ? 'flex-start'
                  : alignFor(item.widget, 'horizontalAlignment') === 'right'
                    ? 'flex-end'
                    : 'center',
              justifyContent:
                vertFor(item.widget) === 'top'
                  ? 'flex-start'
                  : vertFor(item.widget) === 'bottom'
                    ? 'flex-end'
                    : 'center',
            }"
          >
            <div
              class="clock-time"
              :style="{
                fontFamily: fontFor(item.widget, 'time'),
                fontWeight: str(asRecord(item.widget.settings).timeFontWeight, '300'),
                color: colorFor(item.widget, 'timeColor', '#FFFFFF'),
                fontSize: `${timeSize(item.widget, item.h)}px`,
                textAlign: alignFor(item.widget, 'horizontalAlignment'),
              }"
            >
              <template v-if="clockView(item.widget).error">--:--</template>
              <template v-else>
                {{ clockView(item.widget).time
                }}<span
                  v-if="clockView(item.widget).seconds"
                  class="clock-seconds"
                  :style="{
                    color: colorFor(item.widget, 'secondsColor', '#BDBDBD'),
                    fontSize: `${timeSize(item.widget, item.h) * (num(asRecord(item.widget.settings).secondsFontSize, 40) / 100)}px`,
                  }"
                  >:{{ clockView(item.widget).seconds }}</span
                >
              </template>
            </div>
            <div
              v-if="clockView(item.widget).dateLine"
              class="clock-date"
              :style="{
                fontFamily: fontFor(item.widget, 'date'),
                fontWeight: str(asRecord(item.widget.settings).dateFontWeight, '400'),
                color: colorFor(item.widget, 'dateColor', '#D0D0D0'),
                fontSize: `${timeSize(item.widget, item.h) * (num(asRecord(item.widget.settings).dateFontSize, 25) / 100)}px`,
                textAlign: alignFor(item.widget, 'horizontalAlignment'),
              }"
            >
              {{ clockView(item.widget).dateLine }}
            </div>
            <div
              v-if="clockView(item.widget).city"
              class="clock-city"
              :style="{
                fontFamily: fontFor(item.widget, 'city'),
                fontWeight: str(asRecord(item.widget.settings).cityFontWeight, '400'),
                color: colorFor(item.widget, 'cityColor', '#A0A0A0'),
                fontSize: `${timeSize(item.widget, item.h) * (num(asRecord(item.widget.settings).cityFontSize, 20) / 100)}px`,
                textAlign: alignFor(item.widget, 'horizontalAlignment'),
              }"
            >
              {{ clockView(item.widget).city }}
            </div>
          </div>
        </template>
        <div v-else class="thumb-unknown">
          <span>{{ item.widget.name || item.widget.type }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.thumb-root {
  position: relative;
  width: 100%;
  overflow: hidden;
  border-radius: 14px;
}
.thumb-stage {
  position: absolute;
  left: 0;
  top: 0;
  transform-origin: top left;
}
.thumb-widget {
  position: absolute;
  overflow: hidden;
  box-sizing: border-box;
}
.clock-body {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 0.08em;
}
.clock-time {
  line-height: 1;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.clock-date,
.clock-city {
  line-height: 1.15;
  white-space: nowrap;
}
.thumb-unknown {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed rgba(245, 245, 247, 0.35);
  color: #9ca3af;
  font-size: 28px;
  text-align: center;
  padding: 12px;
}
</style>
