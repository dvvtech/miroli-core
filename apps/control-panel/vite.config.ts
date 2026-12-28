import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const backendOrigin = process.env.MIROLI_BACKEND_ORIGIN ?? "http://127.0.0.1:3000";
const proxy = {
  "/api": { target: backendOrigin, changeOrigin: true },
  "/socket.io": { target: backendOrigin, changeOrigin: true, ws: true },
};

export default defineConfig({
  base: "/",
  plugins: [vue()],
  resolve: {
    alias: {
      "@miroli/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy,
  },
  preview: {
    host: "127.0.0.1",
    port: 5173,
    proxy,
  },
});
