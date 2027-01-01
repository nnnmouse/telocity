import type {
  ToolCallDelta,
  ToolCall,
  BackendStrategy,
  StrategyContext,
  ParsedStreamChunk,
} from "../types/LLMTypes.ts";

import { simpleTemplate } from "../core/CLI.ts";
import { createError, x } from "../core/context.ts";

// internal to the strategy type definitions, do not reuse
// in places other than strategies that inherit from OpenAIStrategy strategies.
// OpenAI-family SSE framing and payload-error classification live here.

export interface ExtendedStreamChunk {
  type?: string;
  delta?: string;
  text?: string;
  id?: string;
  created?: number;
  model?: string;
  system_fingerprint?: string;
  timings?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolCallDelta[];
    };
  }>;
}

export interface ChatChoiceAccumulator {
  index: number;
  message: {
    role: string;
    content: string;
    reasoning_content?: string;
    tool_calls?: ToolCall[];
  };
  finish_reason: string | null;
}

export interface ChatCompletionsAccumulator {
  id: string;
  created: number;
  model: string;
  system_fingerprint: string;
  object: string;
  choices: ChatChoiceAccumulator[];
  usage: Record<string, unknown> | null;
  timings: Record<string, unknown> | null;
}

export interface CompletionChoiceAccumulator {
  index: number;
  text: string;
  finish_reason: string | null;
}

export interface CompletionsAccumulator {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: CompletionChoiceAccumulator[];
  usage: Record<string, unknown> | null;
}

export interface ResponsesAccumulator {
  id: string;
  object: string;
  created_at: number;
  model: string;
  status: string;
  output: Record<string, unknown>[];
  usage: Record<string, unknown> | null;
}

export interface ExtendedResponsesStreamChunk {
  type?: string;
  delta?: string;
  text?: string;
  id?: string;
  model?: string;
  response?: {
    id?: string;
    model?: string;
    created_at?: number;
    status?: string;
    usage?: Record<string, unknown>;
    output?: Record<string, unknown>[];
  };
  usage?: Record<string, unknown>;
  output?: Record<string, unknown>[];
  item?: Record<string, unknown>;
}
/**
 * Bound as the strategy's `processStreamBuffer`; the function form takes the
 * strategy as `this` so it can call `parseChunk`. EOF salvage goes through
 * `commonRecoverTrailingBuffer`, bound as `recoverTrailingBuffer`.
 */
export function commonProcessStreamBuffer(
  this: BackendStrategy,
  buffer: string,
  ctx: StrategyContext,
) {
  return processSseStreamBuffer(this, buffer, ctx);
}
export function commonRecoverTrailingBuffer(
  this: BackendStrategy,
  buffer: string,
  ctx: StrategyContext,
) {
  return recoverOpenAITrailingBuffer(this, buffer, ctx);
}
/**
 * Raises provider-side errors found in a complete (non-streaming) payload.
 * Truncation and content filters become coded errors (`MAX_TOKENS_REACHED`,
 * `CONTENT_FILTER_TRIGGERED`) that callers must rethrow untouched; any other
 * provider error is a plain `Error` that the buffered path's `infer` catches
 * and wraps as `LLM_API_ERROR`.
 */
export function checkOpenAIError(payload: unknown): void {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return;
  }
  const record = payload as Record<string, unknown>;
  if ("error" in record && record["error"]) {
    const errorContainer = record["error"];
    if (typeof errorContainer === "object" && errorContainer !== null) {
      const errRecord = errorContainer as Record<string, unknown>;
      if (typeof errRecord["message"] === "string") {
        throw new Error(errRecord["message"]);
      }
    }
    throw new Error(JSON.stringify(errorContainer));
  }

  if (Array.isArray(record["choices"]) && record["choices"].length > 0) {
    const firstChoice = record["choices"][0] as
      | Record<string, unknown>
      | undefined;
    if (firstChoice) {
      const finishReason = firstChoice["finish_reason"];
      const nestedError = firstChoice["error"] as
        | Record<string, unknown>
        | undefined;

      if (finishReason === "length") {
        throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
          code: "MAX_TOKENS_REACHED",
          immediateExitCode: false,
        });
      }

      if (finishReason === "content_filter") {
        throw createError(x.a.s.e.lllm.contentFilterTriggered, {
          code: "CONTENT_FILTER_TRIGGERED",
          immediateExitCode: false,
        });
      }

      if (finishReason === "error" || nestedError) {
        const message =
          nestedError && typeof nestedError["message"] === "string"
            ? nestedError["message"]
            : x.a.s.e.lllm.streamTerminatedError;
        throw new Error(message);
      }
    }
  }

  if (record["status"] === "incomplete") {
    const incompleteDetails = record["incomplete_details"] as
      | Record<string, unknown>
      | undefined;
    const reason = incompleteDetails?.["reason"];

    if (
      incompleteDetails &&
      (reason === "max_output_tokens" || reason === "max_tokens")
    ) {
      throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
        code: "MAX_TOKENS_REACHED",
        immediateExitCode: false,
      });
    }

    if (incompleteDetails && incompleteDetails["reason"] === "content_filter") {
      throw createError(x.a.s.e.lllm.contentFilterTriggered, {
        code: "CONTENT_FILTER_TRIGGERED",
        immediateExitCode: false,
      });
    }
  }
}

/**
 * Incremental SSE parser for one decoded buffer. Events end at a blank line;
 * `:` comment lines are skipped and multiple `data:` lines are joined with
 * newlines. A part starting with `{` is probed for a provider error: a
 * malformed probe is ignored, while a `data` payload that does not parse
 * fails the stream. `[DONE]`, `response.done`, and `response.completed`
 * terminate the stream and discard anything after them.
 *
 * `conditional`/`output`/`reasoning_output` items are emitted only while
 * `ctx.emittedAnyDelta` is unset; once any delta or reasoning chunk has been
 * streamed, replaying them would duplicate text already sent.
 */
export function processSseStreamBuffer(
  strategy: BackendStrategy,
  buffer: string,
  ctx: StrategyContext,
): {
  chunks: Array<{
    text: string;
    kind: "delta" | "output" | "conditional" | "reasoning" | "reasoning_output";
  }>;
  remainingBuffer: string;
  done?: boolean;
} {
  const chunks: Array<{
    text: string;
    kind: "delta" | "output" | "conditional" | "reasoning" | "reasoning_output";
  }> = [];
  let remainingBuffer = buffer;
  let eventEndIndex: number;
  let done = false;

  while ((eventEndIndex = remainingBuffer.indexOf("\n\n")) >= 0) {
    const part = remainingBuffer.slice(0, eventEndIndex);
    remainingBuffer = remainingBuffer.slice(eventEndIndex + 2);

    if (!part.trim()) continue;

    if (part.trim().startsWith("{")) {
      try {
        const parsedError = JSON.parse(part.trim()) as {
          error?: { message?: string };
        };
        if (parsedError.error) {
          throw new Error(
            parsedError.error.message || JSON.stringify(parsedError.error),
          );
        }
      } catch (err) {
        // Only propagate if it's an API error we explicitly threw.
        // Ignore native SyntaxErrors caused by partial/malformed stream fragments.
        if (err instanceof Error && !(err instanceof SyntaxError)) {
          throw err;
        }
      }
    }

    const lines = part.split("\n");
    let eventData = "";

    for (const line of lines) {
      if (line.trim().startsWith(":")) continue;
      if (line.startsWith("data:")) {
        let value = line.slice(5);
        if (value.startsWith(" ")) {
          value = value.slice(1);
        }
        eventData += (eventData ? "\n" : "") + value;
      }
    }

    if (!eventData) continue;
    if (eventData.trim() === "[DONE]") {
      done = true;
      break;
    }

    let parsed: ParsedStreamChunk;
    try {
      parsed = JSON.parse(eventData) as ParsedStreamChunk;
    } catch (err) {
      throw new Error(
        simpleTemplate(x.a.s.e.lllm.failedToParseStreamChunk, {
          Error: err instanceof Error ? err.message : String(err),
        }),
        { cause: err },
      );
    }

    if (parsed.error) {
      throw new Error(parsed.error.message || JSON.stringify(parsed.error));
    }

    if (parsed.choices?.[0]?.finish_reason === "length") {
      throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
        code: "MAX_TOKENS_REACHED",
        immediateExitCode: false,
      });
    }

    if (parsed.choices?.[0]?.finish_reason === "content_filter") {
      throw createError(x.a.s.e.lllm.contentFilterTriggered, {
        code: "CONTENT_FILTER_TRIGGERED",
        immediateExitCode: false,
      });
    }

    if (
      parsed.response?.status === "incomplete" &&
      (parsed.response?.incomplete_details?.reason === "max_output_tokens" ||
        parsed.response?.incomplete_details?.reason === "max_tokens")
    ) {
      throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
        code: "MAX_TOKENS_REACHED",
        immediateExitCode: false,
      });
    }

    if (
      parsed.response?.status === "incomplete" &&
      parsed.response?.incomplete_details?.reason === "content_filter"
    ) {
      throw createError(x.a.s.e.lllm.contentFilterTriggered, {
        code: "CONTENT_FILTER_TRIGGERED",
        immediateExitCode: false,
      });
    }

    if (parsed.choices?.[0]?.finish_reason === "error") {
      throw new Error(x.a.s.e.lllm.streamTerminatedError);
    }

    const items = strategy.parseChunk(parsed, ctx);

    for (const it of items) {
      if (
        it.kind === "conditional" ||
        it.kind === "output" ||
        it.kind === "reasoning_output"
      ) {
        if (!ctx.emittedAnyDelta) {
          chunks.push({
            text: it.text,
            kind: it.kind === "reasoning_output" ? "reasoning" : "output",
          });
        }
      } else if (it.kind === "reasoning" || it.kind === "delta") {
        ctx.emittedAnyDelta = true;
        chunks.push({ text: it.text, kind: it.kind });
      }
    }

    // response.completed is llama.cpp specific
    if (
      parsed.type === "response.done" ||
      parsed.type === "response.completed"
    ) {
      done = true;
      // A terminal event ends the stream, exactly like a `[DONE]` event.
      // Anything after it belongs to no response and must not be emitted.
      break;
    }
  }

  return { chunks, remainingBuffer, done };
}

/**
 * Last-chance parse for an event that arrived without its terminating blank
 * line (the connection closed after the final chunk). Accepts `data:` lines and
 * bare JSON lines, treats `[DONE]` as the done signal, and reports provider
 * errors, truncation, and content filters with the same codes as the main loop.
 * Malformed trailing fragments are dropped rather than thrown: truncation at
 * EOF is normal.
 */
export function recoverOpenAITrailingBuffer(
  strategy: BackendStrategy,
  buffer: string,
  ctx: StrategyContext,
): {
  chunks: Array<{
    text: string;
    kind: "delta" | "output" | "conditional" | "reasoning" | "reasoning_output";
  }>;
  done?: boolean;
} | null {
  const trimmedBuf = buffer.trim();
  if (!trimmedBuf) return null;

  let doneSignalReceived = false;
  const chunks: Array<{
    text: string;
    kind: "delta" | "output" | "conditional" | "reasoning" | "reasoning_output";
  }> = [];

  const lines = trimmedBuf.split("\n");
  let extractedData = "";

  for (const line of lines) {
    const l = line.trim();
    if (l.startsWith("data:")) {
      const val = l.slice(5).trim();
      if (val === "[DONE]") {
        doneSignalReceived = true;
        break;
      }
      extractedData += val;
    } else if (l.startsWith("{")) {
      extractedData += l;
    }
  }

  if (!doneSignalReceived && extractedData.startsWith("{")) {
    try {
      const parsed = JSON.parse(extractedData) as ParsedStreamChunk;
      if (parsed.error) {
        const errorMsg = parsed.error.message || JSON.stringify(parsed.error);
        const err = new Error(errorMsg) as Error & { code?: string };
        err.code = "LLM_API_ERROR";
        throw err;
      }

      if (parsed.choices?.[0]?.finish_reason === "length") {
        throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
          code: "MAX_TOKENS_REACHED",
          immediateExitCode: false,
        });
      }

      if (parsed.choices?.[0]?.finish_reason === "content_filter") {
        throw createError(x.a.s.e.lllm.contentFilterTriggered, {
          code: "CONTENT_FILTER_TRIGGERED",
          immediateExitCode: false,
        });
      }

      if (
        parsed.response?.status === "incomplete" &&
        (parsed.response?.incomplete_details?.reason === "max_output_tokens" ||
          parsed.response?.incomplete_details?.reason === "max_tokens")
      ) {
        throw createError(x.a.s.e.lllm.maxTokensLimitReached, {
          code: "MAX_TOKENS_REACHED",
          immediateExitCode: false,
        });
      }

      if (
        parsed.response?.status === "incomplete" &&
        parsed.response?.incomplete_details?.reason === "content_filter"
      ) {
        throw createError(x.a.s.e.lllm.contentFilterTriggered, {
          code: "CONTENT_FILTER_TRIGGERED",
          immediateExitCode: false,
        });
      }

      if (parsed.choices?.[0]?.finish_reason === "error") {
        const err = new Error(x.a.s.e.lllm.streamTerminatedError) as Error & {
          code?: string;
        };
        err.code = "LLM_API_ERROR";
        throw err;
      }

      const items = strategy.parseChunk(parsed, ctx);
      for (const it of items) {
        if (
          it.kind === "conditional" ||
          it.kind === "output" ||
          it.kind === "reasoning_output"
        ) {
          if (!ctx.emittedAnyDelta) {
            chunks.push({
              text: it.text,
              kind: it.kind === "reasoning_output" ? "reasoning" : "output",
            });
          }
        } else if (it.kind === "reasoning" || it.kind === "delta") {
          ctx.emittedAnyDelta = true;
          chunks.push({ text: it.text, kind: it.kind });
        }
      }

      if (
        parsed.type === "response.done" ||
        parsed.type === "response.completed"
      ) {
        doneSignalReceived = true;
      }
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        "code" in err &&
        (err.code === "LLM_API_ERROR" ||
          err.code === "MAX_TOKENS_REACHED" ||
          err.code === "CONTENT_FILTER_TRIGGERED")
      ) {
        throw err;
      }
      // Non-critical JSON parse errors on truncated trailing fragments are ignored
    }
  }

  return {
    chunks,
    done: doneSignalReceived,
  };
}
