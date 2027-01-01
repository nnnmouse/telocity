/**
 * esbuild build: `bin/start.ts` -> `dist/start.js` and `src/index.ts` ->
 * `dist/index.js`, then copies the assets that are read at runtime instead of
 * bundled — `readerClient.js` and `worker/tokenworker.js`. Those exact `dist/`
 * paths are the values `scripts/compile_sea.ts` embeds as SEA assets.
 *
 * `--sea` (pnpm build:sea) disables code splitting, which a single executable
 * cannot load, and marks non-en-US locale JSON external so each stays a
 * separate SEA asset; en-US is statically imported and stays bundled. Exit
 * code 1 on failure.
 */
import {
  build,
  type Plugin,
  type PluginBuild,
  type OnResolveArgs,
} from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const buildSea = process.argv.includes("--sea");

/**
 * Runtime assets copied verbatim into `dist/` instead of bundled (also
 * referenced by `scripts/compile_sea.ts`).
 */
const RUNTIME_ASSETS: ReadonlyArray<{ from: string; to: string }> = [
  {
    from: "src/libs/paginatedreader/readerClient.js",
    to: "dist/readerClient.js",
  },
  {
    from: "src/libs/vendoring/worker/tokenworker.js",
    to: "dist/worker/tokenworker.js",
  },
];

const plugins: Plugin[] = [];

if (buildSea) {
  // SEA builds only: keep non-en-US locale JSON out of the bundle. A compiled
  // executable loads locales through `resolveAsset("<locale>.json")` from its
  // asset section, so inlining the dynamic locale imports would duplicate
  // those files in `dist/start.js`. en-US is the static import the dev path
  // needs and is left to bundle. New locales need no edit here.
  plugins.push({
    name: "ignore-i18n-except-en",
    setup(build: PluginBuild) {
      build.onResolve(
        { filter: /data\/i18n\/.*\.json$/ },
        (args: OnResolveArgs) => {
          if (args.path.endsWith("en-US.json")) {
            return undefined;
          }
          return { path: args.path, external: true };
        },
      );
    },
  });
}

async function runBuild() {
  console.log("Starting esbuild...");

  await build({
    entryPoints: {
      start: "bin/start.ts",
      index: "src/index.ts",
    },
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    splitting: !buildSea,
    minifyIdentifiers: false,
    minifySyntax: true,
    minifyWhitespace: true,
    outdir: "dist",

    // ESM output has no `require`; pre-install the shim so bundled code can
    // call it.
    banner: {
      js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
    },

    // to avoid bundling vendored libs, disabled for now.
    // external: ["./src/libs/vendoring/tp/*"]
    plugins: plugins,
  });

  if (RUNTIME_ASSETS.length > 0) {
    console.log("Esbuild completed successfully. Copying assets...");

    for (const asset of RUNTIME_ASSETS) {
      mkdirSync(path.dirname(asset.to), { recursive: true });
      copyFileSync(asset.from, asset.to);
    }

    console.log("Build and asset copying completed successfully!");
  } else {
    console.log("Esbuild completed successfully!");
  }
}

runBuild().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
