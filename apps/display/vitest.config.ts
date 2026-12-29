import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@miroli/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
      "@miroli/display/contracts": fileURLToPath(
        new URL("./src/runtime/contracts.ts", import.meta.url),
      ),
      "@miroli/display/runtime/contracts": fileURLToPath(
        new URL("./src/runtime/contracts.ts", import.meta.url),
      ),
      "@miroli/display/fonts": fileURLToPath(new URL("./src/fonts/fonts.ts", import.meta.url)),
    },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.ts"],
  },
});
