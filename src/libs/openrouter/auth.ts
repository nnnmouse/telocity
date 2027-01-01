import { config as appConfig, createError, x } from "../core/index.ts";
import { resolveApiKey, resolveModelConfig } from "../LLM/index.ts";

/**
 * Resolves the OpenRouter API key using the standard precedence chain:
 * explicit `--apikey` -> `TELOCITYKEY` env var -> preset `apiKey`
 * (ignoring unknown/broken presets) -> non-placeholder `TEMPLATES.YOURKEY1`.
 *
 * @throws `API_KEY_REQUIRED` when every source is empty or still holds the
 * default placeholder.
 */
export function resolveOpenRouterApiKey(
  explicitKey?: string,
  paramsKey?: string,
): string {
  const { a } = x;
  let apiKey = resolveApiKey(explicitKey);

  if (!apiKey) {
    let presetKey: string | undefined;
    if (paramsKey) {
      const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];
      if (modelConfig) {
        try {
          const defaultReasoning =
            modelConfig.metadata?.defaultReasoning ?? false;
          const activeConfig = resolveModelConfig(paramsKey, defaultReasoning);
          presetKey = activeConfig.model.apiKey;
        } catch {
          // Ignore broken/missing variant to allow template fallback.
        }
      }
    }

    const templates = appConfig.TEMPLATES;
    const templateKey =
      templates && typeof templates === "object"
        ? templates["YOURKEY1"]
        : undefined;
    apiKey = resolveApiKey(undefined, presetKey, templateKey);
  }

  if (!apiKey) {
    throw createError(a.s.e.c.or.apiKeyRequired, {
      code: "API_KEY_REQUIRED",
    });
  }

  return apiKey;
}

export function buildOpenRouterHeaders(
  apiKey: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const { appState } = x;
  return {
    Authorization: `Bearer ${apiKey}`,
    "HTTP-Referer": appState.P_URL,
    "X-OpenRouter-Title": appState.P_NAME,
    ...extra,
  };
}
