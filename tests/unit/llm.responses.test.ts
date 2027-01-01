import { beforeAll, describe, expect, test } from "vitest";

import type {
  Message,
  ParsedStreamChunk,
  StrategyContext,
} from "../../src/libs/types/LLMTypes.ts";

import { ReasoningTracker } from "../../src/libs/LLM/LLMutils.ts";
import { ResponsesStrategy } from "../../src/libs/LLM/OpenAIStrategy.ts";
import { initTest } from "../testutils.ts";

function makeContext(
  overrides: Partial<StrategyContext> = {},
): StrategyContext {
  return {
    commonParams: {},
    reasoningTracker: new ReasoningTracker(),
    ...overrides,
  };
}

function chunk(json: string): ParsedStreamChunk {
  return JSON.parse(json) as ParsedStreamChunk;
}

/**
 * `ResponsesStrategy` wire contract: SSE chunks rebuilt into a responses body,
 * payload shaping (system prompts to `instructions`, prefill last), and the
 * completed-body text rewrite.
 */
describe("ResponsesStrategy accumulator", () => {
  beforeAll(async () => {
    await initTest();
  });

  // Shared across the tests below: the strategy is stateless, so per-request
  // state lives only in the accumulator and the `StrategyContext`.
  const strategy = new ResponsesStrategy();

  test("starts from a completed, empty responses object", () => {
    const acc = strategy.createAccumulator([], makeContext());

    expect(acc).toMatchObject({
      id: "",
      object: "response",
      model: "",
      status: "completed",
      output: [],
      usage: null,
    });
    expect(typeof acc.created_at).toBe("number");
  });

  test("merges top-level and nested response metadata", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);

    strategy.accumulateChunk(
      acc,
      chunk('{"id":"resp-1","model":"m","usage":{"input_tokens":3}}'),
      ctx,
    );
    strategy.accumulateChunk(
      acc,
      chunk(
        '{"response":{"id":"resp-2","model":"m2","created_at":1700000000,"status":"in_progress","usage":{"output_tokens":4},"output":[{"type":"message","content":[]}]}}',
      ),
      ctx,
    );

    expect(acc).toMatchObject({
      id: "resp-2",
      model: "m2",
      created_at: 1700000000,
      status: "in_progress",
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    expect(acc.output).toEqual([{ type: "message", content: [] }]);
  });

  test("updates completed output items in place instead of duplicating them", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);

    const call = (args: string): ParsedStreamChunk =>
      chunk(
        JSON.stringify({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: "call-1",
            name: "tool",
            arguments: args,
          },
        }),
      );

    strategy.accumulateChunk(acc, call("{}"), ctx);
    strategy.accumulateChunk(acc, call('{"a":1}'), ctx);

    expect(acc.output).toHaveLength(1);
    expect(acc.output[0]).toMatchObject({ arguments: '{"a":1}' });
  });

  test("ignores output items that are not reasoning or function calls", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);

    strategy.accumulateChunk(
      acc,
      chunk(
        '{"type":"response.output_item.done","item":{"type":"message","content":[]}}',
      ),
      ctx,
    );

    expect(acc.output).toEqual([]);
  });

  test("finalizes an empty accumulator from the streamed text and reasoning", () => {
    const ctx = makeContext();
    ctx.reasoningTracker.appendUnencrypted("thought");
    const acc = strategy.createAccumulator([], ctx);

    const final = strategy.finalizeAccumulator(acc, "answer", ctx);

    expect(final).toMatchObject({
      output: [
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "thought" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "answer" }],
        },
      ],
    });
  });

  test("finalizes without a reasoning item when none was streamed", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);

    const final = strategy.finalizeAccumulator(acc, "answer", ctx);

    expect(final).toMatchObject({
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "answer" }],
        },
      ],
    });
  });

  test("keeps already accumulated output during finalization", () => {
    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);
    strategy.accumulateChunk(
      acc,
      chunk(
        '{"output":[{"type":"message","content":[{"type":"output_text","text":"kept"}]}]}',
      ),
      ctx,
    );

    const final = strategy.finalizeAccumulator(acc, "ignored", ctx);
    expect(final).toMatchObject({
      output: [{ content: [{ text: "kept" }] }],
    });
  });
});

describe("ResponsesStrategy payload", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new ResponsesStrategy();

  test("lifts system messages into joined instructions", () => {
    const stringSystem = strategy.buildPayload(
      [
        { role: "system", content: "first" },
        { role: "system", content: "second" },
        { role: "user", content: "hi" },
      ],
      makeContext(),
      false,
    );
    expect(stringSystem.instructions).toBe("first\nsecond");

    const structuredSystem = strategy.buildPayload(
      [{ role: "system", content: [{ type: "text", text: "ignored" }] }],
      makeContext(),
      true,
    );
    expect(structuredSystem.instructions).toBe("System Prompt");
    expect(structuredSystem.stream).toBe(true);
    expect(structuredSystem.store).toBe(false);
  });

  test("maps tool results and user content parts", () => {
    const payload = strategy.buildPayload(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AAAA" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call-1",
          content: [{ type: "text", text: "ok" }],
        },
      ],
      makeContext(),
      false,
    );

    const input = payload.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "look" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      ],
    });
    expect(input[1]).toMatchObject({
      type: "function_call_output",
      call_id: "call-1",
      output: JSON.stringify([{ type: "text", text: "ok" }]),
    });
  });

  test("replays assistant reasoning and tool calls as responses items", () => {
    const assistantWithReasoning: Message = {
      role: "assistant",
      content: "",
      reasoning_content: "because",
      encrypted_reasoning: "enc",
      reasoning_summary: "summary",
    };

    const payload = strategy.buildPayload(
      [assistantWithReasoning],
      makeContext(),
      false,
    );
    const input = payload.input as Array<Record<string, unknown>>;

    expect(input).toHaveLength(1);
    expect(input[0]).toMatchObject({
      type: "reasoning",
      encrypted_content: "enc",
      content: [{ type: "reasoning_text", text: "because" }],
      summary: [{ type: "summary_text", text: "summary" }],
    });

    const encryptedOnly = strategy.buildPayload(
      [{ role: "assistant", content: "", encrypted_reasoning: "enc" }],
      makeContext(),
      false,
    );
    expect(
      (encryptedOnly.input as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      type: "reasoning",
      summary: [],
    });

    const withTools = strategy.buildPayload(
      [
        {
          role: "assistant",
          content: "calling",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "f", arguments: "{}" },
            },
          ],
        },
      ],
      makeContext(),
      false,
    );
    const toolInput = withTools.input as Array<Record<string, unknown>>;
    expect(toolInput).toHaveLength(2);
    expect(toolInput[1]).toMatchObject({
      type: "function_call",
      call_id: "call-1",
      name: "f",
      arguments: "{}",
    });
  });

  test("keeps empty assistant turns addressable and appends prefill content", () => {
    const emptyAssistant = strategy.buildPayload(
      [{ role: "assistant", content: "" }],
      makeContext(),
      false,
    );
    expect(emptyAssistant.input).toEqual([
      { type: "message", role: "assistant", content: [] },
    ]);

    const withPrefill = strategy.buildPayload(
      [{ role: "user", content: "hi" }],
      makeContext({ prefill: [true, "Sure"] }),
      false,
    );
    const input = withPrefill.input as Array<Record<string, unknown>>;
    expect(input.at(-1)).toMatchObject({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Sure" }],
    });
  });
});

describe("ResponsesStrategy stream parsing", () => {
  beforeAll(async () => {
    await initTest();
  });

  const strategy = new ResponsesStrategy();

  test("surfaces mid-stream failures", () => {
    expect(() =>
      strategy.parseChunk(
        chunk(
          '{"type":"response.failed","response":{"error":{"message":"boom"}}}',
        ),
        makeContext(),
      ),
    ).toThrow("boom");

    expect(() =>
      strategy.parseChunk(
        chunk('{"type":"error","error":{"code":500}}'),
        makeContext(),
      ),
    ).toThrow(/500/);
  });

  test("emits text, refusal and reasoning deltas", () => {
    expect(
      strategy.parseChunk(
        chunk('{"type":"response.output_text.delta","delta":"Hi"}'),
        makeContext(),
      ),
    ).toEqual([{ text: "Hi", kind: "delta" }]);

    expect(
      strategy.parseChunk(
        chunk('{"type":"response.refusal.delta","delta":"No"}'),
        makeContext(),
      ),
    ).toEqual([{ text: "No", kind: "delta" }]);

    const ctx = makeContext();
    expect(
      strategy.parseChunk(
        chunk('{"type":"response.reasoning_text.delta","delta":"why"}'),
        ctx,
      ),
    ).toEqual([{ text: "why", kind: "reasoning" }]);
    expect(ctx.reasoningTracker).toMatchObject({ unencrypted: "why" });
  });

  test("emits completed text as conditional content", () => {
    expect(
      strategy.parseChunk(
        chunk('{"type":"response.output_text.done","text":"final"}'),
        makeContext(),
      ),
    ).toEqual([{ text: "final", kind: "conditional" }]);
  });

  test("maps output items and output arrays to text chunks", () => {
    expect(
      strategy.parseChunk(
        chunk(
          '{"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"whole"}]}}',
        ),
        makeContext(),
      ),
    ).toEqual([{ text: "whole", kind: "output" }]);

    const reasoning = makeContext();
    expect(
      strategy.parseChunk(
        chunk(
          '{"type":"response.output_item.added","item":{"type":"reasoning","content":[{"type":"reasoning_text","text":"step"}]}}',
        ),
        reasoning,
      ),
    ).toEqual([{ text: "step", kind: "reasoning_output" }]);

    expect(
      strategy.parseChunk(
        chunk(
          '{"output":[{"type":"message","content":[{"type":"output_text","text":"list"}]}]}',
        ),
        makeContext(),
      ),
    ).toEqual([{ text: "list", kind: "output" }]);
  });

  test("falls back to chat completions deltas and accumulates when wired", () => {
    expect(
      strategy.parseChunk(
        chunk('{"choices":[{"delta":{"content":"legacy"}}]}'),
        makeContext(),
      ),
    ).toEqual([{ text: "legacy", kind: "delta" }]);

    const ctx = makeContext();
    const acc = strategy.createAccumulator([], ctx);
    strategy.parseChunk(
      chunk(
        '{"type":"response.output_item.done","item":{"type":"function_call","call_id":"c1","name":"f","arguments":"{}"}}',
      ),
      { ...ctx, accumulator: acc },
    );
    expect(acc.output).toHaveLength(1);
  });

  test("rewrites only assistant output text in a completed body", () => {
    const body = {
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "raw" }],
        },
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "keep" }],
        },
      ],
    };

    expect(strategy.updateResponseContent(body, "formatted")).toMatchObject({
      output: [
        { content: [{ type: "output_text", text: "formatted" }] },
        { content: [{ type: "reasoning_text", text: "keep" }] },
      ],
    });
  });
});
