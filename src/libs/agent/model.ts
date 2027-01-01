/*
 * SPDX-License-Identifier: MIT OR LicenseRef-MITNC-1.0
 *
 * Upstream portions and designs derived from:
 * - mini-swe-agent (https://github.com/swe-agent/mini-swe-agent) —
 *   Copyright (c) 2025 Kilian A. Lieret and Carlos E. Jimenez.
 *   Licensed under the MIT License (see LICENSE-SWE).
 *
 * This derivative library file (including telocity modifications) is
 * dual-licensed under MIT and the repository LICENSE (MIT + NO CLAUDE License /
 * MITNC-1.0). Non-derivative parts of telocity (such as CLI commands and
 * non-derivative wrappers) are licensed solely under LICENSE (MITNC-1.0).
 */
import type {
  ImageContentPart,
  Message,
  OpenRouterReasoningDetail,
  TextContentPart,
  ToolCall,
} from "../types/index.ts";
import type {
  AgentAction,
  AgentImageAttachment,
  AgentMessage,
  AgentModel,
  AgentQueryOptions,
  AgentReasoningInfo,
  AgentUsage,
  ExecutionOutput,
  ShellKind,
} from "./types.ts";

import { isNodeError } from "../core/index.ts";
import { type LLM, ReasoningTracker } from "../LLM/index.ts";
import {
  formatFormatErrorMessage,
  formatObservationMessage,
} from "./actions.ts";
import { FormatError } from "./exceptions.ts";
import { DEFAULT_OBSERVATION_MAX_CHARS } from "./templates.ts";
import { buildToolDefinitions, normalizeToolAction } from "./tools.ts";

export interface ExtractedResponseMeta {
  usage?: AgentUsage;
  cost: number;
  finishReason?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function extractReasoningDetails(
  rawResponse: unknown,
): OpenRouterReasoningDetail[] | undefined {
  const root = asRecord(rawResponse);
  if (!root) return undefined;

  const choices = root["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return undefined;

  const firstChoice = asRecord(choices[0]);
  const message = asRecord(firstChoice?.["message"]);
  const rawDetails = message?.["reasoning_details"];
  if (!Array.isArray(rawDetails) || rawDetails.length === 0) return undefined;

  const details = rawDetails.filter(
    (item): item is OpenRouterReasoningDetail =>
      Boolean(item && typeof item === "object" && "type" in item) &&
      typeof (item as { type?: unknown }).type === "string",
  );
  return details.length > 0 ? structuredClone(details) : undefined;
}

export function extractToolCalls(rawResponse: unknown): ToolCall[] | undefined {
  const root = asRecord(rawResponse);
  if (!root) return undefined;

  const out: ToolCall[] = [];

  // ChatCompletions / DeepSeek / OpenRouter Chat shape
  const choices = root["choices"];
  if (Array.isArray(choices) && choices.length > 0) {
    const firstChoice = asRecord(choices[0]);
    const message = asRecord(firstChoice?.["message"]);
    const rawCalls = message?.["tool_calls"];
    if (Array.isArray(rawCalls)) {
      rawCalls.forEach((raw, idx) => {
        const rec = asRecord(raw);
        const fn = asRecord(rec?.["function"]);
        const name = typeof fn?.["name"] === "string" ? fn["name"] : "";
        const args =
          typeof fn?.["arguments"] === "string"
            ? fn["arguments"]
            : fn?.["arguments"] !== undefined
              ? JSON.stringify(fn["arguments"])
              : "";
        if (name) {
          out.push({
            id:
              typeof rec?.["id"] === "string" && rec["id"]
                ? rec["id"]
                : `call_${idx + 1}`,
            type: "function",
            function: { name, arguments: args },
          });
        }
      });
    }
  }

  // Responses API shape
  if (out.length === 0) {
    const nestedResponse = asRecord(root["response"]);
    const output = Array.isArray(root["output"])
      ? root["output"]
      : Array.isArray(nestedResponse?.["output"])
        ? nestedResponse["output"]
        : undefined;
    if (output) {
      output.forEach((raw, idx) => {
        const rec = asRecord(raw);
        if (rec?.["type"] === "function_call") {
          const name = typeof rec["name"] === "string" ? rec["name"] : "";
          const args =
            typeof rec["arguments"] === "string"
              ? rec["arguments"]
              : rec["arguments"] !== undefined
                ? JSON.stringify(rec["arguments"])
                : "";
          const callId =
            typeof rec["call_id"] === "string" && rec["call_id"]
              ? rec["call_id"]
              : typeof rec["id"] === "string" && rec["id"]
                ? rec["id"]
                : `call_${idx + 1}`;
          if (name) {
            out.push({
              id: callId,
              type: "function",
              function: { name, arguments: args },
            });
          }
        }
      });
    }
  }

  return out.length > 0 ? out : undefined;
}

function buildToolFormatError(options: {
  error: string;
  diagnostic?: string;
  content: string;
  finishReason?: string;
  cost: number;
  usage?: AgentUsage;
  rawResponse?: unknown;
  reasoning?: AgentReasoningInfo;
  reasoningPreserved?: boolean;
  toolCalls?: ToolCall[];
  streamed?: boolean;
}): FormatError {
  const timestamp = Temporal.Now.instant().epochMilliseconds / 1000;
  const totalTokens = options.usage?.totalTokens ?? 0;
  const messages: AgentMessage[] = [];

  if (
    options.content.trim().length > 0 ||
    (options.toolCalls && options.toolCalls.length > 0)
  ) {
    messages.push({
      role: "assistant",
      content: options.content,
      extra: {
        formatError: true,
        finishReason: options.finishReason,
        cost: options.cost,
        usage: options.usage,
        reasoning: options.reasoning,
        ...(options.reasoningPreserved ? { reasoningPreserved: true } : {}),
        ...(options.toolCalls ? { toolCalls: options.toolCalls } : {}),
        response: options.rawResponse,
        streamed: options.streamed,
        timestamp,
      },
    });
  }

  messages.push({
    role: "user",
    content: formatFormatErrorMessage({
      error: options.error,
      finishReason: options.finishReason,
      diagnostic: options.diagnostic,
    }),
    extra: {
      interruptType: "FormatError",
      nActions: 0,
      modelResponse: options.content,
      finishReason: options.finishReason,
      cost: options.cost,
      usage: options.usage,
      response: options.rawResponse,
      timestamp,
    },
  });

  return new FormatError(messages, { cost: options.cost, totalTokens });
}

function parseToolCalls(
  toolCalls: ToolCall[],
  content: string,
  meta: {
    finishReason?: string;
    cost: number;
    usage?: AgentUsage;
    rawResponse?: unknown;
    reasoning?: AgentReasoningInfo;
    reasoningPreserved?: boolean;
    streamed?: boolean;
  },
): AgentAction[] {
  const actions: AgentAction[] = [];
  for (const tc of toolCalls) {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(tc.function.arguments || "{}") as unknown;
      const rec = asRecord(raw);
      if (!rec) {
        throw new Error("arguments must be a JSON object");
      }
      parsed = rec;
    } catch (err) {
      throw buildToolFormatError({
        error: `Invalid JSON arguments for \`${tc.function.name}\`: ${err instanceof Error ? err.message : String(err)}`,
        content,
        toolCalls,
        ...meta,
      });
    }

    const normalized = normalizeToolAction(tc.function.name, parsed, tc.id);
    if (normalized.error || !normalized.action) {
      throw buildToolFormatError({
        error:
          normalized.error ?? `Invalid arguments for \`${tc.function.name}\`.`,
        content,
        toolCalls,
        ...meta,
      });
    }

    actions.push(normalized.action);
  }
  return actions;
}

function formatToolCallsFallbackText(toolCalls: ToolCall[]): string {
  return toolCalls
    .map((tc) => `[tool_call ${tc.function.name}: ${tc.function.arguments}]`)
    .join("\n");
}

export interface PrepareApiMessagesOptions {
  preserveReasoning?: boolean;
  /**
   * When true (default), preserves structured `tool_calls` and `role: "tool"`
   * messages. Set to false for tool-less text completions (such as context
   * compaction summaries or plain chat).
   */
  includeTools?: boolean;
  /**
   * When true (default), emits `image_url` content parts for `extra.images`.
   * Tool-result images are deferred to a follow-up `role: "user"` message
   * after the contiguous tool-result batch for cross-endpoint compatibility.
   */
  includeImages?: boolean;
}

function toImageContentParts(
  images: AgentImageAttachment[],
): ImageContentPart[] {
  return images.map((img) => ({
    type: "image_url",
    image_url: { url: img.dataUrl },
  }));
}

function formatToolImageLabels(images: AgentImageAttachment[]): string {
  const lines = images.map((img) =>
    img.source ? `- ${img.source} [${img.mimeType}]` : `- [${img.mimeType}]`,
  );
  return `Attached image(s) from the preceding tool result(s):\n${lines.join("\n")}`;
}

export function extractResponseMeta(
  rawResponse: unknown,
): ExtractedResponseMeta {
  const root = asRecord(rawResponse);
  if (!root) {
    return { cost: 0 };
  }

  const nestedResponse = asRecord(root["response"]);
  const usageRecord =
    asRecord(root["usage"]) ?? asRecord(nestedResponse?.["usage"]);

  let usage: AgentUsage | undefined;
  let cost = 0;

  if (usageRecord) {
    const promptTokens =
      asFiniteNumber(usageRecord["prompt_tokens"]) ??
      asFiniteNumber(usageRecord["input_tokens"]);
    const completionTokens =
      asFiniteNumber(usageRecord["completion_tokens"]) ??
      asFiniteNumber(usageRecord["output_tokens"]);
    const totalTokens =
      asFiniteNumber(usageRecord["total_tokens"]) ??
      (promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined);
    const reportedCost = asFiniteNumber(usageRecord["cost"]);
    if (reportedCost !== undefined && reportedCost >= 0) {
      cost = reportedCost;
    }

    if (
      promptTokens !== undefined ||
      completionTokens !== undefined ||
      totalTokens !== undefined ||
      reportedCost !== undefined
    ) {
      usage = {
        promptTokens,
        completionTokens,
        totalTokens,
        cost: reportedCost,
      };
    }
  }

  let finishReason: string | undefined;
  const choices = root["choices"];
  if (Array.isArray(choices) && choices.length > 0) {
    const firstChoice = asRecord(choices[0]);
    if (typeof firstChoice?.["finish_reason"] === "string") {
      finishReason = firstChoice["finish_reason"];
    }
  }

  if (!finishReason) {
    const incompleteDetails =
      asRecord(root["incomplete_details"]) ??
      asRecord(nestedResponse?.["incomplete_details"]);
    if (typeof incompleteDetails?.["reason"] === "string") {
      finishReason = incompleteDetails["reason"];
    }
  }

  return { usage, cost, finishReason };
}

/**
 * Converts linear agent trajectory messages to clean API messages.
 * Filters out internal `exit` messages, strips `extra` metadata, repairs
 * skipped/interrupted tool calls with synthetic `role: "tool"` entries, and
 * coalesces consecutive `user` messages so backends with strict
 * role-alternation templates accept interruption turns.
 *
 * Tool observations are re-attached by `extra.toolCallId`: they become
 * `role: "tool"` only while the matching assistant `tool_calls` are pending; an
 * orphaned id falls through as a plain user turn so the history stays valid.
 * Tool-result images are deferred into one synthetic user message after the
 * contiguous tool batch, because some endpoints reject images in tool messages.
 * With `includeTools: false`, tool calls are dropped and a content-less
 * assistant turn is flattened to `[tool_call ...]` text for tool-less
 * completions. Reasoning fields replay only for assistant messages and only
 * when `preserveReasoning` is on.
 */
export function prepareApiMessages(
  messages: AgentMessage[],
  options: PrepareApiMessagesOptions = {},
): Message[] {
  const preserveReasoning = Boolean(options.preserveReasoning);
  const includeTools = options.includeTools ?? true;
  const includeImages = options.includeImages ?? true;
  const apiMessages: Message[] = [];
  let pendingToolCallIds: string[] = [];
  let pendingToolImages: AgentImageAttachment[] = [];

  const flushMissingToolResults = () => {
    if (includeTools && pendingToolCallIds.length > 0) {
      for (const id of pendingToolCallIds) {
        apiMessages.push({
          role: "tool",
          tool_call_id: id,
          content: "[tool call skipped or interrupted before returning output]",
        });
      }
      pendingToolCallIds = [];
    }
    if (includeImages && pendingToolImages.length > 0) {
      apiMessages.push({
        role: "user",
        content: [
          { type: "text", text: formatToolImageLabels(pendingToolImages) },
          ...toImageContentParts(pendingToolImages),
        ],
      });
      pendingToolImages = [];
    } else if (!includeTools) {
      pendingToolCallIds = [];
      pendingToolImages = [];
    }
  };

  for (const msg of messages) {
    if (msg.role === "exit") continue;

    if (
      includeTools &&
      msg.role === "user" &&
      typeof msg.extra?.toolCallId === "string" &&
      msg.extra.toolCallId
    ) {
      const id = msg.extra.toolCallId;
      if (pendingToolCallIds.includes(id)) {
        pendingToolCallIds = pendingToolCallIds.filter((pid) => pid !== id);
        apiMessages.push({
          role: "tool",
          tool_call_id: id,
          content: msg.content,
        });
        if (
          includeImages &&
          Array.isArray(msg.extra?.images) &&
          msg.extra.images.length > 0
        ) {
          pendingToolImages.push(...msg.extra.images);
        }
        continue;
      }
      // Orphaned toolCallId (no matching preceding assistant tool_calls): downgrade safely to user
    }

    flushMissingToolResults();

    const msgImages =
      includeImages &&
      msg.role === "user" &&
      Array.isArray(msg.extra?.images) &&
      msg.extra.images.length > 0
        ? msg.extra.images
        : undefined;

    const prev = apiMessages[apiMessages.length - 1];
    if (msg.role === "user" && prev && prev.role === "user") {
      if (!msgImages && typeof prev.content === "string") {
        prev.content = `${prev.content}\n\n${msg.content}`;
        continue;
      }
      const parts: Array<TextContentPart | ImageContentPart> = [];
      if (typeof prev.content === "string") {
        const mergedText = [prev.content, msg.content]
          .filter((s) => s.length > 0)
          .join("\n\n");
        if (mergedText) {
          parts.push({ type: "text", text: mergedText });
        }
      } else {
        for (const p of prev.content) {
          if (p.type === "text" || p.type === "image_url") {
            parts.push(p);
          }
        }
        if (msg.content) {
          parts.push({ type: "text", text: msg.content });
        }
      }
      if (msgImages) {
        parts.push(...toImageContentParts(msgImages));
      }
      prev.content = parts;
      continue;
    }

    const toolCalls =
      msg.role === "assistant" &&
      Array.isArray(msg.extra?.toolCalls) &&
      msg.extra.toolCalls.length > 0
        ? msg.extra.toolCalls
        : undefined;

    const apiMessage: Message = {
      role: msg.role,
      content: msgImages
        ? [
            ...(msg.content
              ? [{ type: "text" as const, text: msg.content }]
              : []),
            ...toImageContentParts(msgImages),
          ]
        : !includeTools && !msg.content && toolCalls
          ? formatToolCallsFallbackText(toolCalls)
          : msg.content,
    };

    if (preserveReasoning && msg.role === "assistant") {
      const reasoning = msg.extra?.reasoning;
      if (reasoning?.unencrypted) {
        apiMessage.reasoning_content = reasoning.unencrypted;
      }
      if (reasoning?.encrypted) {
        apiMessage.encrypted_reasoning = reasoning.encrypted;
      }
      if (reasoning?.summary) {
        apiMessage.reasoning_summary = reasoning.summary;
      }
      const details =
        Array.isArray(reasoning?.details) && reasoning.details.length > 0
          ? reasoning.details
          : extractReasoningDetails(msg.extra?.response);
      if (details && details.length > 0) {
        apiMessage.reasoning_details = details;
      }
    }

    if (includeTools && toolCalls) {
      apiMessage.tool_calls = toolCalls;
      pendingToolCallIds = toolCalls.map((tc) => tc.id);
    }

    apiMessages.push(apiMessage);
  }

  flushMissingToolResults();
  return apiMessages;
}

export interface TelocityAgentModelOptions {
  llm: LLM;
  modelName?: string;
  endpoint?: string;
  paramsKey?: string;
  streaming?: boolean;
  contextWindow?: number;
  maxObservationChars?: number;
  preserveReasoning?: boolean;
  imageSupport?: boolean;
  shellKind?: ShellKind;
  defaultTimeoutSec?: number;
}

export interface TelocityAgentModelRuntimeUpdate {
  llm: LLM;
  modelName?: string;
  endpoint?: string;
  paramsKey?: string;
  streaming?: boolean;
  contextWindow?: number;
  maxObservationChars?: number;
  preserveReasoning?: boolean;
  shellKind?: ShellKind;
  defaultTimeoutSec?: number;
}

/**
 * Adapts one `LLM` instance to the agent loop: prepares API messages, sends the
 * tool schema for the active endpoint family, and parses native tool calls.
 * `imageSupport` is fixed for the session, while endpoint, context window, and
 * reasoning preservation can be replaced through `updateRuntime` after a config
 * reload.
 */
export class TelocityAgentModel implements AgentModel {
  public readonly imageSupport: boolean;
  private _contextWindow: number | undefined;
  private _endpoint: string;
  private _preserveReasoning: boolean;
  private _shellKind?: ShellKind;
  private _defaultTimeoutSec?: number;
  private llm: LLM;
  private modelName: string;
  private paramsKey: string;
  private streaming: boolean;
  private maxObservationChars: number;

  public constructor(options: TelocityAgentModelOptions) {
    this.llm = options.llm;
    this.modelName = options.modelName ?? "";
    this._endpoint = options.endpoint ?? "";
    this.paramsKey = options.paramsKey ?? "";
    this.streaming = options.streaming ?? true;
    this._contextWindow = options.contextWindow;
    this.maxObservationChars =
      options.maxObservationChars ?? DEFAULT_OBSERVATION_MAX_CHARS;
    this._preserveReasoning = Boolean(options.preserveReasoning);
    this.imageSupport = Boolean(options.imageSupport);
    this._shellKind = options.shellKind;
    this._defaultTimeoutSec = options.defaultTimeoutSec;
  }

  public get contextWindow(): number | undefined {
    return this._contextWindow;
  }

  public get endpoint(): string {
    return this._endpoint;
  }

  public get preserveReasoning(): boolean {
    return this._preserveReasoning;
  }

  public setShellKind(shellKind: ShellKind): void {
    this._shellKind = shellKind;
  }

  public setDefaultTimeoutSec(timeoutSec: number): void {
    this._defaultTimeoutSec = timeoutSec;
  }

  public updateRuntime(next: TelocityAgentModelRuntimeUpdate): void {
    this.llm = next.llm;
    if (next.modelName !== undefined) this.modelName = next.modelName;
    if (next.endpoint !== undefined) this._endpoint = next.endpoint;
    if (next.paramsKey !== undefined) this.paramsKey = next.paramsKey;
    if (next.streaming !== undefined) this.streaming = next.streaming;
    this._contextWindow = next.contextWindow;
    if (next.maxObservationChars !== undefined) {
      this.maxObservationChars = next.maxObservationChars;
    }
    if (next.preserveReasoning !== undefined) {
      this._preserveReasoning = next.preserveReasoning;
    }
    if (next.shellKind !== undefined) {
      this._shellKind = next.shellKind;
    }
    if (next.defaultTimeoutSec !== undefined) {
      this._defaultTimeoutSec = next.defaultTimeoutSec;
    }
  }

  public prepareApiMessages(
    messages: AgentMessage[],
    options?: PrepareApiMessagesOptions,
  ): Message[] {
    return prepareApiMessages(messages, {
      preserveReasoning: options?.preserveReasoning ?? this._preserveReasoning,
      includeTools: options?.includeTools ?? true,
      includeImages: options?.includeImages ?? this.imageSupport,
    });
  }

  private async runCompletion(
    messages: AgentMessage[],
    options: AgentQueryOptions = {},
    allowStreaming: boolean = true,
    allowTools: boolean = true,
  ): Promise<{
    content: string;
    usage?: AgentUsage;
    cost: number;
    finishReason?: string;
    rawResponse?: unknown;
    reasoning?: AgentReasoningInfo;
    reasoningPreserved: boolean;
    toolCalls?: ToolCall[];
    streamed: boolean;
  }> {
    const preserveReasoning = this._preserveReasoning;
    const apiMessages = this.prepareApiMessages(messages, {
      preserveReasoning,
      includeTools: allowTools,
      includeImages: allowTools && this.imageSupport,
    });
    const tracker = new ReasoningTracker();
    let rawResponse: unknown;
    let partialContent = "";
    let streamed = false;
    const useStreaming = allowStreaming && this.streaming;

    if (allowStreaming && options.onStreamStart) {
      options.onStreamStart();
    }

    try {
      const content = await this.llm.completion(apiMessages, {
        signal: options.signal,
        tracker,
        overrides: allowTools
          ? {
              tools: buildToolDefinitions(this._endpoint, {
                defaultTimeoutSec: this._defaultTimeoutSec,
                imageSupport: this.imageSupport,
              }),
              tool_choice: "auto",
            }
          : undefined,
        verbose:
          allowStreaming && options.onChunk
            ? async (chunk: string, isReasoning?: boolean) => {
                if (!isReasoning) {
                  partialContent += chunk;
                  streamed = true;
                }
                await options.onChunk!(chunk, isReasoning);
              }
            : false,
        endpointOptions: {
          isStreaming: useStreaming,
          onRawResponse: (raw: unknown) => {
            rawResponse = raw;
          },
        },
      });

      const meta = extractResponseMeta(rawResponse);
      const reasoning = this.extractReasoning(tracker, rawResponse);
      const toolCalls = allowTools ? extractToolCalls(rawResponse) : undefined;

      return {
        content,
        usage: meta.usage,
        cost: meta.cost,
        finishReason: meta.finishReason,
        rawResponse,
        reasoning,
        reasoningPreserved: preserveReasoning,
        toolCalls,
        streamed,
      };
    } catch (err) {
      if (isNodeError(err) && err.code === "MAX_TOKENS_REACHED") {
        // Providers report a cut-off response as an error; keep the partial
        // text and usage, with a length finish reason when none is reported.
        const meta = extractResponseMeta(rawResponse);
        const reasoning = this.extractReasoning(tracker, rawResponse);
        return {
          content: partialContent,
          usage: meta.usage,
          cost: meta.cost,
          finishReason: meta.finishReason ?? "length",
          rawResponse,
          reasoning,
          reasoningPreserved: preserveReasoning,
          streamed,
        };
      }
      throw err;
    } finally {
      // Runs on failure too, so a streamer can flush a partially shown turn.
      if (allowStreaming && options.onStreamEnd) {
        await options.onStreamEnd();
      }
    }
  }

  private extractReasoning(
    tracker: ReasoningTracker,
    rawResponse?: unknown,
  ): AgentReasoningInfo | undefined {
    const details = extractReasoningDetails(rawResponse);
    if (
      !tracker.unencrypted &&
      !tracker.encrypted &&
      !tracker.summary &&
      !details
    ) {
      return undefined;
    }
    return {
      unencrypted: tracker.unencrypted,
      encrypted: tracker.encrypted,
      summary: tracker.summary,
      ...(details ? { details } : {}),
    };
  }

  /**
   * One model call that must yield either tool calls or a final answer. A
   * malformed call, an empty response, or a cut-off response with no usable
   * tool calls raises a `FormatError` carrying the returned assistant content
   * (when any, with its raw response) plus a user-role correction, so the loop
   * can show the model what went wrong and retry. A clean text answer with no
   * tool calls returns `actions: []`, which `executeActions` treats as
   * submission.
   */
  public async query(
    messages: AgentMessage[],
    options: AgentQueryOptions = {},
  ): Promise<AgentMessage> {
    const result = await this.runCompletion(messages, options, true, true);
    const sharedMeta = {
      finishReason: result.finishReason,
      cost: result.cost,
      usage: result.usage,
      rawResponse: result.rawResponse,
      reasoning: result.reasoning,
      reasoningPreserved: result.reasoningPreserved,
      streamed: result.streamed,
    };

    let actions: AgentAction[];
    let toolCalls: ToolCall[] | undefined;

    if (result.toolCalls && result.toolCalls.length > 0) {
      actions = parseToolCalls(result.toolCalls, result.content, sharedMeta);
      toolCalls = result.toolCalls;
    } else if (
      result.finishReason === "length" ||
      result.finishReason === "max_output_tokens"
    ) {
      throw buildToolFormatError({
        error: `Response truncated at output token limit (finish_reason=${result.finishReason}).`,
        content: result.content,
        ...sharedMeta,
      });
    } else if (!result.content.trim()) {
      throw buildToolFormatError({
        error:
          "Empty response: expected a tool call or a non-empty final answer.",
        content: result.content,
        ...sharedMeta,
      });
    } else {
      // Plain-text assistant response with zero tool calls signals task completion
      actions = [];
    }

    return {
      role: "assistant",
      content: result.content,
      extra: {
        actions,
        ...(toolCalls ? { toolCalls } : {}),
        cost: result.cost,
        usage: result.usage,
        finishReason: result.finishReason,
        reasoning: result.reasoning,
        ...(result.reasoningPreserved ? { reasoningPreserved: true } : {}),
        response: result.rawResponse,
        streamed: result.streamed,
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      },
    };
  }

  /**
   * Tool-less, non-streaming completion used for compaction summaries; the
   * caller accounts for the call and installs the result.
   */
  public async queryText(
    messages: AgentMessage[],
    options: AgentQueryOptions = {},
  ): Promise<AgentMessage> {
    const result = await this.runCompletion(messages, options, false, false);
    return {
      role: "assistant",
      content: result.content,
      extra: {
        cost: result.cost,
        usage: result.usage,
        finishReason: result.finishReason,
        reasoning: result.reasoning,
        ...(result.reasoningPreserved ? { reasoningPreserved: true } : {}),
        response: result.rawResponse,
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      },
    };
  }

  /**
   * Pairs each output with the action that produced it by index, so a batch
   * that stopped early still gets the right `toolCallId` for its observations.
   */
  public formatObservationMessages(
    message: AgentMessage,
    outputs: ExecutionOutput[],
  ): AgentMessage[] {
    const actions = message.extra?.actions ?? [];
    return outputs.map((output, idx) =>
      formatObservationMessage(output, this.maxObservationChars, {
        toolCallId: actions[idx]?.toolCallId,
        shellKind: this._shellKind,
      }),
    );
  }

  public cancel(reason?: string, code?: string): void {
    this.llm.cancel(reason, code);
  }

  public serialize(): Record<string, unknown> {
    return {
      model_name: this.modelName,
      endpoint: this._endpoint,
      params_key: this.paramsKey,
      streaming: this.streaming,
      preserve_reasoning: this._preserveReasoning,
      image_support: this.imageSupport,
      context_window: this.contextWindow ?? null,
      model_type: "TelocityAgentModel",
    };
  }
}
