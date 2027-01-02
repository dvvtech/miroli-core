import { createRouter, createWebHashHistory } from "vue-router";
import MirrorView from "./views/MirrorView.vue";
import PagesView from "./views/PagesView.vue";
import SettingsView from "./views/SettingsView.vue";

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/", name: "mirror", component: MirrorView },
    { path: "/pages", name: "pages", component: PagesView },
    { path: "/settings", name: "settings", component: SettingsView },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
