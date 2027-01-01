/**
 * Command registry and i18n string loading. Aliases map to lazy imports so a
 * run only pays for the command it loads; the locale metadata drives the
 * `cfg --lang` list and the language-to-locale fallback.
 */
import { isSea } from "node:sea";

import type {
  AppConfig,
  AppState,
  CommandConstructor,
  LanguageStrings,
} from "./libs/types/index.ts";

import enUsData from "../data/i18n/en-US.json" with { type: "json" };
import { resolveAsset } from "./libs/core/context.ts";

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export type EnUsStrings = typeof enUsData;
export const enUS = enUsData as EnUsStrings;

/**
 * Hook called before a brand-new default `config.json` is written to disk.
 * Omits developer-only translation presets unless `TDEVELOPER` is enabled.
 */
export function prepareDefaultConfig(
  defaultConfig: AppConfig,
  _appState: AppState,
): void {
  const tdev = process.env["TDEVELOPER"];
  const isDeveloper = !!tdev && tdev !== "false" && tdev !== "0";
  if (!isDeveloper && defaultConfig.PARAM_CONFIGS) {
    for (const key of [
      "internaltranslationonline",
      "internaltranslationlocal",
    ]) {
      delete defaultConfig.PARAM_CONFIGS[key];
    }
  }
}

/**
 * Locale metadata keyed by BCP-47 tag: display name for `cfg --lang` and
 * `defaultForLanguage` for picking a language's default locale. It doubles as
 * the supported-locale set, but it is not the whole registry: a locale added
 * here still needs a loader branch in `loadLocaleData` or it resolves to null.
 */
export function getLocaleInfoMap() {
  return {
    "en-US": {
      name: "English (United States)",
      path: "../data/i18n/en-US.json",
      defaultForLanguage: true,
    },
    "fr-FR": {
      name: "Français (France)",
      path: "../data/i18n/fr-FR.json",
      defaultForLanguage: true,
    },
    "ja-JP": {
      name: "日本語 (日本)",
      path: "../data/i18n/ja-JP.json",
      defaultForLanguage: true,
    },
    "zh-CN": {
      name: "简体中文 (中国)",
      path: "../data/i18n/zh-CN.json",
      defaultForLanguage: true,
    },
  } as const;
}

/**
 * Loads a locale's translation overlay, or null when it cannot be loaded.
 * `en-US` is bundled as a static import; a compiled SEA reads the JSON from the
 * asset bundle; in development a hardcoded switch imports it. Callers treat
 * null as "fall back to English", so a locale listed in `getLocaleInfoMap`
 * without a matching switch branch is silently skipped.
 */
export async function loadLocaleData(
  locale: string,
): Promise<DeepPartial<LanguageStrings> | null> {
  const infoMap = getLocaleInfoMap();

  if (!(locale in infoMap)) return null;
  if (locale === "en-US") return enUS as DeepPartial<LanguageStrings>;

  const compiledSeaActive = isSea();
  if (compiledSeaActive) {
    try {
      const assetContent = await resolveAsset(`${locale}.json`, "utf8");
      return JSON.parse(assetContent as string) as DeepPartial<LanguageStrings>;
    } catch {
      return null;
    }
  }

  try {
    switch (locale) {
      case "fr-FR":
        return (
          await import("../data/i18n/fr-FR.json", { with: { type: "json" } })
        ).default as DeepPartial<LanguageStrings>;
      case "ja-JP":
        return (
          await import("../data/i18n/ja-JP.json", { with: { type: "json" } })
        ).default as DeepPartial<LanguageStrings>;
      case "zh-CN":
        return (
          await import("../data/i18n/zh-CN.json", { with: { type: "json" } })
        ).default as DeepPartial<LanguageStrings>;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Resolves a command alias to its constructor, importing the module only now.
 * With `true` it returns the whole alias-to-loader map without importing
 * anything, which is what shell completions walk. An unknown alias resolves to
 * undefined, which `main` turns into a fatal CLI error. Completions see every
 * key here while the generic help table is static i18n data, so a command that
 * should be visible needs an entry in both.
 */
export async function getCommand(
  key: true,
): Promise<Record<string, () => Promise<CommandConstructor>>>;
export async function getCommand(
  key: string,
): Promise<CommandConstructor | undefined>;
export async function getCommand(
  key: string | true,
): Promise<
  | CommandConstructor
  | undefined
  | Record<string, () => Promise<CommandConstructor>>
> {
  const commandMap = {
    batch: () => import("./commands/batchcommand.ts").then((m) => m.default),
    chat: () => import("./commands/chatcommand.ts").then((m) => m.default),
    config: () => import("./commands/configcommand.ts").then((m) => m.default),
    help: () => import("./commands/helpcommand.ts").then((m) => m.default),
    json: () => import("./commands/jsoncommand.ts").then((m) => m.default),
    oneshot: () =>
      import("./commands/oneshotcommand.ts").then((m) => m.default),
    openrouter: () =>
      import("./commands/openroutercommand.ts").then((m) => m.default),
    reader: () => import("./commands/rdcommand.ts").then((m) => m.default),
    scripts: () =>
      import("./commands/scriptscommand.ts").then((m) => m.default),
    swe: () => import("./commands/swecommand.ts").then((m) => m.default),
    tokens: () => import("./commands/tccommand.ts").then((m) => m.default),
    txt: () => import("./commands/txtcommand.ts").then((m) => m.default),
  } as const;

  if (key === true) {
    return commandMap;
  }

  if (!Object.hasOwn(commandMap, key)) {
    return undefined;
  }
  const loader = commandMap[key as keyof typeof commandMap];
  return await loader();
}
