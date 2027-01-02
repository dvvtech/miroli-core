<script setup lang="ts">
import { useRoute } from "vue-router";
import { useI18n } from "vue-i18n";
import { AppWindow, LayoutGrid, Settings } from "lucide-vue-next";

const route = useRoute();
const { t } = useI18n();
const items = [
  { to: "/", key: "nav.mirror", icon: AppWindow, testid: "nav-mirror" },
  { to: "/pages", key: "nav.pages", icon: LayoutGrid, testid: "nav-pages" },
  { to: "/settings", key: "nav.settings", icon: Settings, testid: "nav-settings" },
];
function isActive(path: string): boolean {
  return path === "/" ? route.path === "/" : route.path.startsWith(path);
}
</script>

<template>
  <nav class="bottom-nav" aria-label="Primary">
    <router-link
      v-for="item in items"
      :key="item.to"
      :to="item.to"
      class="bottom-nav-item"
      :class="{ active: isActive(item.to) }"
      :data-testid="item.testid"
      :aria-current="isActive(item.to) ? 'page' : undefined"
    >
      <component :is="item.icon" :size="24" aria-hidden="true" />
      <span>{{ t(item.key) }}</span>
    </router-link>
  </nav>
</template>
