/**
 * One typed owner for the esbuild bundle definitions shared by the
 * production build (scripts/build.ts) and development startup (scripts/dev.ts).
 *
 * Entry/output paths, format, target, and the intentional external lists live
 * here so the two entry points cannot drift. Process/Vite lifecycle stays in
 * dev.ts; the Rust core build stays in build-core.ts.
 *
 * `@lydell/node-pty` (and its platform packages) stays external: the native
 * binding loads at runtime, never from a bundle. Preload stays CommonJS:
 * sandboxed preloads cannot load ESM.
 */
import type { BuildOptions } from "esbuild";

export type TerminaBundleName =
  | "main"
  | "sessionWorker"
  | "contentSearchWorker"
  | "agentCore"
  | "preload"
  | "webPreviewPreload"
  | "cliClient";

export interface TerminaBundleDef {
  entryPoints: string[];
  outfile: string;
  format: "esm" | "cjs";
}

/** Single external list for every bundle (production is canonical). */
export const TERMINA_EXTERNALS: string[] = [
  "electron",
  "electron-updater",
  "@lydell/node-pty",
  "@lydell/node-pty-darwin-arm64",
  "@lydell/node-pty-win32-x64",
  "@lydell/node-pty-linux-x64",
];

export const TERMINA_BUNDLES: Record<TerminaBundleName, TerminaBundleDef> = {
  main: {
    entryPoints: ["electron/main.ts"],
    outfile: "dist-electron/main.mjs",
    format: "esm",
  },
  contentSearchWorker: {
    entryPoints: ["electron/content-search/match-lines.ts"],
    outfile: "dist-electron/content-search-worker.mjs",
    format: "esm",
  },
  sessionWorker: {
    entryPoints: ["electron/session-worker.ts"],
    outfile: "dist-electron/session-worker.mjs",
    format: "esm",
  },
  agentCore: {
    entryPoints: ["agent-core/main.ts"],
    outfile: "dist-electron/agent-core.mjs",
    format: "esm",
  },
  preload: {
    entryPoints: ["electron/preload.ts"],
    outfile: "dist-electron/preload.cjs",
    format: "cjs",
  },
  // Isolated preload for localhost preview pages: no app bridge, CommonJS
  // because sandboxed preloads cannot load ESM.
  webPreviewPreload: {
    entryPoints: ["electron/web-preview-preload.ts"],
    outfile: "dist-electron/web-preview-preload.cjs",
    format: "cjs",
  },
  // Standalone CLI client staged beside bin/termina; runs on the bundled node.
  cliClient: {
    entryPoints: ["electron/cli-client.ts"],
    outfile: "dist-electron/termina-cli.mjs",
    format: "esm",
  },
};

const TERMINA_TARGET = "node22";

export function terminaBuildOptions(def: TerminaBundleDef): BuildOptions {
  return {
    bundle: true,
    sourcemap: true,
    target: TERMINA_TARGET,
    external: [...TERMINA_EXTERNALS],
    logLevel: "info",
    entryPoints: def.entryPoints,
    platform: "node",
    format: def.format,
    outfile: def.outfile,
  };
}
