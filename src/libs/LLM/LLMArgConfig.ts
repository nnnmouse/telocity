import type { ConfigMap } from "../types/types.ts";
import type { LLM } from "./LLM.ts";

import { simpleTemplate } from "../core/CLI.ts";
import { x, createError } from "../core/context.ts";
import { V } from "../core/validators.ts";
import { type LLMConfigurableProps } from "../types/LLMTypes.ts";
import { isValidReasoningEffort } from "./LLMReasoningEffort.ts";

let _ARG_CONFIG: ConfigMap<LLM & LLMConfigurableProps, LLMConfigurableProps>;
/**
 * Declarative validation registry for `LLM` constructor options, consumed by
 * `resolveConfig` at construction. Each entry names the target property and
 * validates it; options absent from the map are skipped, not rejected. Entries
 * with `getValue` unwrap a `ConfigParam` only for validation — the raw tuple is
 * what gets stored, so tuple/role handling stays in `LLM`. `LLMJSONLBatcher`
 * keeps its own one-entry map for `lastIndex` instead of extending this one.
 * The map is memoized after the first call, so its validators keep the messages
 * of the locale that built it.
 *
 * Timeout bounds are minutes, capped at the 32-bit `setTimeout` ceiling
 * (2^31 - 1 ms) so a larger value is rejected rather than clamped.
 */
export function getArgConfig() {
  if (_ARG_CONFIG) {
    return _ARG_CONFIG;
  }
  const { a } = x;

  const validateImageArray = (val: unknown): asserts val is string[] => {
    if (!Array.isArray(val)) {
      throw createError(
        simpleTemplate(a.s.e.v.invalidImageArray, {
          Value: String(val),
        }),
        { code: "INVALID_TYPE" },
      );
    }
    for (const item of val) {
      if (typeof item !== "string" || !item.startsWith("data:")) {
        const truncated =
          typeof item === "string"
            ? `${item.substring(0, 70)}...`
            : String(item);
        throw createError(
          simpleTemplate(a.s.e.v.invalidDataURI, { Value: truncated }),
          {
            code: "INVALID_DATA_URI",
          },
        );
      }
    }
  };

  _ARG_CONFIG = {
    chunkSize: {
      prop: "chunkSize" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { minExclusive: 0, max: 500000, integer: true },
        a.s.e.v.invalidChunkSize,
        "INVALID_CHUNK_SIZE",
        "{{ .ChunkSize }}",
      ),
    },
    batchSize: {
      prop: "batchSize" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { minExclusive: 0, max: 1000, integer: true },
        a.s.e.v.invalidBatchSize,
        "INVALID_BATCH_SIZE",
        "{{ .BatchSize }}",
      ),
    },
    parallel: {
      prop: "parallel" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { minExclusive: 0, max: 128, integer: true },
        a.s.e.v.invalidParallelSize,
        "INVALID_PARALLEL_SIZE",
        "{{ .Parallel }}",
      ),
    },
    url: {
      prop: "url" as keyof (LLM & LLMConfigurableProps),
      validate: V.str(
        { notEmpty: true },
        a.s.e.v.invalidURL,
        "INVALID_URL",
        "{{ .URL }}",
        { fn: (v) => v.startsWith("http://") || v.startsWith("https://") },
        a.s.e.v.invalidURLScheme,
        "INVALID_URL_SCHEME",
        "{{ .URL }}",
      ),
    },
    endpoint: {
      // Kept in sync with `Endpoints` by hand; an endpoint added to the union
      // but missing here is rejected by this validator.
      prop: "endpoint" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (
          val !== undefined &&
          val !== "chatcompletions" &&
          val !== "completions" &&
          val !== "responses" &&
          val !== "deepseek" &&
          val !== "openrouter-chat" &&
          val !== "openrouter-responses"
        ) {
          throw createError(
            simpleTemplate(a.s.e.lllm.invalidEndpoint, {
              Endpoint: String(val),
              Available:
                "chatcompletions, completions, responses, deepseek, openrouter-chat, openrouter-responses",
            }),
            { code: "INVALID_ENDPOINT" },
          );
        }
      },
    },
    thinking: {
      prop: "thinking" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_THINKING_TYPE" },
          );
        }
        const type = (val as { type: unknown }).type;
        if (type !== "enabled" && type !== "disabled") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_THINKING_VALUE" },
          );
        }
      },
    },
    apiKey: {
      prop: "apiKey" as keyof (LLM & LLMConfigurableProps),
      validate: V.str(
        {},
        a.s.e.v.invalidAPIKey,
        "INVALID_API_KEY",
        "{{ .APIKey }}",
      ),
    },
    images: {
      // Only inline `data:` URIs are accepted; callers must load files/media
      // into data URIs before they reach the constructor.
      prop: "images" as keyof (LLM & LLMConfigurableProps),
      validate: validateImageArray,
    },
    audio: {
      prop: "audio" as keyof (LLM & LLMConfigurableProps),
      // Only the presence of `data` and `format` is checked; the values pass
      // through to the payload as-is.
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object" || !("data" in val) || !("format" in val)) {
          throw createError(a.s.e.v.invalidAudioOption, {
            code: "INVALID_AUDIO",
          });
        }
      },
    },
    rpm: {
      prop: "rpm" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { minExclusive: 0 },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "rpm" }),
        "INVALID_RPM_VALUE",
      ),
    },
    retryDelay: {
      prop: "retryDelay" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { min: 0 },
        a.s.e.v.invalidDelayValue,
        "INVALID_RETRY_DELAY_VALUE",
      ),
    },
    maxAttempts: {
      prop: "maxAttempts" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { min: 1, integer: true },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "maxAttempts" }),
        "INVALID_MAX_ATTEMPTS",
      ),
    },
    maxFail: {
      prop: "maxFail" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { min: 0, integer: true },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "maxFail" }),
        "INVALID_MAX_FAIL_VALUE",
      ),
    },
    tempValues: {
      prop: "tempValues" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (!Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidTempValues, {
              Value: String(val),
            }),
            { code: "INVALID_TEMP_VALUES_TYPE" },
          );
        }
        for (const item of val) {
          if (
            typeof item !== "number" ||
            !Number.isFinite(item) ||
            item < 0 ||
            item > 2
          ) {
            throw createError(
              simpleTemplate(a.s.e.v.invalidTempValueRange, {
                Value: String(item),
              }),
              { code: "INVALID_TEMP_VALUE" },
            );
          }
        }
      },
    },
    model: {
      prop: "model" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.str(
        {},
        a.s.e.v.invalidModel,
        "INVALID_MODEL",
        "{{ .Model }}",
      ),
    },
    temperature: {
      prop: "temperature" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: 0, max: 2 },
        a.s.e.v.invalidTemperatureRange,
        "INVALID_TEMPERATURE_RANGE",
      ),
    },
    top_p: {
      prop: "top_p" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: 0, max: 1 },
        a.s.e.v.invalidTopPRange,
        "INVALID_TOP_P_RANGE",
      ),
    },
    top_k: {
      prop: "top_k" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: 0, integer: true },
        a.s.e.v.invalidTopKRange,
        "INVALID_TOP_K_RANGE",
      ),
    },
    presence_penalty: {
      prop: "presence_penalty" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: -2, max: 2 },
        a.s.e.v.invalidPenaltyRange,
        "INVALID_PENALTY_RANGE",
      ),
    },
    seed: {
      prop: "seed" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: 1, integer: true },
        a.s.e.v.seedMustBePositiveInteger,
        "INVALID_SEED",
      ),
    },
    hardTimeout: {
      prop: "hardTimeout" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { min: 0.1, max: Math.floor(2147483647 / 60000) },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "hardTimeout" }),
        "INVALID_HARD_TIMEOUT",
      ),
    },
    idleTimeout: {
      prop: "idleTimeout" as keyof (LLM & LLMConfigurableProps),
      validate: V.num(
        { min: 0.001, max: Math.floor(2147483647 / 60000) },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "idleTimeout" }),
        "INVALID_IDLE_TIMEOUT",
      ),
    },
    reasoning_effort: {
      /* official v1/chat/completions */
      prop: "reasoning_effort" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (!isValidReasoningEffort(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: String(val),
            }),
            { code: "INVALID_REASONING_EFFORT" },
          );
        }
      },
    },
    chat_template_kwargs: {
      /* llama */
      prop: "chat_template_kwargs" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object" || Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_KWARGS_TYPE" },
          );
        }
        const kwargs = val as Record<string, unknown>;
        if ("reasoning_effort" in kwargs) {
          /* gptoss */
          const effort = kwargs["reasoning_effort"];
          if (!isValidReasoningEffort(effort)) {
            throw createError(
              simpleTemplate(a.s.e.v.invalidOption, {
                Value: JSON.stringify(val),
              }),
              { code: "INVALID_REASONING_EFFORT" },
            );
          }
        }
        if ("enable_thinking" in kwargs) {
          /* Alibaba Cloud */
          if (typeof kwargs["enable_thinking"] !== "boolean") {
            throw createError(
              simpleTemplate(a.s.e.v.invalidOption, {
                Value: JSON.stringify(val),
              }),
              { code: "INVALID_ENABLE_THINKING" },
            );
          }
        }
        if ("conversational_mode" in kwargs) {
          /* Nemotron */
          if (typeof kwargs["conversational_mode"] !== "boolean") {
            throw createError(
              simpleTemplate(a.s.e.v.invalidOption, {
                Value: JSON.stringify(val),
              }),
              { code: "INVALID_CONVERSATIONAL_MODE" },
            );
          }
        }
        if ("preserve_thinking" in kwargs) {
          /* Nemotron */
          if (typeof kwargs["preserve_thinking"] !== "boolean") {
            throw createError(
              simpleTemplate(a.s.e.v.invalidOption, {
                Value: JSON.stringify(val),
              }),
              { code: "INVALID_PRESERVE_THINKING" },
            );
          }
        }
      },
    },
    reasoning: {
      /* official v1/responses */
      prop: "reasoning" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_REASONING_TYPE" },
          );
        }
        if (!("effort" in val)) {
          return;
        }
        const effort = (val as { effort: unknown }).effort;
        if (!isValidReasoningEffort(effort)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_REASONING_EFFORT" },
          );
        }
      },
    },
    include: {
      // v1/responses
      prop: "include" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (!Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_INCLUDE_TYPE" },
          );
        }
        for (const item of val) {
          if (typeof item !== "string") {
            throw createError(
              simpleTemplate(a.s.e.v.invalidOption, {
                Value: JSON.stringify(item),
              }),
              { code: "INVALID_INCLUDE_VALUE" },
            );
          }
        }
      },
    },
    enable_thinking: {
      /* Alibaba Cloud */
      prop: "enable_thinking" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.bool(
        { strictTrueFalse: true },
        simpleTemplate(a.s.e.v.invalidOption, {
          Value: "enable_thinking",
        }),
        "INVALID_ENABLE_THINKING",
      ),
    },
    response_format: {
      prop: "response_format" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object" || Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_RESPONSE_FORMAT_TYPE" },
          );
        }
      },
    },
    grammar: {
      prop: "grammar" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "string") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_GRAMMAR_TYPE" },
          );
        }
      },
    },
    provider: {
      /* openrouter exclusive */
      prop: "provider" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      // Only the container shape is checked; OpenRouter-specific provider keys
      // pass through unvalidated to the request body.
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object" || Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "provider",
            }),
            { code: "INVALID_PROVIDER_TYPE" },
          );
        }
      },
    },
    injectORSessionId: {
      /* openrouter exclusive */
      prop: "injectORSessionId" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "injectORSessionId",
            }),
            { code: "INVALID_OPTION" },
          );
        }
      },
    },
    session_id: {
      /* openrouter exclusive */
      prop: "session_id" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      // OpenRouter grouping label; only the string type is checked, so an
      // explicit value may exceed `buildSessionId`'s 40-character budget.
      validate: V.str({}, a.s.e.v.invalidSessionId, "INVALID_SESSION_ID"),
    },
    thinking_budget_tokens: {
      /* llama */
      prop: "thinking_budget_tokens" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: -1, integer: true },
        simpleTemplate(a.s.e.v.invalidOption, {
          Value: "thinking_budget_tokens",
        }),
        "INVALID_THINKING_BUDGET",
      ),
    },
    reasoning_control: {
      /* llama */
      prop: "reasoning_control" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.bool(
        { strictTrueFalse: true },
        simpleTemplate(a.s.e.v.invalidOption, { Value: "reasoning_control" }),
        "INVALID_REASONING_CONTROL",
      ),
    },
    max_tokens: {
      prop: "max_tokens" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.num(
        { min: 1, integer: true },
        a.s.e.v.invalidMaxTokensRange,
        "INVALID_MAX_TOKENS",
      ),
    },
    systemPrompt: {
      prop: "systemPrompt" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.str({}, a.s.e.v.invalidPrompt, "INVALID_PROMPT"),
    },
    prependPrompt: {
      prop: "prependPrompt" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.str({}, a.s.e.v.invalidPrompt, "INVALID_PROMPT"),
    },
    prefill: {
      prop: "prefill" as keyof (LLM & LLMConfigurableProps),
      getValue: V.getValueFromArray(a.s.e.v.invalidArgArray, "INVALID_ARRAY"),
      validate: V.str({}, a.s.e.v.invalidPrompt, "INVALID_PROMPT"),
    },
    stripEmpty: {
      prop: "stripEmpty" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "stripEmpty",
            }),
            { code: "INVALID_STRIP_EMPTY" },
          );
        }
      },
    },
    markdownBrainRot: {
      prop: "markdownBrainRot" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "markdownBrainRot",
            }),
            { code: "INVALID_MDBR" },
          );
        }
      },
    },
    failureMeansDeath: {
      prop: "failureMeansDeath" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "failureMeansDeath",
            }),
            { code: "INVALID_FAILURE_MEANS_DEATH" },
          );
        }
      },
    },
    forceStream: {
      prop: "forceStream" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidOption, {
              Value: "forceStream",
            }),
            { code: "INVALID_FORCE_STREAM" },
          );
        }
      },
    },
    extra_body: {
      prop: "extra_body" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val === undefined || val === null) {
          return;
        }
        if (typeof val !== "object" || Array.isArray(val)) {
          throw createError(
            simpleTemplate(a.s.e.v.invalidExtraBodyType, {
              Value: JSON.stringify(val),
            }),
            { code: "INVALID_EXTRA_BODY" },
          );
        }
      },
    },
    allowH2: {
      prop: "allowH2" as keyof (LLM & LLMConfigurableProps),
      validate: (val: unknown) => {
        if (val !== undefined && typeof val !== "boolean") {
          throw createError(
            simpleTemplate(a.s.e.v.invalidAllowH2, {
              Value: String(val),
            }),
            { code: "INVALID_ALLOW_H2" },
          );
        }
      },
    },
  };
  return _ARG_CONFIG;
}
