/**
 * Final `pnpm sea:package` step: writes `sea-config.json` and compiles the
 * single executable to `dist/telocity` (`dist/telocity.exe` on Windows) from
 * the esbuild output in `dist/`. Run from the repo root after `pnpm build:sea`.
 *
 * Asset keys are runtime lookup names, not paths: `resolveAsset` looks them up
 * from the executable and `loadLocaleData` asks for `<locale>.json`. Renaming
 * a key fails only at runtime; the reader and tokenizer assets throw
 * `SEA_ASSET_MISSING`, while a locale key silently fell back to English. The
 * locale assets are therefore derived from `getLocaleInfoMap()` and every one
 * must resolve through `loadLocaleData` before the executable is built, so a
 * missing file or loader fails the build instead of degrading a locale.
 */
import { execFileSync, execSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { platform } from "node:os";

import packageJson from "../package.json" with { type: "json" };
import { getLocaleInfoMap, loadLocaleData } from "../src/cmap.ts";

const isWindows = platform() === "win32";
const isMac = platform() === "darwin";

const appName = packageJson.name;
const outputBinary = isWindows ? `dist/${appName}.exe` : `dist/${appName}`;

/**
 * Extra project-specific runtime assets embedded into the SEA binary alongside
 * locale files.
 */
const EXTRA_SEA_ASSETS: Record<string, string> = {
  "tokenworker.js": "dist/worker/tokenworker.js",
  "readerClient.js": "dist/readerClient.js",
};

const localeAssets: Record<string, string> = {};
for (const locale of Object.keys(getLocaleInfoMap())) {
  const assetPath = `data/i18n/${locale}.json`;
  if (!existsSync(assetPath)) {
    console.error(
      `SEA_ASSET_MISSING: expected locale asset '${locale}.json' at '${assetPath}'.`,
    );
    process.exit(1);
  }
  if ((await loadLocaleData(locale)) === null) {
    console.error(
      `SEA_ASSET_MISSING: locale '${locale}' has no working loader in loadLocaleData().`,
    );
    process.exit(1);
  }
  localeAssets[`${locale}.json`] = assetPath;
}

console.log(
  `1. Generating platform-specific sea-config.json for target: ${outputBinary}...`,
);

const seaConfig = {
  main: "dist/start.js",
  output: outputBinary,
  mainFormat: "module",
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: true,
  assets: {
    ...EXTRA_SEA_ASSETS,
    ...localeAssets,
  },
};

writeFileSync("sea-config.json", JSON.stringify(seaConfig, null, 2));

console.log(
  "2. Compiling Single Executable Application directly via Node.js native engine...",
);
execSync("node --build-sea sea-config.json", { stdio: "inherit" });

// Best-effort: icacls/codesign failures warn; they do not fail the build.
if (isWindows) {
  console.log(
    "3. Ensuring Windows binary has Medium mandatory integrity level...",
  );
  try {
    execFileSync("icacls", [outputBinary, "/setintegritylevel", "Medium"], {
      stdio: "inherit",
    });
  } catch (err) {
    console.warn(
      "- Warning: Failed to set Medium integrity level on Windows binary:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

if (isMac) {
  console.log("3. Resigning macOS binary target locally...");
  try {
    execSync(`codesign --sign - ${outputBinary}`);
  } catch (err) {
    console.warn(
      "- Warning: Local ad-hoc signing failed (normal if Xcode Command Line Tools are missing).",
      err instanceof Error ? err.message : String(err),
    );
  }
}

console.log(`\nExecutable successfully built at: ${outputBinary}`);
