/**
 * Tool-only stand-in for `@miroli/shared` (MC-003C).
 *
 * A widget `settings.ts` may import `defineSettings` from the root
 * `@miroli/shared` entry. On a clean checkout that entry re-exports the
 * generated registry, which does not exist yet, and the production entry
 * points to `dist`, which may not be built either. The generator therefore
 * maps `@miroli/shared` to this module when it compiles and loads trusted
 * `settings.ts` files on the build host: the same pure validators, without
 * the generated registry and without any client widget code.
 */
export * from "../../packages/shared/src/configuration.js";
export * from "../../packages/shared/src/widgets/diagnostics.js";
export * from "../../packages/shared/src/widgets/manifest.js";
export * from "../../packages/shared/src/widgets/settings.js";
