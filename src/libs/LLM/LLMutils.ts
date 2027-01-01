/**
 * Shared LLM helpers without request-loop knowledge: the reasoning-channel
 * tracker, endpoint-to-strategy/path resolution, preset and variant resolution,
 * preset help rendering, language-name resolution, and session-id builders.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";

import type {
  BackendStrategy,
  ConfigModelVariant,
  LanguageStrings,
  ModelConfig,
  ParamConfigs,
  Endpoints,
  IReasoningTracker,
  OutputItem,
} from "../types/index.ts";

import { enUS } from "../../cmap.ts";
import {
  config as appConfig,
  createError,
  formatAlignedList,
  simpleTemplate,
  x,
} from "../core/index.ts";
import { DeepSeekStrategy } from "../LLMAPI/deepseek/DeepSeekStrategy.ts";
import {
  OpenRouterChatCompletionsStrategy,
  OpenRouterResponsesStrategy,
} from "../LLMAPI/openrouter/OpenRouterStrategy.ts";
import {
  ChatCompletionsStrategy,
  CompletionsStrategy,
  ResponsesStrategy,
} from "./OpenAIStrategy.ts";

/**
 * Reasoning sink for one completion. Plain-text deltas are appended through
 * `appendUnencrypted`; responses-API output items are fed to
 * `processOutputItem`, which keeps the latest encrypted blob and summary but
 * accumulates reasoning text. `LLM` creates one per request unless one is
 * passed.
 */
export class ReasoningTracker implements IReasoningTracker {
  public encrypted: string | null = null;
  public unencrypted: string | null = null;
  public summary: string | null = null;

  public processOutputItem(
    item: OutputItem,
  ): { text: string; isReasoning: boolean } | null {
    if (item.type === "message") {
      const text = item.content.map((c) => c.text).join("");
      return { text, isReasoning: false };
    } else if (item.type === "reasoning") {
      if (item.encrypted_content) {
        this.encrypted = item.encrypted_content;
      }

      let text = "";
      if (Array.isArray(item.content)) {
        text = item.content.map((part) => part.text).join("");
        if (text) {
          this.unencrypted = (this.unencrypted ?? "") + text;
        }
      }

      if (Array.isArray(item.summary)) {
        const summaryText = item.summary.map((s) => s.text).join("");
        if (summaryText) {
          this.summary = summaryText;
        }
      }

      return { text, isReasoning: true };
    }
    return null;
  }

  public appendUnencrypted(delta: string) {
    this.unencrypted = (this.unencrypted ?? "") + delta;
  }
}

/**
 * Maps an endpoint family to a fresh `BackendStrategy` instance (callers own
 * it). An unrecognized runtime value falls back to chat completions rather
 * than throwing.
 */
export function resolveStrategy(endpoint: Endpoints): BackendStrategy {
  switch (endpoint) {
    case "chatcompletions":
      return new ChatCompletionsStrategy();
    case "completions":
      return new CompletionsStrategy();
    case "responses":
      return new ResponsesStrategy();
    case "deepseek":
      return new DeepSeekStrategy();
    case "openrouter-chat":
      return new OpenRouterChatCompletionsStrategy();
    case "openrouter-responses":
      return new OpenRouterResponsesStrategy();
    default:
      return new ChatCompletionsStrategy();
  }
}

/**
 * Relative request path for an endpoint family. Chat, DeepSeek, and OpenRouter
 * chat share `/v1/chat/completions`; the responses and legacy completions
 * families keep their own paths.
 */
export function getRelativePathForEndpoint(endpoint: Endpoints): string {
  switch (endpoint) {
    case "completions":
      return "/v1/completions";
    case "responses":
    case "openrouter-responses":
      return "/v1/responses";
    case "chatcompletions":
    case "deepseek":
    case "openrouter-chat":
    default:
      return "/v1/chat/completions";
  }
}

/**
 * Resolves a preset key to the model variant for the requested mode. A dual
 * preset picks `reasoning` or `instruct` by `useReasoning`; the single-variant
 * types ignore it and return `default`. Callers decide `useReasoning` and
 * consume the returned variant's `model` and `prompt` fields. An unknown preset
 * throws `UNDEFINED_PARAM`, and an unrecognized `reasoningType` throws
 * `INVALID_REASONING_TYPE`.
 */
export function resolveModelConfig(
  paramsKey: string,
  useReasoning: boolean,
): ConfigModelVariant {
  const { a } = x;
  const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];

  if (!modelConfig) {
    throw createError(
      simpleTemplate(a.s.e.lllm.undefinedParam, {
        ParamKey: paramsKey,
      }),
      {
        code: "UNDEFINED_PARAM",
      },
    );
  }

  let activeConfig: ConfigModelVariant;

  switch (modelConfig.reasoningType) {
    case "reason_and_instruct":
      activeConfig = useReasoning
        ? modelConfig.reasoning
        : modelConfig.instruct;
      break;
    case "instruct_only":
      activeConfig = modelConfig.default;
      break;
    case "reason_only":
      activeConfig = modelConfig.default;
      break;
    default:
      throw createError(
        simpleTemplate(a.s.e.lllm.invalidReasoningType, {
          Model: paramsKey,
          // @ts-expect-error - purely for error reporting
          Type: String(modelConfig.reasoningType),
        }),
        { code: "INVALID_REASONING_TYPE" },
      );
  }

  return activeConfig;
}

type PathString<T> = {
  [K in keyof T & string]: T[K] extends object
    ? `${K}` | `${K}.${PathString<T[K]>}`
    : `${K}`;
}[keyof T & string];

export function resolveStringKey<T>(
  obj: T,
  path: PathString<T>,
): string | undefined {
  return path.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object" && part in acc) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj) as string | undefined;
}

function processPresets(
  configs: ParamConfigs,
  processor: (modelConfig: ModelConfig) => string | null,
): string {
  const items = Object.entries(configs)
    .map(([key, modelConfig]) => {
      const description = processor(modelConfig);
      if (description !== null) {
        return { key, description };
      }
      return null;
    })
    .filter(
      (item): item is { key: string; description: string } => item !== null,
    );

  return formatAlignedList(items, { listIndentWidth: 2 });
}

/**
 * Builds the preset list shown in help. Only presets with `metadata.display`
 * are listed. `helptext_key` is resolved under `m.c.`; a `models.*` key falls
 * back to "no help" when missing, while any other unresolved key is printed
 * literally.
 */
export function getPresetHelpText(configs: ParamConfigs): string {
  const { a } = x;

  return processPresets(configs, (modelConfig) => {
    const metadata = modelConfig.metadata;
    const helptextKey = metadata?.helptext_key;
    const display = metadata?.display;

    if (!display) {
      return null;
    }

    if (helptextKey) {
      const startsWithModels = helptextKey.startsWith("models.");
      const fullPath = `m.c.${helptextKey}`;
      const resolvedValue = resolveStringKey(
        a.s,
        fullPath as PathString<LanguageStrings>,
      );

      if (startsWithModels) {
        return resolvedValue ?? a.s.m.c.models.noHelp;
      }

      if (resolvedValue !== undefined && resolvedValue !== null) {
        return resolvedValue;
      }

      return helptextKey;
    }

    return a.s.m.c.models.noHelp;
  });
}

export function getThinkTags(configs: ParamConfigs): string {
  const { a } = x;
  return processPresets(configs, (modelConfig) => {
    const stripTags = modelConfig.metadata?.stripTags;
    if (stripTags?.start && stripTags?.end) {
      return `${a.s.m.lllm.openingTag}: '${stripTags.start}' ${a.s.m.lllm.closingTag}: '${stripTags.end}'`;
    }
    return null;
  });
}

export function levenshteinWithCollator(
  a: string,
  b: string,
  collator: Intl.Collator,
): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array(m + 1);
  for (let i = 0; i <= m; i++) dp[i] = Array(n + 1);
  for (let i = 0; i <= m; i++) dp[i]![0]! = i;
  for (let j = 0; j <= n; j++) dp[0]![j]! = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = collator.compare(a[i - 1]!, b[j - 1]!) === 0 ? 0 : 1;
      dp[i]![j]! = Math.min(
        dp[i - 1]![j]! + 1, // deletion
        dp[i]![j - 1]! + 1, // insertion
        dp[i - 1]![j - 1]! + cost, // substitution
      );
    }
  }
  return dp[m]![n]!;
}

export function resolvePromptPreset(key: string): string {
  const appState = x.a;
  const templates = appConfig.TEMPLATES;
  const preset = templates?.[key];
  if (typeof preset !== "string" || preset.trim() === "") {
    throw createError(
      simpleTemplate(appState.s.e.lllm.undefinedPromptPreset, {
        PresetKey: key,
      }),
      { code: "UNDEFINED_PROMPT_PRESET" },
    );
  }
  return preset;
}

/**
 * Resolves a language name or alias to its `PREFIX_<key>` template from
 * `PREFIX_REPLACEMENTS` (the prefix is uppercased). Lookup order: exact
 * localized name/alias in the active locale, then exact English name/alias,
 * then the closest fuzzy candidate from the active locale (edit distance within
 * 30% of the name length). The English pass only supplies exact matches, never
 * candidates. Failure throws with the closest match and the available list
 * when candidates exist; with no candidates it throws the no-suggestion
 * variant.
 */
export function resolveLanguageName(input: string, prefix: string): string {
  const appState = x.a;
  const collator = appState.collator;

  const normalizedInput = input.trim();
  const normalizedInputLower = normalizedInput.toLowerCase();
  const prefixUpper = prefix.toUpperCase();

  let exactMatchedKey: string | undefined = undefined;
  const candidates: { key: string; name: string; distance: number }[] = [];

  const evaluateDictionary = (
    dict: Record<string, unknown>,
    populateCandidates: boolean,
  ) => {
    for (const [key, langObj] of Object.entries(dict)) {
      if (key.startsWith("_")) continue;
      const typedLangObj = langObj as { name: string; aliases?: string[] };
      const localizedName = typedLangObj.name;

      if (collator.compare(normalizedInput, localizedName) === 0) {
        return key;
      }

      if (typedLangObj.aliases) {
        const matchedAlias = typedLangObj.aliases.find(
          (alias) =>
            collator.compare(normalizedInput, alias) === 0 ||
            collator.compare(normalizedInputLower, alias) === 0,
        );
        if (matchedAlias) return key;
      }

      if (populateCandidates) {
        let minDistance = levenshteinWithCollator(
          normalizedInput,
          localizedName,
          collator,
        );

        if (typedLangObj.aliases) {
          for (const alias of typedLangObj.aliases) {
            if (alias.length > 3) {
              const aliasDist = levenshteinWithCollator(
                normalizedInputLower,
                alias,
                collator,
              );
              if (aliasDist < minDistance) {
                minDistance = aliasDist;
              }
            }
          }
        }

        candidates.push({ key, name: localizedName, distance: minDistance });
      }
    }
    return undefined;
  };

  exactMatchedKey = evaluateDictionary(appState.s.languages, true);

  if (!exactMatchedKey) {
    exactMatchedKey = evaluateDictionary(enUS.languages, false);
  }

  const templatesObj = appConfig.PREFIX_REPLACEMENTS;

  if (exactMatchedKey) {
    const templateKey = `${prefixUpper}_${exactMatchedKey}`;
    const templateValue = templatesObj?.[templateKey];
    if (templateValue !== undefined) return templateValue;
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.distance - b.distance);
    const bestCandidate = candidates[0]!;

    const threshold = Math.max(1, Math.floor(bestCandidate.name.length * 0.3));
    if (bestCandidate.distance <= threshold) {
      const templateKey = `${prefixUpper}_${bestCandidate.key}`;
      const templateValue = templatesObj?.[templateKey];
      if (templateValue !== undefined) return templateValue;
    }
    const availableOptions = candidates.map((c) => c.name).join(", ");
    throw createError(
      simpleTemplate(appState.s.e.lllm.invalidLanguageInput, {
        Input: input,
        Closest: bestCandidate.name,
      }) +
        "\n" +
        simpleTemplate(appState.s.e.lllm.availableLanguagesList, {
          List: availableOptions,
        }),
      { code: "INVALID_LANGUAGE_INPUT" },
    );
  }

  throw createError(
    simpleTemplate(appState.s.e.lllm.invalidLanguageInputNoSuggestion, {
      Input: input,
    }),
    { code: "INVALID_LANGUAGE_INPUT" },
  );
}

export function buildTranslationInstructions(
  baseTemplate: string,
  sourceLanguage: string,
  targetLanguage: string,
) {
  return baseTemplate
    .replace(/\{\{\s*\.LanguageSource\s*\}\}/g, sourceLanguage)
    .replace(/\{\{\s*\.LanguageTarget\s*\}\}/g, targetLanguage);
}

export type DefaultModelCommand = "bt" | "bp" | "os" | "swe" | "chat";

/**
 * Per-command default model: the trimmed `DEFAULT_MODEL_<COMMAND>` when it is
 * non-empty, otherwise `DEFAULT_MODEL`. A missing or unknown command also uses
 * `DEFAULT_MODEL`.
 */
export function getDefaultModelForCommand(
  command?: DefaultModelCommand,
): string {
  let configured: string | undefined;
  switch (command) {
    case "bt":
      configured = appConfig.DEFAULT_MODEL_BT;
      break;
    case "bp":
      configured = appConfig.DEFAULT_MODEL_BP;
      break;
    case "os":
      configured = appConfig.DEFAULT_MODEL_OS;
      break;
    case "swe":
      configured = appConfig.DEFAULT_MODEL_SWE;
      break;
    case "chat":
      configured = appConfig.DEFAULT_MODEL_CHAT;
      break;
    default:
      configured = undefined;
  }
  const trimmed = configured?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : appConfig.DEFAULT_MODEL;
}

/**
 * Display value for a numeric option's preset default. It picks the variant by
 * the preset's `metadata.defaultReasoning` (falling back to the global
 * `DEFAULT_REASONING`, not this command's runtime mode) and falls back to the
 * global knob. Returns a string for the option default; `retryDelay` is
 * converted from milliseconds to seconds.
 */
export function getDefaultModelParam(
  param: "chunkSize" | "batchSize" | "parallel" | "rpm" | "retryDelay",
  presetKey?: string,
): string {
  const fallbacks = {
    chunkSize: appConfig.CHUNK_SIZE,
    batchSize: appConfig.BATCH_SIZE,
    parallel: appConfig.PARALLEL,
    rpm: appConfig.RPM,
    retryDelay: appConfig.RETRY_DELAY,
  };

  const modelConfig =
    appConfig.PARAM_CONFIGS[presetKey ?? appConfig.DEFAULT_MODEL];
  let val: number | undefined;

  if (modelConfig) {
    const defaultReasoning =
      modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;

    const activeVariant =
      modelConfig.reasoningType === "reason_and_instruct"
        ? defaultReasoning
          ? modelConfig.reasoning
          : modelConfig.instruct
        : modelConfig.default;

    val = activeVariant.model[param];
  }

  const result = val !== undefined && val !== null ? val : fallbacks[param];

  if (param === "retryDelay") {
    return String(result / 1000);
  }

  return String(result);
}

/**
 * Numeric option precedence used by commands: CLI value, then the preset's
 * variant value, then the fallback.
 */
export function resolveModelParam(
  cliValue: string | undefined,
  configValue: number | undefined,
  fallback: number,
): number {
  if (cliValue !== undefined) {
    return +cliValue;
  }
  if (configValue !== undefined) {
    return configValue;
  }
  return fallback;
}

function trimNonEmpty(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function normalizeConfigApiKey(raw: unknown): string | undefined {
  const trimmed = trimNonEmpty(raw);
  if (!trimmed || trimmed.toLowerCase().includes("yourkey1")) {
    return undefined;
  }
  return trimmed;
}

/**
 * Resolves an LLM API key with precedence:
 * explicit CLI `--apikey` -> `TELOCITYKEY` env var -> preset `apiKey`
 * -> optional fallback template key (used by OpenRouter helpers).
 *
 * Empty/whitespace values are ignored across all sources, and default
 * `"yourkey1"` placeholders are ignored on config/template values so unset
 * template entries cannot shadow `TELOCITYKEY`. Returns `""` when unset.
 */
export function resolveApiKey(
  cliApiKey?: string,
  configApiKey?: string,
  fallbackApiKey?: string,
): string {
  return (
    trimNonEmpty(cliApiKey) ??
    trimNonEmpty(process.env["TELOCITYKEY"]) ??
    normalizeConfigApiKey(configApiKey) ??
    normalizeConfigApiKey(fallbackApiKey) ??
    ""
  );
}

/**
 * Extracts the HTTP status embedded in an `API_ERROR_<status>` code. Returns
 * null for any other error shape, including network and timeout failures.
 */
export function getAPIErrorStatus(err: unknown): number | null {
  if (err instanceof Error && "code" in err) {
    const errorCode = (err as { code: unknown }).code;
    if (typeof errorCode === "string" && errorCode.startsWith("API_ERROR_")) {
      const statusCode = parseInt(errorCode.slice(10), 10);
      if (!isNaN(statusCode)) {
        return statusCode;
      }
    }
  }
  return null;
}

/**
 * Builds the OpenRouter `session_id` for a batch run from the source file name
 * plus the local date: `tc_<sanitized-base>_<yyyymmdd>`.
 *
 * The 40-character ceiling is self-imposed: 3 (`tc_`) + a fragment of at most
 * 28 + 1 + 8 (date) = 40. The 28-unit fragment cap gives every locale the same
 * budget. Only letters, numbers, `_`, and `-` survive sanitization; the
 * fragment is cut at 28 UTF-16 units while iterating whole grapheme clusters
 * with the caller's `Intl.Segmenter`, so a surrogate pair is never split.
 */
export function buildSessionId(
  filePath: string,
  segmenter: Intl.Segmenter,
): string {
  const baseName = path.basename(filePath, path.extname(filePath));

  // Sanitize the filename to contain ONLY letters (including CJK characters), numbers, underscores, and hyphens.
  // This preserves multi-language support (via \p{L} and \p{N}) while safely stripping spaces, emojis,
  // and punctuation symbols.
  const sanitized = baseName.replace(/[^\p{L}\p{N}_-]/gu, "");

  let filenameFragment = "";

  // Loop over logical characters (grapheme clusters) using Intl.Segmenter.
  // This prevents cutting in the middle of multi-unit Unicode characters (such as surrogate pairs),
  // avoiding unmatched surrogates or corrupted string values.
  //
  // Limit the filename fragment to 28 characters. Because the structural prefix and suffix
  // occupy exactly 12 characters, a 28-character limit on the filename guarantees that the
  // entire session ID will never exceed 40 characters. This remains completely safe under
  // the 128-byte limit even in multi-byte languages.
  // We could allow longer char limits for ASCII but.. no. Everyone is equal.
  for (const { segment } of segmenter.segment(sanitized)) {
    if (filenameFragment.length + segment.length > 28) {
      break;
    }
    filenameFragment += segment;
  }

  const now = Temporal.Now.zonedDateTimeISO();
  const yyyy = now.year;
  const mm = String(now.month).padStart(2, "0");
  const dd = String(now.day).padStart(2, "0");
  const dateStr = `${yyyy}${mm}${dd}`;

  // The total footprint is guaranteed to be <= 40 characters:
  // "tc_" (3) + filenameFragment (max 28) + "_" (1) + Date (8) = 40 characters.
  return `tc_${filenameFragment}_${dateStr}`;
}

/**
 * Builds an opaque, unique session ID for an interactive OpenRouter context
 * (`swe` agent runs and `chat` sessions): `<kind>_<yyyy>_<mm>_<16 hex>`. The
 * random suffix is not derived from user content, so it does not encode
 * prompts or filenames. The date prefix aids auditing, and the 28-29 character
 * total stays under `buildSessionId`'s 40-character budget.
 */
export function buildInteractiveSessionId(kind: "swe" | "chat"): string {
  const now = Temporal.Now.zonedDateTimeISO();
  const ym = `${now.year}_${String(now.month).padStart(2, "0")}`;
  return `${kind}_${ym}_${randomBytes(8).toString("hex")}`;
}

/**
 * Classifies an API failure as a prompt-specific moderation block rather than
 * an account or transport problem. The coded `CONTENT_FILTER_TRIGGERED` wins;
 * otherwise only a 403 whose lowercased message contains an English moderation
 * keyword counts. The batch runner uses this to fail just the offending line,
 * so a 403 whose localized message matches no English keyword is instead
 * treated as account-wide and cancels the run.
 */
export function isModerationBlock(
  status: number | null,
  errorCode: string | undefined,
  errorMessage: string,
): boolean {
  if (errorCode === "CONTENT_FILTER_TRIGGERED") {
    return true;
  }

  if (status === 403) {
    const normalized = errorMessage.toLowerCase();
    return (
      normalized.includes("content filter") ||
      normalized.includes("moderation") ||
      normalized.includes("safety") ||
      normalized.includes("policy") ||
      normalized.includes("flagged")
    );
  }

  return false;
}
