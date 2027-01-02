import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";
import "./style.css";
import { createPanelI18n, loadPanelLocale } from "./i18n.js";
import { router } from "./router.js";

createApp(App).use(createPinia()).use(createPanelI18n(loadPanelLocale())).use(router).mount("#app");
