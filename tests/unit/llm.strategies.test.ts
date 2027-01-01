import { beforeAll, describe, expect, test } from "vitest";

import type {
  ParsedStreamChunk,
  StrategyContext,
} from "../../src/libs/types/LLMTypes.ts";

import {
  ReasoningTracker,
  resolveStrategy,
} from "../../src/libs/LLM/LLMutils.ts";
import {
  ChatCompletionsStrategy,
  CompletionsStrategy,
  ResponsesStrategy,
} from "../../src/libs/LLM/OpenAIStrategy.ts";
import {
  checkOpenAIError,
  processSseStreamBuffer,
  recoverOpenAITrailingBuffer,
} from "../../src/libs/LLM/OpenAIStrategyCommons.ts";
import { DeepSeekStrategy } from "../../src/libs/LLMAPI/deepseek/DeepSeekStrategy.ts";
import { initTest } from "../testutils.ts";

/**
 * Per-request context double: empty common params and a fresh
 * `ReasoningTracker` per call, with overrides for the delta gate, prefill,
 * previous reasoning, or accumulator. Spread copies share that tracker.
 */
function makeContext(
  overrides: Partial<StrategyContext> = {},
): StrategyContext {
  return {
    commonParams: {},
    reasoningTracker: new ReasoningTracker(),
    ...overrides,
  };
}

/** Stream chunks arrive as JSON text, so parse them the way the runtime does. */
function chunk(json: string): ParsedStreamChunk {
  return JSON.parse(json) as ParsedStreamChunk;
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
 * Backend-strategy surface behavior: SSE framing, EOF recovery, payload error
 * codes, legacy completions, DeepSeek shaping, endpoint mapping. Invalid JSON
 * in a complete event fails the stream; an EOF fragment is dropped quietly.
 */
describe("SSE stream framing (processSseStreamBuffer)", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new ChatCompletionsStrategy();

  test("emits content deltas from consecutive data events", () => {
    const res = processSseStreamBuffer(
      strategy,
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n',
      makeContext(),
    );

    expect(res.chunks).toEqual([
      { text: "Hel", kind: "delta" },
      { text: "lo", kind: "delta" },
    ]);
    expect(res.done).toBe(true);
    expect(res.remainingBuffer).toBe("");
  });

  test("skips comments, blank events and events without data lines", () => {
    const res = processSseStreamBuffer(
      strategy,
      ': keep-alive\n\nevent: ping\n\ndata: {"choices":[{"delta":{"content":"A"}}]}\n\n',
      makeContext(),
    );

    expect(res.chunks).toEqual([{ text: "A", kind: "delta" }]);
  });

  test("preserves an incomplete trailing event for the next chunk", () => {
    const pending = 'data: {"choices":[{"delta":{"content":"partial"}}]}';
    const res = processSseStreamBuffer(strategy, pending, makeContext());

    expect(res.chunks).toEqual([]);
    expect(res.remainingBuffer).toBe(pending);
    expect(res.done).toBe(false);
  });

  test("reports reasoning deltas and records them on the tracker", () => {
    const ctx = makeContext();
    const res = processSseStreamBuffer(
      strategy,
      'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
      ctx,
    );

    expect(res.chunks).toEqual([{ text: "thinking", kind: "reasoning" }]);
    expect(ctx.reasoningTracker).toMatchObject({ unencrypted: "thinking" });
    expect(ctx.emittedAnyDelta).toBe(true);
  });

  test("suppresses conditional message content once a delta has been emitted", () => {
    const fresh = makeContext();
    const first = processSseStreamBuffer(
      strategy,
      'data: {"choices":[{"message":{"content":"whole"}}]}\n\n',
      fresh,
    );
    expect(first.chunks).toEqual([{ text: "whole", kind: "output" }]);

    const afterDelta = makeContext({ emittedAnyDelta: true });
    const second = processSseStreamBuffer(
      strategy,
      'data: {"choices":[{"message":{"content":"whole"}}]}\n\n',
      afterDelta,
    );
    expect(second.chunks).toEqual([]);
  });

  test("throws a wrapping error for malformed event data", () => {
    const err = errorFrom(() =>
      processSseStreamBuffer(strategy, "data: {not json}\n\n", makeContext()),
    );

    expect(err.message.length).toBeGreaterThan(0);
    expect(err.cause).toBeInstanceOf(SyntaxError);
  });

  test("surfaces inline error events from the API", () => {
    const atEventStart = errorFrom(() =>
      processSseStreamBuffer(
        strategy,
        '{"error":{"message":"quota exceeded"}}\n\n',
        makeContext(),
      ),
    );
    expect(atEventStart.message).toBe("quota exceeded");

    const asData = errorFrom(() =>
      processSseStreamBuffer(
        strategy,
        'data: {"error":{"message":"rate limited"}}\n\n',
        makeContext(),
      ),
    );
    expect(asData.message).toBe("rate limited");
  });

  test("maps terminal finish reasons and incomplete responses to error codes", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        'data: {"choices":[{"finish_reason":"length"}]}\n\n',
        "MAX_TOKENS_REACHED",
      ],
      [
        'data: {"choices":[{"finish_reason":"content_filter"}]}\n\n',
        "CONTENT_FILTER_TRIGGERED",
      ],
      [
        'data: {"choices":[{"finish_reason":"error"}]}\n\n',
        "STREAM_TERMINATED",
      ],
      [
        'data: {"response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
        "MAX_TOKENS_REACHED",
      ],
      [
        'data: {"response":{"status":"incomplete","incomplete_details":{"reason":"max_tokens"}}}\n\n',
        "MAX_TOKENS_REACHED",
      ],
      [
        'data: {"response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n',
        "CONTENT_FILTER_TRIGGERED",
      ],
    ];

    for (const [buffer, expected] of cases) {
      const err = errorFrom(() =>
        processSseStreamBuffer(strategy, buffer, makeContext()),
      );
      if (expected === "STREAM_TERMINATED") {
        expect(err.message.length).toBeGreaterThan(0);
      } else {
        expect(err.code, buffer).toBe(expected);
      }
    }
  });

  test("stops at response.done without treating it as content", () => {
    const res = processSseStreamBuffer(
      strategy,
      'data: {"type":"response.done"}\n\ndata: {"choices":[{"delta":{"content":"late"}}]}\n\n',
      makeContext(),
    );

    expect(res.done).toBe(true);
    expect(res.chunks).toEqual([]);
  });
});

describe("trailing buffer recovery (recoverOpenAITrailingBuffer)", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new ChatCompletionsStrategy();

  test("returns null for empty or whitespace-only buffers", () => {
    expect(recoverOpenAITrailingBuffer(strategy, "", makeContext())).toBeNull();
    expect(
      recoverOpenAITrailingBuffer(strategy, "  \n\t ", makeContext()),
    ).toBeNull();
  });

  test("recovers content from a truncated final event", () => {
    const res = recoverOpenAITrailingBuffer(
      strategy,
      'data: {"choices":[{"delta":{"content":"tail"}}]}',
      makeContext(),
    );

    expect(res).toEqual({
      chunks: [{ text: "tail", kind: "delta" }],
      done: false,
    });
  });

  test("accepts a bare JSON line and a done signal", () => {
    const bare = recoverOpenAITrailingBuffer(
      strategy,
      '{"choices":[{"delta":{"content":"bare"}}]}',
      makeContext(),
    );
    expect(bare?.chunks).toEqual([{ text: "bare", kind: "delta" }]);

    const done = recoverOpenAITrailingBuffer(
      strategy,
      "data: [DONE]",
      makeContext(),
    );
    expect(done).toEqual({ chunks: [], done: true });
  });

  test("ignores unparseable trailing fragments instead of failing the stream", () => {
    const res = recoverOpenAITrailingBuffer(
      strategy,
      'data: {"choices":[{"delta":{"cont',
      makeContext(),
    );

    expect(res).toEqual({ chunks: [], done: false });
  });

  test("raises API errors and terminal finish reasons with codes", () => {
    const apiError = errorFrom(() =>
      recoverOpenAITrailingBuffer(
        strategy,
        'data: {"error":{"message":"boom"}}',
        makeContext(),
      ),
    );
    expect(apiError.code).toBe("LLM_API_ERROR");
    expect(apiError.message).toBe("boom");

    const truncated = errorFrom(() =>
      recoverOpenAITrailingBuffer(
        strategy,
        'data: {"choices":[{"finish_reason":"length"}]}',
        makeContext(),
      ),
    );
    expect(truncated.code).toBe("MAX_TOKENS_REACHED");

    const filtered = errorFrom(() =>
      recoverOpenAITrailingBuffer(
        strategy,
        'data: {"choices":[{"finish_reason":"content_filter"}]}',
        makeContext(),
      ),
    );
    expect(filtered.code).toBe("CONTENT_FILTER_TRIGGERED");
  });

  test("marks a completed response as done", () => {
    const res = recoverOpenAITrailingBuffer(
      strategy,
      'data: {"type":"response.completed"}',
      makeContext(),
    );

    expect(res?.done).toBe(true);
  });

  test("respects the emitted-delta gate for whole-message content", () => {
    const res = recoverOpenAITrailingBuffer(
      strategy,
      'data: {"choices":[{"message":{"content":"whole"}}]}',
      makeContext({ emittedAnyDelta: true }),
    );

    expect(res?.chunks).toEqual([]);
  });
});

describe("payload error detection (checkOpenAIError)", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("ignores payloads without an error signal", () => {
    for (const payload of [
      null,
      5,
      [],
      {},
      { choices: [] },
      { status: "incomplete" },
    ]) {
      expect(() => checkOpenAIError(payload)).not.toThrow();
    }
  });

  test("surfaces error containers, with and without a message", () => {
    expect(() => checkOpenAIError({ error: { message: "boom" } })).toThrow(
      "boom",
    );
    expect(() => checkOpenAIError({ error: { code: 429 } })).toThrow(/429/);
  });

  test("maps finish reasons and incomplete responses to error codes", () => {
    const length = errorFrom(() =>
      checkOpenAIError({ choices: [{ finish_reason: "length" }] }),
    );
    expect(length.code).toBe("MAX_TOKENS_REACHED");

    const filtered = errorFrom(() =>
      checkOpenAIError({ choices: [{ finish_reason: "content_filter" }] }),
    );
    expect(filtered.code).toBe("CONTENT_FILTER_TRIGGERED");

    const terminated = errorFrom(() =>
      checkOpenAIError({ choices: [{ finish_reason: "error" }] }),
    );
    expect(terminated.message.length).toBeGreaterThan(0);

    const nested = errorFrom(() =>
      checkOpenAIError({
        choices: [{ finish_reason: "stop", error: { message: "nested" } }],
      }),
    );
    expect(nested.message).toBe("nested");

    const incomplete = errorFrom(() =>
      checkOpenAIError({
        status: "incomplete",
        incomplete_details: { reason: "max_tokens" },
      }),
    );
    expect(incomplete.code).toBe("MAX_TOKENS_REACHED");

    const incompleteFiltered = errorFrom(() =>
      checkOpenAIError({
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      }),
    );
    expect(incompleteFiltered.code).toBe("CONTENT_FILTER_TRIGGERED");
  });
});

describe("CompletionsStrategy (legacy /v1/completions)", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new CompletionsStrategy();

  test("accumulates text, metadata and usage across chunks", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);
    expect(acc.choices).toEqual([]);

    strategy.accumulateChunk(
      acc,
      chunk(
        '{"id":"cmpl-1","created":1700000000,"model":"m","usage":{"total_tokens":5},"choices":[{"index":0,"text":"Hel","finish_reason":null}]}',
      ),
      ctx,
    );
    strategy.accumulateChunk(
      acc,
      chunk(
        '{"usage":{"prompt_tokens":2},"choices":[{"index":0,"text":"lo","finish_reason":"stop"},{"index":1,"text":"second"}]}',
      ),
      ctx,
    );

    expect(acc.id).toBe("cmpl-1");
    expect(acc.model).toBe("m");
    expect(acc.created).toBe(1700000000);
    expect(acc.usage).toEqual({ total_tokens: 5, prompt_tokens: 2 });
    expect(acc.choices).toEqual([
      { index: 0, text: "Hello", finish_reason: "stop" },
      { index: 1, text: "second", finish_reason: null },
    ]);
  });

  test("finalizes an empty accumulator with the fallback content", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);

    const final = strategy.finalizeAccumulator(acc, "fallback", ctx);
    expect(final).toMatchObject({
      choices: [{ index: 0, text: "fallback", finish_reason: "stop" }],
    });

    const withChoices = strategy.createAccumulator([], ctx);
    strategy.accumulateChunk(
      withChoices,
      chunk('{"choices":[{"index":0,"text":""}]}'),
      ctx,
    );
    const filled = strategy.finalizeAccumulator(withChoices, "late text", ctx);
    expect(filled).toMatchObject({ choices: [{ text: "late text" }] });
  });

  test("parses text deltas and accumulates them when a context accumulator exists", () => {
    expect(
      strategy.parseChunk(chunk('{"choices":[{"text":"x"}]}'), makeContext()),
    ).toEqual([{ text: "x", kind: "delta" }]);

    expect(
      strategy.parseChunk(chunk('{"choices":[{"text":5}]}'), makeContext()),
    ).toEqual([]);

    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);
    strategy.parseChunk(chunk('{"choices":[{"text":"acc"}]}'), {
      ...ctx,
      accumulator: acc,
    });
    expect(acc.choices).toEqual([
      { index: 0, text: "acc", finish_reason: null },
    ]);
  });

  test("builds a raw prompt from text parts and appends the prefill", () => {
    const payload = strategy.buildPayload(
      [
        { role: "system", content: "S" },
        {
          role: "user",
          content: [
            { type: "text", text: "U" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AAAA" },
            },
          ],
        },
      ],
      makeContext({ prefill: [true, "P"], commonParams: { model: "m" } }),
      true,
    );

    expect(payload).toMatchObject({ prompt: "SUP", stream: true, model: "m" });
  });

  test("rewrites the completed choice text", () => {
    const body = {
      choices: [{ text: "raw" }],
    };

    expect(strategy.updateResponseContent(body, "formatted")).toMatchObject({
      choices: [{ text: "formatted" }],
    });
  });
});

describe("DeepSeekStrategy payload shaping", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new DeepSeekStrategy();
  const messages = [{ role: "user", content: "hi" }] as const;

  test("passes through history and common params without a prefill", () => {
    const payload = strategy.buildPayload(
      [...messages],
      makeContext({ commonParams: { model: "deepseek" } }),
      false,
    );

    expect(payload).toMatchObject({
      messages: [{ role: "user", content: "hi" }],
      model: "deepseek",
      stream: false,
    });
  });

  test("appends a prefixed assistant message for prefill", () => {
    const payload = strategy.buildPayload(
      [...messages],
      makeContext({ prefill: [true, "Sure"] }),
      true,
    );

    expect(payload.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "Sure",
      prefix: true,
    });
  });

  test("replays unencrypted and encrypted reasoning", () => {
    const payload = strategy.buildPayload(
      [...messages],
      makeContext({
        previousReasoning: { unencrypted: "thought", encrypted: "secret" },
      }),
      false,
    );

    expect(payload.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "",
      reasoning_content: "thought",
      encrypted_reasoning: "secret",
    });
    expect(payload.messages.at(-1)).not.toHaveProperty("prefix");
  });
});

describe("resolveStrategy endpoint mapping", () => {
  test("maps every endpoint to its backend strategy", () => {
    expect(resolveStrategy("chatcompletions")).toBeInstanceOf(
      ChatCompletionsStrategy,
    );
    expect(resolveStrategy("completions")).toBeInstanceOf(CompletionsStrategy);
    expect(resolveStrategy("deepseek")).toBeInstanceOf(DeepSeekStrategy);
    expect(resolveStrategy("responses")).toBeInstanceOf(ResponsesStrategy);
  });
});
