/**
 * Strategy adapters for the three OpenAI-compatible wire shapes: chat
 * completions, legacy completions, and responses. Each shapes a payload,
 * decodes provider events, and while streaming owns an accumulator that
 * rebuilds a full response body from deltas for persistence. SSE framing and
 * payload-error checks live in `OpenAIStrategyCommons`, assigned as methods so
 * they can dispatch `parseChunk`. The JSONL codec at the end is the batch
 * transport; its result classifier never throws.
 */
import type {
  BackendStrategy,
  MappableParamKey,
  Message,
  StrategyContext,
  ParsedStreamChunk,
  ChatCompletionsPayload,
  CompletionsPayload,
  ResponsesPayload,
  ResponsesMessage,
  ResponsesInputItem,
  ReasoningOutputItem,
  ResponsesInputContentPart,
  StreamChunkItem,
  JsonlBatchRequest,
  JSONLStrategy,
  ParsedJsonlLine,
} from "../types/index.ts";

import { simpleTemplate, x } from "../core/index.ts";
import { CURRENT_STATE_VERSION } from "../types/index.ts";
import {
  commonProcessStreamBuffer,
  commonRecoverTrailingBuffer,
  checkOpenAIError,
  type ChatCompletionsAccumulator,
  type ExtendedStreamChunk,
  type CompletionsAccumulator,
  type ResponsesAccumulator,
  type ExtendedResponsesStreamChunk,
} from "./OpenAIStrategyCommons.ts";

/**
 * Chat-completions adapter (`/v1/chat/completions`). History is normalized to
 * this endpoint's reasoning carrier, and a prefill becomes a final assistant
 * message, which must remain the last message of the request.
 */
export class ChatCompletionsStrategy implements BackendStrategy {
  public readonly supportedParams: ReadonlyArray<MappableParamKey> = [
    "model",
    "temperature",
    "top_p",
    "top_k",
    "presence_penalty",
    "seed",
    "reasoning_effort", // v1/chat/completions
    "reasoning" /* official v1/responses API */,
    "chat_template_kwargs" /* llama */,
    "enable_thinking" /* Alibaba Cloud */,
    "response_format",
    "grammar" /* llama */,
    "thinking_budget_tokens" /* llama */,
    "reasoning_control" /* llama */,
    "tools",
    "tool_choice",
    "max_tokens",
  ];
  public readonly processStreamBuffer = commonProcessStreamBuffer;
  public readonly recoverTrailingBuffer = commonRecoverTrailingBuffer;
  public readonly checkPayloadError = checkOpenAIError;

  public createAccumulator(
    _messages: Message[],
    _context: StrategyContext,
  ): ChatCompletionsAccumulator {
    return {
      id: "",
      created: 0,
      model: "",
      system_fingerprint: "",
      object: "chat.completion",
      choices: [],
      usage: null,
      timings: null,
    };
  }

  /**
   * Rebuilds the full body from SSE deltas: metadata and usage are merged as
   * they arrive, choices are keyed by `index`, and tool-call deltas by their
   * index (slots are created on demand, then name/arguments appended).
   */
  public accumulateChunk(
    accumulator: unknown,
    chunk: ParsedStreamChunk,
    _context: StrategyContext,
  ): void {
    const acc = accumulator as ChatCompletionsAccumulator;
    const extChunk = chunk as unknown as ExtendedStreamChunk;

    if (extChunk.id) acc.id = extChunk.id;
    if (extChunk.created) acc.created = extChunk.created;
    if (extChunk.model) acc.model = extChunk.model;
    if (extChunk.system_fingerprint)
      acc.system_fingerprint = extChunk.system_fingerprint;

    if (extChunk.timings) {
      acc.timings = { ...(acc.timings || {}), ...extChunk.timings };
    }
    if (extChunk.usage) {
      acc.usage = { ...(acc.usage || {}), ...extChunk.usage };
    }

    if (extChunk.choices && Array.isArray(extChunk.choices)) {
      for (const choice of extChunk.choices) {
        const choiceAsAny = choice as Record<string, unknown>;
        const index =
          typeof choiceAsAny["index"] === "number" ? choiceAsAny["index"] : 0;

        let accChoice = acc.choices.find((c) => c.index === index);
        if (!accChoice) {
          accChoice = {
            index,
            message: { role: "assistant", content: "" },
            finish_reason: null,
          };
          acc.choices.push(accChoice);
        }

        if (typeof choiceAsAny["finish_reason"] === "string") {
          accChoice.finish_reason = choiceAsAny["finish_reason"];
        }

        const delta = choiceAsAny["delta"] as
          | Record<string, unknown>
          | undefined;
        if (delta) {
          if (typeof delta["role"] === "string") {
            accChoice.message.role = delta["role"];
          }
          if (typeof delta["content"] === "string") {
            accChoice.message.content += delta["content"];
          }
          if (typeof delta["reasoning_content"] === "string") {
            if (!accChoice.message.reasoning_content) {
              accChoice.message.reasoning_content = "";
            }
            accChoice.message.reasoning_content += delta["reasoning_content"];
          }
          if (Array.isArray(delta["tool_calls"])) {
            if (!accChoice.message.tool_calls) {
              accChoice.message.tool_calls = [];
            }
            for (const tcDelta of delta["tool_calls"]) {
              const tcIndex =
                typeof tcDelta.index === "number" ? tcDelta.index : 0;
              while (accChoice.message.tool_calls.length <= tcIndex) {
                accChoice.message.tool_calls.push({
                  id: "",
                  type: "function",
                  function: { name: "", arguments: "" },
                });
              }
              const target = accChoice.message.tool_calls[tcIndex]!;
              if (typeof tcDelta.id === "string" && tcDelta.id) {
                target.id = tcDelta.id;
              }
              if (tcDelta.type === "function") {
                target.type = "function";
              }
              if (tcDelta.function) {
                if (
                  typeof tcDelta.function.name === "string" &&
                  tcDelta.function.name
                ) {
                  target.function.name += tcDelta.function.name;
                }
                if (typeof tcDelta.function.arguments === "string") {
                  target.function.arguments += tcDelta.function.arguments;
                }
              }
            }
          }
        }
      }
    }
  }

  /**
   * Backfills content and tracker reasoning into an accumulator the provider
   * left empty, so a persisted body always carries the streamed text.
   */
  public finalizeAccumulator(
    accumulator: unknown,
    finalContent: string,
    context: StrategyContext,
  ): Record<string, unknown> {
    const acc = accumulator as ChatCompletionsAccumulator;
    const unencryptedReasoning =
      context.reasoningTracker.unencrypted || undefined;

    if (acc.choices.length === 0) {
      acc.choices.push({
        index: 0,
        message: {
          role: "assistant",
          content: finalContent,
          reasoning_content: unencryptedReasoning,
        },
        finish_reason: "stop",
      });
    } else {
      for (const choice of acc.choices) {
        if (!choice.message.content && finalContent) {
          choice.message.content = finalContent;
        }
        if (!choice.message.reasoning_content && unencryptedReasoning) {
          choice.message.reasoning_content = unencryptedReasoning;
        }
      }
    }
    return acc as unknown as Record<string, unknown>;
  }

  /**
   * Rewrites assistant history to this endpoint's carrier (`reasoning_content`)
   * and drops OpenRouter's `reasoning`/`reasoning_details`/`reasoning_summary`,
   * which are not part of the chat-completions message shape.
   */
  protected normalizeHistoryMessage(msg: Message): Message {
    if (msg.role !== "assistant") {
      return msg;
    }

    const hasExtraFields =
      msg.reasoning !== undefined ||
      msg.reasoning_details !== undefined ||
      msg.reasoning_summary !== undefined;
    if (!hasExtraFields) {
      return msg;
    }

    const normalized: Message = {
      role: msg.role,
      content: msg.content,
    };

    const reasoningContent = msg.reasoning_content ?? msg.reasoning;
    if (reasoningContent) {
      normalized.reasoning_content = reasoningContent;
    }
    if (msg.encrypted_reasoning) {
      normalized.encrypted_reasoning = msg.encrypted_reasoning;
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      normalized.tool_calls = msg.tool_calls;
    }
    return normalized;
  }

  /**
   * Appends the prefill, and replayed reasoning on the same assistant message,
   * as the final message. Prefill is only meaningful as the last assistant
   * turn, so nothing may be appended after it.
   */
  public buildPayload(
    messages: Message[],
    ctx: StrategyContext,
    isStreaming: boolean,
  ): ChatCompletionsPayload {
    const finalMessages: Message[] = messages.map((msg) =>
      this.normalizeHistoryMessage(msg),
    );

    const hasPrefill = ctx.prefill?.[0];
    const prevReasoning = ctx.previousReasoning;
    const hasReasoning = !!(
      prevReasoning &&
      (prevReasoning.unencrypted || prevReasoning.encrypted)
    );

    if (hasPrefill || hasReasoning) {
      const assistantMsg: Message = {
        role: "assistant",
        content: hasPrefill ? ctx.prefill![1] : "",
      };

      if (hasReasoning) {
        if (prevReasoning?.unencrypted) {
          assistantMsg.reasoning_content = prevReasoning.unencrypted;
        }
        if (prevReasoning?.encrypted) {
          assistantMsg.encrypted_reasoning = prevReasoning.encrypted;
        }
      }

      finalMessages.push(assistantMsg);
    }

    return {
      messages: finalMessages,
      ...ctx.commonParams,
      stream: isStreaming,
    } as ChatCompletionsPayload;
  }

  /**
   * Emits `reasoning_content` as `reasoning` (also tracked on the context) and
   * `delta.content` as `delta`. A non-streaming `message.content` is
   * `conditional`, so it is dropped if any deltas already streamed.
   */
  public parseChunk(
    chunk: ParsedStreamChunk,
    ctx: StrategyContext,
  ): Array<StreamChunkItem> {
    const out: Array<StreamChunkItem> = [];

    if (ctx.accumulator && this.accumulateChunk) {
      this.accumulateChunk(ctx.accumulator, chunk, ctx);
    }

    const delta = chunk.choices?.[0]?.delta;
    const message = chunk.choices?.[0]?.message;

    // llama.cpp and deepseek APIs
    const reasoningText =
      delta?.reasoning_content || message?.reasoning_content;

    if (reasoningText) {
      ctx.reasoningTracker.appendUnencrypted(reasoningText);
      out.push({ text: reasoningText, kind: "reasoning" });
    }

    if (delta?.content) {
      out.push({ text: delta.content, kind: "delta" });
    } else if (message?.content) {
      out.push({ text: message.content, kind: "conditional" });
    }

    return out;
  }

  /**
   * Replaces the answer text with the formatted output when a batch result body
   * is replayed, so persisted results match the rendered text.
   */
  public updateResponseContent(
    responseBody: Record<string, unknown>,
    formattedText: string,
  ): Record<string, unknown> {
    const body = responseBody as {
      choices?: Array<{ message?: { content: string } }>;
    };
    if (body.choices?.[0]?.message) {
      body.choices[0].message.content = formattedText;
    }
    return body as Record<string, unknown>;
  }
}

/**
 * Legacy completions adapter (`/v1/completions`): history is flattened into one
 * prompt string, with roles and multimodal parts dropped rather than encoded.
 */
export class CompletionsStrategy implements BackendStrategy {
  public readonly supportedParams: ReadonlyArray<MappableParamKey> = [
    "model",
    "temperature",
    "top_p",
    "top_k",
    "presence_penalty",
    "seed",
    "grammar" /* llama */,
    "thinking_budget_tokens" /* llama */,
    "reasoning_control" /* llama */,
    "tools",
    "tool_choice",
    "max_tokens",
  ];

  public readonly processStreamBuffer = commonProcessStreamBuffer;
  public readonly recoverTrailingBuffer = commonRecoverTrailingBuffer;
  public readonly checkPayloadError = checkOpenAIError;

  public createAccumulator(
    _messages: Message[],
    _context: StrategyContext,
  ): CompletionsAccumulator {
    return {
      id: "",
      object: "text_completion",
      created: Math.floor(Date.now() / 1000),
      model: "",
      choices: [],
      usage: null,
    };
  }

  /**
   * Rebuilds the completion body from SSE deltas: metadata and usage merged,
   * `choices[].text` appended per index.
   */
  public accumulateChunk(
    accumulator: unknown,
    chunk: ParsedStreamChunk,
    _context: StrategyContext,
  ): void {
    const acc = accumulator as CompletionsAccumulator;
    const extChunk = chunk as unknown as ExtendedStreamChunk;

    if (extChunk.id) acc.id = extChunk.id;
    if (extChunk.created) acc.created = extChunk.created;
    if (extChunk.model) acc.model = extChunk.model;

    if (extChunk.usage) {
      acc.usage = { ...(acc.usage || {}), ...extChunk.usage };
    }

    if (extChunk.choices && Array.isArray(extChunk.choices)) {
      for (const choice of extChunk.choices) {
        const choiceAsAny = choice as Record<string, unknown>;
        const index =
          typeof choiceAsAny["index"] === "number" ? choiceAsAny["index"] : 0;
        let accChoice = acc.choices.find((c) => c.index === index);
        if (!accChoice) {
          accChoice = {
            index,
            text: "",
            finish_reason: null,
          };
          acc.choices.push(accChoice);
        }
        if (typeof choiceAsAny["finish_reason"] === "string") {
          accChoice.finish_reason = choiceAsAny["finish_reason"];
        }
        if (typeof choiceAsAny["text"] === "string") {
          accChoice.text += choiceAsAny["text"];
        }
      }
    }
  }

  public finalizeAccumulator(
    accumulator: unknown,
    finalContent: string,
    _context: StrategyContext,
  ): Record<string, unknown> {
    const acc = accumulator as CompletionsAccumulator;
    if (acc.choices.length === 0) {
      acc.choices.push({
        index: 0,
        text: finalContent,
        finish_reason: "stop",
      });
    } else {
      for (const choice of acc.choices) {
        if (!choice.text && finalContent) {
          choice.text = finalContent;
        }
      }
    }
    return acc as unknown as Record<string, unknown>;
  }

  /**
   * Flattens history into a single prompt with no role separators; only text
   * parts contribute, and the prefill is appended last.
   */
  public buildPayload(
    messages: Message[],
    ctx: StrategyContext,
    isStreaming: boolean,
  ): CompletionsPayload {
    const finalMessages: Message[] = [...messages];
    if (ctx.prefill?.[0]) {
      finalMessages.push({
        role: "assistant",
        content: ctx.prefill[1],
      });
    }

    const prompt = finalMessages.reduce((acc, msg) => {
      let content;
      if (typeof msg.content === "string") {
        content = msg.content;
      } else {
        content = msg.content
          .map((c) => (c.type === "text" ? c.text : ""))
          .join("");
      }
      return acc + content;
    }, "");

    return {
      prompt,
      ...ctx.commonParams,
      stream: isStreaming,
    } as CompletionsPayload;
  }

  public parseChunk(
    chunk: ParsedStreamChunk,
    ctx: StrategyContext,
  ): Array<StreamChunkItem> {
    if (ctx.accumulator && this.accumulateChunk) {
      this.accumulateChunk(ctx.accumulator, chunk, ctx);
    }

    const completionsChunk = chunk as unknown as {
      choices?: Array<{ text?: string }>;
    };
    const text = completionsChunk.choices?.[0]?.text;
    return typeof text === "string" ? [{ text, kind: "delta" }] : [];
  }

  public updateResponseContent(
    responseBody: Record<string, unknown>,
    formattedText: string,
  ): Record<string, unknown> {
    const body = responseBody as {
      choices?: Array<{ text: string }>;
    };
    if (body.choices?.[0]?.text !== undefined) {
      body.choices[0].text = formattedText;
    }
    return body as Record<string, unknown>;
  }
}

/**
 * Responses adapter (`/v1/responses`). System messages collapse into
 * `instructions` (newline-joined), `store` is always false, tool results become
 * `function_call_output` items, assistant tool calls become `function_call`
 * items, and replayed reasoning becomes a `reasoning` item; an encrypted item
 * with no summary text gets an empty `summary` array.
 */
export class ResponsesStrategy implements BackendStrategy {
  public readonly supportedParams: ReadonlyArray<MappableParamKey> = [
    "model",
    "temperature",
    "top_p",
    "presence_penalty",
    "seed",
    "chat_template_kwargs" /* llama */,
    "reasoning" /* official v1/responses API */,
    "include" /* official v1/responses API */,
    "response_format",
    "grammar" /* llama */,
    "thinking_budget_tokens" /* llama */,
    "reasoning_control" /* llama */,
    "max_tokens",
  ];

  public readonly processStreamBuffer = commonProcessStreamBuffer;
  public readonly recoverTrailingBuffer = commonRecoverTrailingBuffer;
  public readonly checkPayloadError = checkOpenAIError;

  public createAccumulator(
    _messages: Message[],
    _context: StrategyContext,
  ): ResponsesAccumulator {
    return {
      id: "",
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      model: "",
      status: "completed",
      output: [],
      usage: null,
    };
  }

  /**
   * Rebuilds the responses body: `response.*` snapshots overwrite id, model,
   * status, usage, and output; `output_item.done` replaces an earlier item with
   * the same type and `call_id` (function calls and reasoning only); a bare
   * `output` array replaces the output.
   */
  public accumulateChunk(
    accumulator: unknown,
    chunk: ParsedStreamChunk,
    _context: StrategyContext,
  ): void {
    const acc = accumulator as ResponsesAccumulator;
    const extChunk = chunk as unknown as ExtendedResponsesStreamChunk;

    if (extChunk.id) acc.id = extChunk.id;
    if (extChunk.model) acc.model = extChunk.model;

    if (extChunk.response) {
      const respObj = extChunk.response;
      if (respObj.id) acc.id = respObj.id;
      if (respObj.model) acc.model = respObj.model;
      if (respObj.created_at) acc.created_at = respObj.created_at;
      if (respObj.status) acc.status = respObj.status;
      if (respObj.usage) {
        acc.usage = { ...(acc.usage || {}), ...respObj.usage };
      }
      if (Array.isArray(respObj.output)) {
        acc.output = respObj.output;
      }
    }

    if (extChunk.usage) {
      acc.usage = { ...(acc.usage || {}), ...extChunk.usage };
    }

    if (Array.isArray(extChunk.output)) {
      acc.output = extChunk.output as Record<string, unknown>[];
    }
    if (
      extChunk.type === "response.output_item.done" &&
      extChunk.item &&
      typeof extChunk.item === "object"
    ) {
      const itemType = extChunk.item["type"];
      if (itemType === "function_call" || itemType === "reasoning") {
        const itemCallId = extChunk.item["call_id"];
        const existingIdx =
          typeof itemCallId === "string"
            ? acc.output.findIndex(
                (it) => it["type"] === itemType && it["call_id"] === itemCallId,
              )
            : -1;
        if (existingIdx >= 0) {
          acc.output[existingIdx] = extChunk.item;
        } else {
          acc.output.push(extChunk.item);
        }
      }
    }
  }

  /**
   * Synthesizes a minimal output (reasoning item when the tracker saw text,
   * plus an assistant message) when the stream carried no output items.
   */
  public finalizeAccumulator(
    accumulator: unknown,
    finalContent: string,
    context: StrategyContext,
  ): Record<string, unknown> {
    const acc = accumulator as ResponsesAccumulator;

    if (acc.output.length === 0) {
      const outputParts = [];
      if (context.reasoningTracker.unencrypted) {
        outputParts.push({
          type: "reasoning" as const,
          content: [
            {
              type: "reasoning_text" as const,
              text: context.reasoningTracker.unencrypted,
            },
          ],
        });
      }
      outputParts.push({
        type: "message" as const,
        role: "assistant",
        content: [{ type: "output_text" as const, text: finalContent }],
      });
      acc.output = outputParts;
    }
    return acc as unknown as Record<string, unknown>;
  }

  /**
   * Maps history onto responses input items: system prompts become
   * `instructions`, tool results become `function_call_output`, assistant tool
   * calls become `function_call`, and images become `input_image`. The prefill
   * or replayed reasoning is appended as a final assistant message.
   */
  public buildPayload(
    messages: Message[],
    ctx: StrategyContext,
    isStreaming: boolean,
  ): ResponsesPayload {
    const finalMessages: Message[] = [...messages];

    const hasPrefill = ctx.prefill?.[0];
    const prevReasoning = ctx.previousReasoning;
    const hasReasoning = !!(
      prevReasoning &&
      (prevReasoning.unencrypted || prevReasoning.encrypted)
    );

    if (hasPrefill || hasReasoning) {
      const assistantMsg: Message = {
        role: "assistant",
        content: hasPrefill ? ctx.prefill![1] : "",
      };

      if (hasReasoning) {
        if (prevReasoning?.unencrypted) {
          assistantMsg.reasoning_content = prevReasoning.unencrypted;
        }
        if (prevReasoning?.encrypted) {
          assistantMsg.encrypted_reasoning = prevReasoning.encrypted;
        }
      }

      finalMessages.push(assistantMsg);
    }

    let instructions: string | undefined;

    const inputMessages = finalMessages.reduce<ResponsesInputItem[]>(
      (acc, msg) => {
        if (msg.role === "system") {
          const content =
            typeof msg.content === "string" ? msg.content : "System Prompt";
          instructions = instructions ? instructions + "\n" + content : content;
        } else if (msg.role === "tool" && msg.tool_call_id) {
          acc.push({
            type: "function_call_output",
            call_id: msg.tool_call_id,
            output:
              typeof msg.content === "string"
                ? msg.content
                : JSON.stringify(msg.content),
          });
        } else {
          const newContent: ResponsesInputContentPart[] = [];
          const textType =
            msg.role === "assistant" ? "output_text" : "input_text";

          if (typeof msg.content === "string") {
            if (msg.content !== "") {
              newContent.push({ type: textType, text: msg.content });
            }
          } else {
            for (const part of msg.content) {
              if (part.type === "text" && part.text !== "") {
                newContent.push({ type: textType, text: part.text });
              } else if (part.type === "image_url") {
                newContent.push({
                  type: "input_image",
                  image_url: part.image_url.url,
                });
              }
            }
          }

          const hasAssistantReasoning =
            msg.role === "assistant" &&
            Boolean(
              msg.encrypted_reasoning ||
              msg.reasoning_content ||
              msg.reasoning ||
              msg.reasoning_summary,
            );
          const hasToolCalls =
            msg.role === "assistant" &&
            Array.isArray(msg.tool_calls) &&
            msg.tool_calls.length > 0;

          if (hasAssistantReasoning) {
            const reasoningItem: ReasoningOutputItem = {
              type: "reasoning",
            };
            if (msg.encrypted_reasoning) {
              reasoningItem.encrypted_content = msg.encrypted_reasoning;
            }
            const reasoningText = msg.reasoning_content ?? msg.reasoning;
            if (reasoningText) {
              reasoningItem.content = [
                { type: "reasoning_text", text: reasoningText },
              ];
            }
            if (msg.reasoning_summary) {
              reasoningItem.summary = [
                { type: "summary_text", text: msg.reasoning_summary },
              ];
            } else if (msg.encrypted_reasoning) {
              reasoningItem.summary = [];
            }
            acc.push(reasoningItem);
          }

          if (
            newContent.length > 0 ||
            (!hasAssistantReasoning && !hasToolCalls)
          ) {
            const responseMsg: ResponsesMessage = {
              type: "message",
              role: msg.role,
              content: newContent,
            };
            acc.push(responseMsg);
          }

          if (hasToolCalls) {
            for (const tc of msg.tool_calls!) {
              acc.push({
                type: "function_call",
                call_id: tc.id,
                name: tc.function.name,
                arguments: tc.function.arguments,
              });
            }
          }
        }
        return acc;
      },
      [],
    );

    const payload = {
      input: inputMessages,
      instructions,
      store: false,
      ...ctx.commonParams,
      stream: isStreaming,
    } as ResponsesPayload;

    return payload;
  }

  /**
   * Provider failure events throw a plain `Error`, which the streaming loop
   * reclassifies as `LLM_API_ERROR`. Completed `response.output_text.done` and
   * `response.refusal.done` events are `conditional`; `output_item.*` and bare
   * `output` items pass through the reasoning tracker, with the chat delta as
   * the fallback.
   */
  public parseChunk(
    chunk: ParsedStreamChunk,
    ctx: StrategyContext,
  ): Array<StreamChunkItem> {
    const out: Array<StreamChunkItem> = [];

    if (ctx.accumulator && this.accumulateChunk) {
      this.accumulateChunk(ctx.accumulator, chunk, ctx);
    }

    // Intercept Responses API Mid-Stream Failure Events
    if (chunk.type === "response.failed" && chunk.response?.error) {
      throw new Error(
        chunk.response.error.message || JSON.stringify(chunk.response.error),
      );
    }

    if (
      (chunk.type === "response.error" || chunk.type === "error") &&
      chunk.error
    ) {
      throw new Error(chunk.error.message || JSON.stringify(chunk.error));
    }

    if (
      (chunk.type === "response.output_text.delta" ||
        chunk.type === "response.refusal.delta") &&
      chunk.delta
    ) {
      out.push({ text: chunk.delta, kind: "delta" });
    } else if (chunk.type === "response.reasoning_text.delta" && chunk.delta) {
      ctx.reasoningTracker.appendUnencrypted(chunk.delta);
      out.push({ text: chunk.delta, kind: "reasoning" });
    } else if (
      (chunk.type === "response.output_text.done" ||
        chunk.type === "response.refusal.done") &&
      chunk.text
    ) {
      out.push({ text: chunk.text, kind: "conditional" });
    } else if (
      (chunk.type === "response.output_item.added" ||
        chunk.type === "response.output_item.done") &&
      chunk.item
    ) {
      const result = ctx.reasoningTracker.processOutputItem(chunk.item);
      if (result?.text) {
        out.push({
          text: result.text,
          kind: result.isReasoning ? "reasoning_output" : "output",
        });
      }
    } else if (Array.isArray(chunk.output)) {
      for (const item of chunk.output) {
        const result = ctx.reasoningTracker.processOutputItem(item);
        if (result?.text) {
          out.push({
            text: result.text,
            kind: result.isReasoning ? "reasoning_output" : "output",
          });
        }
      }
    } else if (chunk.choices?.[0]?.delta?.content) {
      out.push({ text: chunk.choices[0].delta.content, kind: "delta" });
    }

    return out;
  }
  public updateResponseContent(
    responseBody: Record<string, unknown>,
    formattedText: string,
  ): Record<string, unknown> {
    const body = responseBody as {
      output?: Array<{
        type: string;
        role?: string;
        content?: Array<{ type: string; text: string }>;
      }>;
    };
    if (body.output) {
      for (const item of body.output) {
        if (
          item.type === "message" &&
          item.role === "assistant" &&
          item.content
        ) {
          for (const part of item.content) {
            if (part.type === "output_text") {
              part.text = formattedText;
            }
          }
        }
      }
    }
    return body as Record<string, unknown>;
  }
}

/**
 * Batch codec for the OpenAI JSONL format. Request lines are the batch envelope
 * plus optional `telocity` metadata; when that metadata is written, the format
 * version is stamped here. Successful result lines are synthesized locally with
 * a fake 200 status. `parseLine` therefore classifies provider failures from
 * non-200 status codes, `finish_reason`, `incomplete_details`, and error
 * bodies, and never throws: a malformed line becomes an error result.
 * `parseRequest` returns null for result lines and anything else unusable.
 */
export class OpenAIJSONLStrategy implements JSONLStrategy {
  public readonly formatName: string = "openai";

  public buildLine(
    customId: string,
    payload: Record<string, unknown>,
    requestUrl: string,
    meta?: Record<string, unknown>,
  ): string {
    const bodyObj = {
      custom_id: customId,
      method: "POST",
      url: requestUrl,
      body: payload,
      ...(meta
        ? { telocity: { version: CURRENT_STATE_VERSION, ...meta } }
        : {}),
    };
    return JSON.stringify(bodyObj);
  }

  public buildResponse(
    customId: string,
    responseBody: Record<string, unknown> | null,
    errorObj: Record<string, unknown> | null,
  ): string {
    return JSON.stringify({
      custom_id: customId,
      response: responseBody
        ? {
            status_code: 200,
            request_id: "batch",
            body: responseBody,
          }
        : null,
      error: errorObj,
    });
  }

  public parseLine(line: string | Record<string, unknown>): ParsedJsonlLine {
    try {
      const parsed = (typeof line === "string" ? JSON.parse(line) : line) as {
        custom_id?: string;
        error?: { message?: string };
        response?: {
          status_code?: number;
          body?: {
            error?: { message?: string };
            status?: string;
            incomplete_details?: {
              reason?: string;
            };
            choices?: Array<{
              message?: { content?: string; reasoning_content?: string };
              text?: string;
              finish_reason?: string;
            }>;
            output?: Array<{
              type: string;
              content?: Array<{ type: string; text: string }>;
            }>;
          };
        };
      };
      const customId = parsed.custom_id || "unknown";

      if (parsed.error) {
        return {
          customId,
          isError: true,
          text: simpleTemplate(x.a.s.e.lllm.jsonlError, {
            Message: parsed.error.message || JSON.stringify(parsed.error),
          }),
        };
      }

      const response = parsed.response;
      if (response) {
        const statusCode = response.status_code;
        if (statusCode !== undefined && statusCode !== 200) {
          let errMsg = x.a.s.e.lllm.unknownStatusCodeError;
          const body = response.body;
          if (body && typeof body === "object") {
            if (body.error) {
              errMsg = body.error.message || JSON.stringify(body.error);
            } else {
              errMsg = JSON.stringify(body);
            }
          }
          return {
            customId,
            isError: true,
            text: simpleTemplate(x.a.s.e.lllm.jsonlStatusError, {
              Status: statusCode,
              Message: errMsg,
            }),
          };
        }

        const body = response.body;
        if (body) {
          if (body.error) {
            return {
              customId,
              isError: true,
              text: simpleTemplate(x.a.s.e.lllm.jsonlError, {
                Message: body.error.message || JSON.stringify(body.error),
              }),
            };
          }

          const firstChoice = body.choices?.[0];
          if (firstChoice) {
            const finishReason = firstChoice.finish_reason;
            if (finishReason === "error") {
              return {
                customId,
                isError: true,
                text: x.a.s.e.lllm.jsonlStreamTerminatedError,
              };
            }
            if (finishReason === "length") {
              return {
                customId,
                isError: true,
                text: x.a.s.e.lllm.jsonlMaxTokensLength,
              };
            }
            if (finishReason === "content_filter") {
              return {
                customId,
                isError: true,
                text: x.a.s.e.lllm.jsonlContentFilter,
              };
            }
          }

          if (body.status === "incomplete") {
            const reason = body.incomplete_details?.reason;
            if (reason === "max_output_tokens" || reason === "max_tokens") {
              return {
                customId,
                isError: true,
                text: simpleTemplate(x.a.s.e.lllm.jsonlMaxTokensIncomplete, {
                  Reason: reason || "unknown",
                }),
              };
            }
            if (reason === "content_filter") {
              return {
                customId,
                isError: true,
                text: x.a.s.e.lllm.jsonlContentFilterIncomplete,
              };
            }
            if (reason === "failed" || reason === "cancelled") {
              return {
                customId,
                isError: true,
                text: simpleTemplate(x.a.s.e.lllm.jsonlExecutionIncomplete, {
                  Reason: reason || "unknown",
                }),
              };
            }
          }

          if (body.output) {
            let content = "";
            let reasoningText = "";
            for (const item of body.output) {
              if (item.type === "reasoning" && item.content) {
                reasoningText += item.content.map((c) => c.text).join("");
              } else if (item.type === "message" && item.content) {
                content += item.content
                  .filter((c) => c.type === "output_text")
                  .map((c) => c.text)
                  .join("");
              }
            }
            return {
              customId,
              isError: false,
              text: content,
              reasoningText: reasoningText || undefined,
            };
          }

          if (body.choices?.[0]?.message) {
            const msg = body.choices[0].message;
            return {
              customId,
              isError: false,
              text: msg.content || "",
              reasoningText: msg.reasoning_content || undefined,
            };
          }

          if (body.choices?.[0]?.text !== undefined) {
            return {
              customId,
              isError: false,
              text: body.choices[0].text,
            };
          }
        }
      }

      return {
        customId,
        isError: true,
        text: simpleTemplate(x.a.s.e.lllm.jsonlUnrecognizedFormat, {
          CustomId: customId,
        }),
      };
    } catch {
      return {
        customId: "unknown",
        isError: true,
        text: x.a.s.e.lllm.jsonlMalformedLine,
      };
    }
  }

  public parseRequest(
    line: string | Record<string, unknown>,
  ): JsonlBatchRequest | null {
    try {
      const parsed = (
        typeof line === "string" ? JSON.parse(line) : line
      ) as Record<string, unknown>;
      const customId = parsed["custom_id"] as string;
      if (!customId) return null;

      if ("response" in parsed || ("error" in parsed && !("body" in parsed))) {
        return null;
      }

      const body = parsed["body"];
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return null;
      }

      return {
        custom_id: customId,
        method: (parsed["method"] as string) || "POST",
        url: (parsed["url"] as string) || "",
        body: (parsed["body"] as Record<string, unknown>) || {},
        telocity: parsed["telocity"] as JsonlBatchRequest["telocity"],
      };
    } catch {
      return null;
    }
  }
}
