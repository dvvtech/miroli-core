import eslint from "@eslint/js";
import vuePlugin from "eslint-plugin-vue";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "packages/shared/src/widgets/generated/**",
      "apps/display/src/generated/**",
      ".widgets-stage-*/**",
      ".widget-test-*/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  ...vuePlugin.configs["flat/recommended"],
  {
    files: ["**/*.{js,mjs,ts,vue}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "vue/multi-word-component-names": "off",
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
    },
  },
  {
    // Standalone Node deployment scripts (deployment/scripts/*.mjs).
    files: ["deployment/scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
  },
  {
    files: [
      "apps/display/src/**/*.{ts,vue}",
      "apps/display/test/**/*.ts",
      "apps/control-panel/src/**/*.{ts,vue}",
      "apps/control-panel/test/**/*.ts",
      "widgets/**/*.{ts,vue}",
    ],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        fetch: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        Event: "readonly",
        HTMLInputElement: "readonly",
        HTMLElement: "readonly",
        HTMLParagraphElement: "readonly",
        requestAnimationFrame: "readonly",
        cancelAnimationFrame: "readonly",
      },
    },
  },
  {
    // Prettier is the formatter of record for the control panel markup;
    // its void-element and indentation styles conflict with the
    // vue/html-self-closing and vue/html-indent defaults.
    files: ["apps/control-panel/src/**/*.vue"],
    rules: {
      "vue/html-self-closing": "off",
      "vue/html-indent": "off",
      // Prettier (the formatter of record above) puts the closing bracket
      // of a multiline tag on its own line; keep the rule active with
      // parameters aligned to that layout instead of disabling it.
      "vue/html-closing-bracket-newline": ["warn", { singleline: "never", multiline: "always" }],
    },
  },
  {
    files: ["**/*.vue"],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
      },
    },
  },
);
