import { beforeAll, describe, expect, test } from "vitest";

import { getArgConfig } from "../../src/libs/LLM/LLMArgConfig.ts";
import { initTest } from "../testutils.ts";

/**
 * Structural view of a config entry: the suite only needs the property name,
 * the validator, and the optional CLI-array value extractor.
 */
type ArgEntry = {
  prop: string;
  validate: (val: unknown) => void;
  getValue?: (val: unknown) => unknown;
};

function errorFrom(fn: () => void): Error & { code?: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err as Error & { code?: string };
    throw err;
  }
  throw new Error("expected the validator to throw");
}

/**
 * Options that may legitimately be absent from the CLI/config. Their
 * validators must treat `undefined` as "unset" instead of rejecting it.
 */
const UNDEFINED_IS_UNSET = [
  "thinking",
  "audio",
  "tempValues",
  "chat_template_kwargs",
  "reasoning",
  "include",
  "response_format",
  "grammar",
  "provider",
  "injectORSessionId",
  "stripEmpty",
  "markdownBrainRot",
  "failureMeansDeath",
  "forceStream",
  "extra_body",
  "allowH2",
] as const;

/** One representative rejected value per guarded option. */
const INVALID: ReadonlyArray<readonly [string, unknown, string]> = [
  ["chunkSize", 0, "INVALID_CHUNK_SIZE"],
  ["batchSize", 0, "INVALID_BATCH_SIZE"],
  ["parallel", 0, "INVALID_PARALLEL_SIZE"],
  ["url", "", "INVALID_URL"],
  ["url", "ftp://example.com/v1", "INVALID_URL_SCHEME"],
  ["endpoint", "chat", "INVALID_ENDPOINT"],
  ["thinking", "on", "INVALID_THINKING_TYPE"],
  ["thinking", { type: "maybe" }, "INVALID_THINKING_VALUE"],
  ["apiKey", 123, "INVALID_API_KEY"],
  ["images", "nope", "INVALID_TYPE"],
  ["images", ["nope"], "INVALID_DATA_URI"],
  ["audio", {}, "INVALID_AUDIO"],
  ["rpm", 0, "INVALID_RPM_VALUE"],
  ["retryDelay", -1, "INVALID_RETRY_DELAY_VALUE"],
  ["maxAttempts", 0, "INVALID_MAX_ATTEMPTS"],
  ["maxFail", -1, "INVALID_MAX_FAIL_VALUE"],
  ["tempValues", "hot", "INVALID_TEMP_VALUES_TYPE"],
  ["tempValues", [3], "INVALID_TEMP_VALUE"],
  ["model", 123, "INVALID_MODEL"],
  ["temperature", 3, "INVALID_TEMPERATURE_RANGE"],
  ["top_p", 2, "INVALID_TOP_P_RANGE"],
  ["top_k", 1.5, "INVALID_TOP_K_RANGE"],
  ["presence_penalty", 3, "INVALID_PENALTY_RANGE"],
  ["seed", 0, "INVALID_SEED"],
  ["hardTimeout", 0, "INVALID_HARD_TIMEOUT"],
  ["idleTimeout", 0, "INVALID_IDLE_TIMEOUT"],
  ["reasoning_effort", "bogus", "INVALID_REASONING_EFFORT"],
  ["chat_template_kwargs", [], "INVALID_KWARGS_TYPE"],
  [
    "chat_template_kwargs",
    { reasoning_effort: "bogus" },
    "INVALID_REASONING_EFFORT",
  ],
  [
    "chat_template_kwargs",
    { enable_thinking: "yes" },
    "INVALID_ENABLE_THINKING",
  ],
  [
    "chat_template_kwargs",
    { conversational_mode: 1 },
    "INVALID_CONVERSATIONAL_MODE",
  ],
  [
    "chat_template_kwargs",
    { preserve_thinking: 0 },
    "INVALID_PRESERVE_THINKING",
  ],
  ["reasoning", "high", "INVALID_REASONING_TYPE"],
  ["reasoning", { effort: "bogus" }, "INVALID_REASONING_EFFORT"],
  ["include", "reasoning", "INVALID_INCLUDE_TYPE"],
  ["include", [1], "INVALID_INCLUDE_VALUE"],
  ["enable_thinking", "yes", "INVALID_ENABLE_THINKING"],
  ["response_format", [], "INVALID_RESPONSE_FORMAT_TYPE"],
  ["grammar", 1, "INVALID_GRAMMAR_TYPE"],
  ["provider", [], "INVALID_PROVIDER_TYPE"],
  ["injectORSessionId", "yes", "INVALID_OPTION"],
  ["session_id", 123, "INVALID_SESSION_ID"],
  ["thinking_budget_tokens", -2, "INVALID_THINKING_BUDGET"],
  ["reasoning_control", 1, "INVALID_REASONING_CONTROL"],
  ["max_tokens", 0, "INVALID_MAX_TOKENS"],
  ["systemPrompt", 1, "INVALID_PROMPT"],
  ["prependPrompt", 1, "INVALID_PROMPT"],
  ["prefill", 1, "INVALID_PROMPT"],
  ["stripEmpty", "yes", "INVALID_STRIP_EMPTY"],
  ["markdownBrainRot", "yes", "INVALID_MDBR"],
  ["failureMeansDeath", "yes", "INVALID_FAILURE_MEANS_DEATH"],
  ["forceStream", "yes", "INVALID_FORCE_STREAM"],
  ["extra_body", "nope", "INVALID_EXTRA_BODY"],
  ["allowH2", "yes", "INVALID_ALLOW_H2"],
];

/** Typical accepted value per option, proving the guards reject only bad input. */
const VALID: ReadonlyArray<readonly [string, unknown]> = [
  ["chunkSize", 500],
  ["batchSize", 32],
  ["parallel", 4],
  ["url", "https://api.example.com/v1"],
  ["endpoint", "openrouter-responses"],
  ["thinking", { type: "enabled" }],
  ["apiKey", "sk-test"],
  ["images", ["data:image/png;base64,AAAA"]],
  ["audio", { data: "AAAA", format: "wav" }],
  ["rpm", 60],
  ["retryDelay", 0],
  ["maxAttempts", 1],
  ["maxFail", 0],
  ["tempValues", [0.1, 0.7, 1.2]],
  ["model", "qwen"],
  ["temperature", 0.7],
  ["top_p", 0.9],
  ["top_k", 0],
  ["presence_penalty", 0],
  ["seed", 1],
  ["hardTimeout", 0.1],
  ["idleTimeout", 0.001],
  ["reasoning_effort", "xhigh"],
  [
    "chat_template_kwargs",
    {
      reasoning_effort: "high",
      enable_thinking: true,
      conversational_mode: false,
      preserve_thinking: true,
    },
  ],
  ["reasoning", { effort: "max" }],
  ["include", ["reasoning.encrypted_content"]],
  ["enable_thinking", true],
  ["response_format", { type: "json_object" }],
  ["grammar", 'root ::= "a"'],
  ["provider", { order: ["x"] }],
  ["injectORSessionId", false],
  ["session_id", "sess"],
  ["thinking_budget_tokens", 1024],
  ["reasoning_control", false],
  ["max_tokens", 1024],
  ["systemPrompt", "sys"],
  ["prependPrompt", "pre"],
  ["prefill", "Sure"],
  ["stripEmpty", false],
  ["markdownBrainRot", true],
  ["failureMeansDeath", false],
  ["forceStream", true],
  ["extra_body", { foo: 1 }],
  ["allowH2", true],
];

/**
 * The `getArgConfig` registry is the gate every `LLM` option passes through at
 * construction, so these tables are its accepted-shape and error-code spec. An
 * option added without an INVALID and a VALID row goes silently untested.
 */
describe("LLM argument config (getArgConfig)", () => {
  let config: Map<string, ArgEntry>;

  beforeAll(async () => {
    await initTest();
    // The registry is built after `initTest` because it is memoized and reads
    // `x.a` (which throws before the singleton exists) for its messages.
    const entries = Object.entries(getArgConfig()) as Array<
      [string, ArgEntry | undefined]
    >;
    config = new Map(
      entries.filter(
        (pair): pair is [string, ArgEntry] => pair[1] !== undefined,
      ),
    );
  });

  function entry(key: string): ArgEntry {
    const found = config.get(key);
    if (!found) throw new Error(`missing arg config entry: ${key}`);
    return found;
  }

  test("maps every option to a distinct target property", () => {
    expect(config.size).toBeGreaterThan(30);

    const props = [...config.values()].map((item) => item.prop);
    expect(new Set(props).size).toBe(props.length);
    for (const prop of props) {
      expect(typeof prop).toBe("string");
      expect(prop.length).toBeGreaterThan(0);
    }
  });

  test("returns the same cached map on repeated lookups", () => {
    expect(getArgConfig()).toBe(getArgConfig());
  });

  test("rejects invalid values with a stable error code", () => {
    for (const [key, value, code] of INVALID) {
      const err = errorFrom(() => entry(key).validate(value));
      expect(
        err.code,
        `${key} <- ${JSON.stringify(value) ?? String(value)}`,
      ).toBe(code);
      // Errors must carry a human-readable message, not just a code.
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  test("accepts representative valid values", () => {
    for (const [key, value] of VALID) {
      expect(
        () => entry(key).validate(value),
        `${key} <- ${JSON.stringify(value)}`,
      ).not.toThrow();
    }
  });

  test("treats undefined as unset for optional object and boolean options", () => {
    for (const key of UNDEFINED_IS_UNSET) {
      expect(() => entry(key).validate(undefined), key).not.toThrow();
    }
  });

  test("extracts option values from CLI array pairs and rejects malformed ones", () => {
    expect(entry("model").getValue?.([true, "qwen"])).toBe("qwen");

    const err = errorFrom(() => entry("model").getValue?.("qwen"));
    expect(err.code).toBe("INVALID_ARRAY");
  });
});
