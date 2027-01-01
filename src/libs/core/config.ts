import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import templateConfigData from "../../../data/config/template.config.json" with { type: "json" };
import { type AppConfig } from "../types/index.ts";
import { simpleTemplate } from "./CLI.ts";
import { AppStateSingleton, createError, isEnoentError } from "./context.ts";
import { atomicWriteFile } from "./utils.ts";

/**
 * Loaded application config. A mutable module binding that is `undefined`
 * until `configInit()` runs even though its type says `AppConfig`, so read it
 * through the binding instead of destructuring early: `reloadConfig()`
 * reassigns it, and copies taken before a reload (or by an LLM instance) stay
 * stale.
 */
export let config: AppConfig;

function normalizeConfigString(str: string): string {
  return str.replace(/\r\n|\r/g, "\n");
}

/**
 * Substitutes `{{KEY}}` references from `TEMPLATES` into every config string
 * at any depth. It is single pass, not recursive: a template value that itself
 * contains `{{KEY}}` is not expanded again. Template definitions are restored
 * verbatim (unsubstituted and un-normalized) so later reloads still see them,
 * and every visited string is normalized to LF line endings.
 */
function processConfigTemplates(configObject: AppConfig): void {
  const templates = configObject.TEMPLATES;
  const lookupMap = (templates || {}) as Record<string, unknown>;
  configObject.TEMPLATES = {};

  const templateRegex = /{{(\w+)}}/g;
  const stack: unknown[] = [configObject];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") continue;

    for (const [key, value] of Object.entries(current)) {
      if (typeof value === "string") {
        let newValue = normalizeConfigString(value);

        if (templates) {
          newValue = newValue.replace(
            templateRegex,
            (match: string, templateKey: string) => {
              if (
                Object.prototype.hasOwnProperty.call(lookupMap, templateKey)
              ) {
                const replacement = lookupMap[templateKey];
                if (typeof replacement === "string") {
                  return normalizeConfigString(replacement);
                }
              }
              return match;
            },
          );
        }

        if (newValue !== value) {
          (current as Record<string, unknown>)[key] = newValue;
        }
      } else if (typeof value === "object" && value !== null) {
        stack.push(value);
      }
    }
  }

  configObject.TEMPLATES = templates;
}

/**
 * Reads `STATE_DIR/config.json`, creating the directory and a default file
 * from the bundled template on first run, then applies the template
 * substitutions. A file that exists but is not valid JSON is never repaired:
 * the load fails with `CONFIG_LOAD_FAILED` rather than overwriting a
 * hand-edited config.
 */
async function loadConfigFromDisk(a: AppStateSingleton): Promise<AppConfig> {
  const USER_CONFIG_FILENAME = "config.json";
  const USER_CONFIG_PATH = path.join(a.STATE_DIR, USER_CONFIG_FILENAME);

  try {
    let loadedConfig: AppConfig;

    try {
      const loadedConfigStr = await readFile(USER_CONFIG_PATH, "utf-8");
      loadedConfig = JSON.parse(loadedConfigStr) as AppConfig;
    } catch (err) {
      if (isEnoentError(err)) {
        await mkdir(path.dirname(USER_CONFIG_PATH), { recursive: true });

        const defaultConfig = structuredClone(
          templateConfigData,
        ) as unknown as AppConfig;

        // Omit developer-only presets if TDEVELOPER is not set
        if (!a.TDEVELOPER && defaultConfig.PARAM_CONFIGS) {
          for (const key of [
            "internaltranslationonline",
            "internaltranslationlocal",
          ]) {
            delete defaultConfig.PARAM_CONFIGS[key];
          }
        }

        await atomicWriteFile(
          USER_CONFIG_PATH,
          a.stringifyReadable(defaultConfig),
        );

        loadedConfig = defaultConfig;
      } else {
        throw err;
      }
    }

    processConfigTemplates(loadedConfig);
    return loadedConfig;
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.lcli.cfgCouldNotBeLoaded, {
        UserConfigPath: USER_CONFIG_PATH,
      }),
      { cause: err, code: "CONFIG_LOAD_FAILED" },
    );
  }
}

/**
 * Boots the app state and loads the config; `main` calls this before looking
 * at argv, so even `--version` and `help` create `STATE_DIR` and a default
 * `config.json` on a fresh machine. `isInteractive` is forwarded to
 * `AppStateSingleton.init`, where false reuses an existing singleton (tests).
 */
export async function configInit(
  isInteractive: boolean,
): Promise<AppStateSingleton> {
  const a = await AppStateSingleton.init(isInteractive);
  config = await loadConfigFromDisk(a);
  return a;
}

/**
 * Re-reads the config from disk and reassigns the module binding. There is no
 * cache: a load error is thrown and the previous `config` stays in place, so
 * callers must re-resolve values they copied earlier.
 */
export async function reloadConfig(): Promise<AppConfig> {
  const a = AppStateSingleton.getInstance();
  const reloaded = await loadConfigFromDisk(a);
  config = reloaded;
  return config;
}
