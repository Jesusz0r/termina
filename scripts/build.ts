// @ts-nocheck
// Build the Electron main process and preload script with esbuild.
// Renderer is built separately by Vite (vite build).
import { build } from "esbuild";
import { buildCore } from "./build-core.ts";
import { generateThemeTokens } from "./theme-tokens.ts";
import { SELT_BUNDLES, seltBuildOptions } from "./bundle-defs.ts";

// styles.css is the one place theme values are written; the terminal and
// Monaco palettes import them from the generated module (fresh every build).
generateThemeTokens();

// The Rust snapshot core replaces the old snapshot worker thread.
buildCore();

await Promise.all([
  build(seltBuildOptions(SELT_BUNDLES.main)),
  // The session worker runs core session-bundle work off the main thread.
  build(seltBuildOptions(SELT_BUNDLES.sessionWorker)),
  build(seltBuildOptions(SELT_BUNDLES.contentSearchWorker)),
  build(seltBuildOptions(SELT_BUNDLES.agentCore)),
  // Preload must be CommonJS: sandboxed preloads cannot load ESM.
  build(seltBuildOptions(SELT_BUNDLES.preload)),
  // The preview view runs untrusted localhost pages under its own preload.
  build(seltBuildOptions(SELT_BUNDLES.webPreviewPreload)),
  // Standalone CLI client for `selt open|verify|preview|attention`.
  build(seltBuildOptions(SELT_BUNDLES.cliClient)),
]);

console.log("✓ main + preload built");
