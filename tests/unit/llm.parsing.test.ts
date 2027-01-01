import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { ParsedJsonlLine } from "../../src/libs/types/LLMTypes.ts";

import { configInit } from "../../src/libs/core/index.ts";
import {
  ReasoningTracker,
  resolvePromptPreset,
} from "../../src/libs/LLM/LLMutils.ts";
import {
  OpenRouterJSONLStrategy,
  OpenRouterResponsesStrategy,
} from "../../src/libs/LLMAPI/openrouter/OpenRouterStrategy.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

/** Parsed batch records arrive as JSONL text, so feed real JSON strings. */
function parseRecord(record: unknown): ParsedJsonlLine {
  return new OpenRouterJSONLStrategy().parseLine(JSON.stringify(record));
}

function errorFrom(fn: () => void): Error & { code?: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err as Error & { code?: string };
    throw err;
  }
  throw new Error("expected the call to throw");
}

/**
 * OpenRouter batch-result parsing, reasoning output items, attribution headers,
 * and prompt-preset lookup. The preset block alone needs `configInit` and a
 * temp `STATE_DIR`, which keeps this file out of the shared-registry project.
 */
describe("OpenRouter batch response parsing", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("reports transport and payload errors as failed records", () => {
    expect(
      parseRecord({ custom_id: "a", error: { message: "network down" } }),
    ).toMatchObject({ customId: "a", isError: true });

    const statusError = parseRecord({
      custom_id: "b",
      response: {
        status_code: 500,
        body: { error: { message: "server broke" } },
      },
    });
    expect(statusError.isError).toBe(true);
    expect(statusError.text).toContain("500");

    const bodyError = parseRecord({
      custom_id: "c",
      response: { status_code: 200, body: { error: { message: "bad body" } } },
    });
    expect(bodyError.isError).toBe(true);
    expect(bodyError.text).toContain("bad body");
  });

  test("maps terminal finish reasons to failures", () => {
    const finishReason = (reason: string): ParsedJsonlLine =>
      parseRecord({
        custom_id: `f-${reason}`,
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { content: "x" }, finish_reason: reason }],
          },
        },
      });

    for (const reason of ["error", "length", "content_filter"]) {
      const result = finishReason(reason);
      expect(result.isError, reason).toBe(true);
      expect(result.text.length).toBeGreaterThan(0);
    }
  });

  test("maps incomplete responses to failures with the stated reason", () => {
    const incomplete = (reason: string): ParsedJsonlLine =>
      parseRecord({
        custom_id: `i-${reason}`,
        response: {
          status_code: 200,
          body: { status: "incomplete", incomplete_details: { reason } },
        },
      });

    for (const reason of [
      "max_output_tokens",
      "max_tokens",
      "content_filter",
      "failed",
      "cancelled",
    ]) {
      expect(incomplete(reason).isError, reason).toBe(true);
    }

    expect(incomplete("failed").text).toContain("failed");
  });

  test("extracts reasoning and message text from responses output", () => {
    const result = parseRecord({
      custom_id: "resp-1",
      response: {
        status_code: 200,
        body: {
          output: [
            {
              type: "reasoning",
              content: [{ type: "reasoning_text", text: "think" }],
            },
            {
              type: "message",
              content: [
                { type: "output_text", text: "hello" },
                { type: "refusal", text: "ignored" },
              ],
            },
          ],
        },
      },
    });

    expect(result).toEqual({
      customId: "resp-1",
      isError: false,
      text: "hello",
      reasoningText: "think",
    });
  });

  test("resolves chat completions content and every reasoning field flavour", () => {
    const plain = parseRecord({
      custom_id: "chat-1",
      response: {
        status_code: 200,
        body: { choices: [{ message: { content: "hi", reasoning: "why" } }] },
      },
    });
    expect(plain).toMatchObject({ text: "hi", reasoningText: "why" });

    const reasoningContent = parseRecord({
      custom_id: "chat-2",
      response: {
        status_code: 200,
        body: {
          choices: [{ message: { content: "hi", reasoning_content: "rc" } }],
        },
      },
    });
    expect(reasoningContent.reasoningText).toBe("rc");

    const details = parseRecord({
      custom_id: "chat-3",
      response: {
        status_code: 200,
        body: {
          choices: [
            {
              message: {
                content: "hi",
                reasoning_details: [
                  { type: "reasoning.text", text: "from-details" },
                  { type: "trace", text: "skipped" },
                ],
              },
            },
          ],
        },
      },
    });
    expect(details.reasoningText).toBe("from-details");
  });

  test("falls back to legacy text completions and flags unknown shapes", () => {
    const legacy = parseRecord({
      custom_id: "legacy-1",
      response: {
        status_code: 200,
        body: { choices: [{ text: "old style" }] },
      },
    });
    expect(legacy).toEqual({
      customId: "legacy-1",
      isError: false,
      text: "old style",
    });

    const unknown = parseRecord({
      custom_id: "unknown-shape",
      response: { status_code: 200, body: {} },
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("unknown-shape");
  });

  test("reports unparseable lines without throwing", () => {
    expect(new OpenRouterJSONLStrategy().parseLine("{not json")).toMatchObject({
      customId: "unknown",
      isError: true,
    });
  });
});

describe("ReasoningTracker output items", () => {
  test("collects message text and identifies it as content", () => {
    const tracker = new ReasoningTracker();

    expect(
      tracker.processOutputItem({
        type: "message",
        content: [
          { type: "output_text", text: "a" },
          { type: "output_text", text: "b" },
        ],
      }),
    ).toEqual({ text: "ab", isReasoning: false });
  });

  test("collects encrypted, plain and summarized reasoning", () => {
    const tracker = new ReasoningTracker();

    const first = tracker.processOutputItem({
      type: "reasoning",
      encrypted_content: "enc-1",
      content: [{ type: "reasoning_text", text: "step-1" }],
      summary: [{ type: "summary_text", text: "summary" }],
    });
    expect(first).toEqual({ text: "step-1", isReasoning: true });

    tracker.processOutputItem({
      type: "reasoning",
      content: [{ type: "reasoning_text", text: "-step-2" }],
    });

    expect(tracker).toMatchObject({
      encrypted: "enc-1",
      unencrypted: "step-1-step-2",
      summary: "summary",
    });
  });

  test("ignores non-text output items and appends streamed reasoning", () => {
    const tracker = new ReasoningTracker();

    expect(
      tracker.processOutputItem({
        type: "function_call",
        call_id: "call-1",
        name: "tool",
        arguments: "{}",
      }),
    ).toBeNull();

    tracker.appendUnencrypted("delta");
    expect(tracker.unencrypted).toBe("delta");
  });
});

describe("OpenRouter request headers", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("sends the bearer key plus OpenRouter attribution headers", () => {
    const headers = new OpenRouterResponsesStrategy().getHeaders({
      apiKey: "sk-or-test",
    });

    expect(headers["Authorization"]).toBe("Bearer sk-or-test");
    expect(Object.keys(headers)).toEqual(
      expect.arrayContaining(["HTTP-Referer", "X-OpenRouter-Title"]),
    );

    const withoutKey = new OpenRouterResponsesStrategy().getHeaders();
    expect(withoutKey["Authorization"]).toBe("Bearer ");
  });
});

describe("prompt preset resolution", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    // Presets live in config.json, and configInit() creates that file when it
    // is missing, so redirect the state directory into the temp sandbox first.
    testEnv = await setupTestEnvironment();
    await configInit(false);
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("rejects a missing or blank preset with a coded error", () => {
    for (const key of ["__missing_preset__", ""]) {
      const err = errorFrom(() => resolvePromptPreset(key));
      expect(err.code, key).toBe("UNDEFINED_PROMPT_PRESET");
    }
  });
});
