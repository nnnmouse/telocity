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
/**
 * Context managers decide which messages reach the model before each step.
 * Selection never rewrites history: the first `N_PRESERVED_MESSAGES` messages
 * (system and task) always stay, a manager-owned `start` marks the first kept
 * message of the older tail, and the modes differ in whether the dropped range
 * is replaced by a model-written summary (which is appended to the trajectory).
 * Selection runs before every model call, and compaction is itself a billed
 * model call.
 */
import type {
  AgentContextManager,
  AgentContextTarget,
  AgentMessage,
  ContextMode,
} from "./types.ts";

import { log, x } from "../core/index.ts";
import { extractReasoningDetails } from "./model.ts";
import {
  DEFAULT_COMPACTION_PROMPT_TEMPLATE,
  DEFAULT_COMPACTION_SUMMARY_TEMPLATE,
  renderAgentTemplate,
} from "./templates.ts";

export const N_PRESERVED_MESSAGES = 2;
export const CHARS_PER_TOKEN = 4;
export const ESTIMATED_IMAGE_TOKENS = 1000;

export interface TokenEstimateOptions {
  preserveReasoning?: boolean;
  endpoint?: string;
  imageSupport?: boolean;
}

export function isAssistantMessage(message: AgentMessage): boolean {
  return message.role === "assistant";
}

/**
 * Approximate token count for one message: serializes the content that
 * `prepareApiMessages` would replay (tool calls and the active endpoint's
 * reasoning carriers included; OpenRouter details are preferred over the plain
 * reasoning field so the same text is not counted twice) and divides by
 * `CHARS_PER_TOKEN`; attached images add a flat allowance.
 */
export function estimateMessageTokens(
  message: AgentMessage,
  options: TokenEstimateOptions = {},
): number {
  const payloadObj: Record<string, unknown> = {
    role: message.role,
    content: message.content,
  };

  if (options.preserveReasoning && isAssistantMessage(message)) {
    const reasoning = message.extra?.reasoning;
    const details =
      Array.isArray(reasoning?.details) && reasoning.details.length > 0
        ? reasoning.details
        : extractReasoningDetails(message.extra?.response);
    const endpoint = options.endpoint;

    if (endpoint === "openrouter-chat") {
      if (details && details.length > 0) {
        payloadObj["reasoning_details"] = details;
      } else if (reasoning?.unencrypted) {
        payloadObj["reasoning"] = reasoning.unencrypted;
      }
    } else if (
      endpoint === "responses" ||
      endpoint === "openrouter-responses"
    ) {
      if (reasoning?.encrypted) {
        payloadObj["encrypted_reasoning"] = reasoning.encrypted;
      }
      if (reasoning?.unencrypted) {
        payloadObj["reasoning_content"] = reasoning.unencrypted;
      }
      if (reasoning?.summary) {
        payloadObj["reasoning_summary"] = reasoning.summary;
      }
    } else {
      if (reasoning?.unencrypted) {
        payloadObj["reasoning_content"] = reasoning.unencrypted;
      }
      if (reasoning?.encrypted) {
        payloadObj["encrypted_reasoning"] = reasoning.encrypted;
      }
      if (!endpoint && !reasoning?.unencrypted && !reasoning?.encrypted) {
        if (details && details.length > 0) {
          payloadObj["reasoning_details"] = details;
        } else if (reasoning?.summary) {
          payloadObj["reasoning_summary"] = reasoning.summary;
        }
      }
    }
  }

  if (
    isAssistantMessage(message) &&
    Array.isArray(message.extra?.toolCalls) &&
    message.extra.toolCalls.length > 0
  ) {
    payloadObj["tool_calls"] = message.extra.toolCalls;
  }

  const payload = JSON.stringify(payloadObj);
  let tokens = Math.max(1, Math.floor(payload.length / CHARS_PER_TOKEN));
  if (
    options.imageSupport &&
    Array.isArray(message.extra?.images) &&
    message.extra.images.length > 0
  ) {
    tokens += message.extra.images.length * ESTIMATED_IMAGE_TOKENS;
  }
  return tokens;
}

/**
 * Best-effort size of the current context. The newest assistant message with
 * recorded usage anchors it: the billed prompt or total replaces the estimate
 * of everything before, and the remaining messages are estimated and added.
 * The anchor only counts when its `reasoningPreserved` mode matches the current
 * one, because replaying reasoning changes the prompt size; the scan stops at
 * the newest assistant regardless, so older usage is never reused.
 *
 * With preservation off the recorded prompt tokens exclude the reply, so the
 * anchor message itself is added; with it on the recorded total already
 * includes the reply and only the trailing messages are added.
 */
export function estimateContextTokens(
  messages: AgentMessage[],
  options: TokenEstimateOptions = {},
): number {
  const preserveReasoning = Boolean(options.preserveReasoning);

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && isAssistantMessage(msg)) {
      const modeMatches =
        Boolean(msg.extra?.reasoningPreserved) === preserveReasoning;
      if (modeMatches) {
        const promptTokens = msg.extra?.usage?.promptTokens;
        const reportedTotal = msg.extra?.usage?.totalTokens;
        let trailing = 0;
        for (let j = i + 1; j < messages.length; j++) {
          const m = messages[j];
          if (m) trailing += estimateMessageTokens(m, options);
        }

        if (!preserveReasoning) {
          if (typeof promptTokens === "number" && promptTokens > 0) {
            return (
              promptTokens + estimateMessageTokens(msg, options) + trailing
            );
          }
          if (typeof reportedTotal === "number" && reportedTotal > 0) {
            return reportedTotal + trailing;
          }
        } else {
          if (typeof reportedTotal === "number" && reportedTotal > 0) {
            return reportedTotal + trailing;
          }
          if (typeof promptTokens === "number" && promptTokens > 0) {
            return (
              promptTokens + estimateMessageTokens(msg, options) + trailing
            );
          }
        }
      }
      break;
    }
  }

  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg, options);
  }
  return total;
}

/**
 * Chooses a new `start` for truncation, always on an assistant-message boundary
 * so a tool batch (assistant turn plus observations) is not split. Starting
 * from the newest assistant it moves the cut backward one whole turn at a time
 * while the kept prefix plus tail stays under `budgetTokens`; the newest turn
 * is kept even if it alone exceeds the budget. Returns null when no cut would
 * actually drop messages: there is no assistant boundary past the preserved
 * prefix, or the budget already covers every turn after it.
 */
export function findTruncationStart(
  messages: AgentMessage[],
  start: number,
  budgetTokens: number,
  options: TokenEstimateOptions = {},
): number | null {
  const effectiveStart = Math.max(start, N_PRESERVED_MESSAGES);
  const candidates: number[] = [];

  for (let i = effectiveStart; i < messages.length; i++) {
    const msg = messages[i];
    if (msg && isAssistantMessage(msg)) {
      candidates.push(i);
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  let cut = candidates[candidates.length - 1]!;
  let keptTokens = 0;
  const headerLimit = Math.min(N_PRESERVED_MESSAGES, messages.length);
  for (let i = 0; i < headerLimit; i++) {
    const msg = messages[i];
    if (msg) keptTokens += estimateMessageTokens(msg, options);
  }
  for (let i = cut; i < messages.length; i++) {
    const msg = messages[i];
    if (msg) keptTokens += estimateMessageTokens(msg, options);
  }

  for (let idx = candidates.length - 2; idx >= 0; idx--) {
    const prev = candidates[idx]!;
    const current = candidates[idx + 1]!;
    let segmentTokens = 0;
    for (let i = prev; i < current; i++) {
      const msg = messages[i];
      if (msg) segmentTokens += estimateMessageTokens(msg, options);
    }
    keptTokens += segmentTokens;
    if (keptTokens > budgetTokens) {
      break;
    }
    cut = prev;
  }

  return cut > effectiveStart ? cut : null;
}

export class FullContextManager implements AgentContextManager {
  // oxlint-disable-next-line require-await
  public async selectMessages(
    agent: AgentContextTarget,
  ): Promise<AgentMessage[]> {
    return [...agent.messages];
  }

  public serialize(): Record<string, unknown> {
    return { mode: "full" };
  }
}

export interface TruncateContextConfig {
  contextWindow?: number;
  threshold?: number;
  keepRatio?: number;
}

/**
 * Drops the oldest turns once the estimate crosses `threshold` of the window,
 * aiming to get back under `keepRatio` of it. The window is captured when the
 * manager is built; `agent.model.contextWindow` is only consulted when no
 * window was configured. `start` moves only forward, so a dropped turn never
 * comes back.
 */
export class TruncateContextManager implements AgentContextManager {
  private readonly contextWindow?: number;
  private readonly threshold: number;
  private readonly keepRatio: number;
  private start: number = N_PRESERVED_MESSAGES;
  private nTruncations: number = 0;

  public constructor(config: TruncateContextConfig = {}) {
    this.contextWindow = config.contextWindow;
    this.threshold = config.threshold ?? 0.9;
    this.keepRatio = config.keepRatio ?? 0.5;
  }

  // oxlint-disable-next-line require-await
  public async selectMessages(
    agent: AgentContextTarget,
  ): Promise<AgentMessage[]> {
    const activeWindow = this.contextWindow ?? agent.model.contextWindow;
    const estimateOptions: TokenEstimateOptions = {
      preserveReasoning: agent.model.preserveReasoning,
      endpoint: agent.model.endpoint,
      imageSupport: agent.model.imageSupport,
    };
    const messages = [
      ...agent.messages.slice(0, N_PRESERVED_MESSAGES),
      ...agent.messages.slice(this.start),
    ];

    if (!activeWindow || activeWindow <= 0) {
      return messages;
    }

    const tokens = estimateContextTokens(messages, estimateOptions);
    if (tokens < this.threshold * activeWindow) {
      return messages;
    }

    const budget = Math.max(1, Math.floor(this.keepRatio * activeWindow));
    const newStart = findTruncationStart(
      agent.messages,
      this.start,
      budget,
      estimateOptions,
    );
    if (newStart === null) {
      return messages;
    }

    this.start = newStart;
    this.nTruncations += 1;

    return [
      ...agent.messages.slice(0, N_PRESERVED_MESSAGES),
      ...agent.messages.slice(this.start),
    ];
  }

  public serialize(): Record<string, unknown> {
    return {
      mode: "truncate",
      start: this.start,
      n_truncations: this.nTruncations,
      threshold: this.threshold,
      keep_ratio: this.keepRatio,
    };
  }
}

export interface CompactContextConfig {
  contextWindow?: number;
  threshold?: number;
  promptTemplate?: string;
  summaryTemplate?: string;
}

/**
 * Replaces the dropped range with a model-written summary. It does nothing
 * until there are at least two messages from `start` onward; when the estimate
 * crosses `threshold` it asks for a summary through `queryText` (no tools, no
 * streaming), bills that call to the agent as a step, appends the rendered
 * summary as a user message carrying `extra.compaction`, and moves `start` onto
 * it. An empty summary is not installed and the range is left in place, so a
 * later step would try again and bill another compaction; instead one empty
 * summary disables compaction for the rest of the run.
 */
export class CompactContextManager implements AgentContextManager {
  private readonly contextWindow?: number;
  private readonly threshold: number;
  private readonly promptTemplate: string;
  private readonly summaryTemplate: string;
  private start: number = N_PRESERVED_MESSAGES;
  private nCompactions: number = 0;
  private compactionDisabled: boolean = false;

  public constructor(config: CompactContextConfig = {}) {
    this.contextWindow = config.contextWindow;
    this.threshold = config.threshold ?? 0.9;
    this.promptTemplate =
      config.promptTemplate ?? DEFAULT_COMPACTION_PROMPT_TEMPLATE;
    this.summaryTemplate =
      config.summaryTemplate ?? DEFAULT_COMPACTION_SUMMARY_TEMPLATE;
  }

  public async selectMessages(
    agent: AgentContextTarget,
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    const activeWindow = this.contextWindow ?? agent.model.contextWindow;
    const messages = [
      ...agent.messages.slice(0, N_PRESERVED_MESSAGES),
      ...agent.messages.slice(this.start),
    ];

    if (this.compactionDisabled) {
      return messages;
    }

    if (!activeWindow || activeWindow <= 0) {
      return messages;
    }

    // Need at least one turn beyond the preserved messages to compact
    if (agent.messages.length <= this.start + 1) {
      return messages;
    }

    const estimateOptions: TokenEstimateOptions = {
      preserveReasoning: agent.model.preserveReasoning,
      endpoint: agent.model.endpoint,
      imageSupport: agent.model.imageSupport,
    };
    const tokens = estimateContextTokens(messages, estimateOptions);
    if (tokens < this.threshold * activeWindow) {
      return messages;
    }

    const request: AgentMessage = {
      role: "user",
      content: this.promptTemplate,
      extra: {
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      },
    };

    const response = await agent.model.queryText([...messages, request], {
      signal,
    });
    agent.nCalls += 1;
    agent.cost += response.extra?.cost ?? 0;
    agent.totalTokens += response.extra?.usage?.totalTokens ?? 0;

    const summary = response.content.trim();
    if (!summary) {
      // Retrying is hopeless and bills another call every step: stop for this
      // run, leaving the history over threshold until the run ends.
      this.compactionDisabled = true;
      log(x.a.s.m.c.swe.compactionEmptyWarning);
      return messages;
    }

    const replacedRange: [number, number] = [this.start, agent.messages.length];
    const summaryContent = renderAgentTemplate(this.summaryTemplate, {
      Summary: summary,
      summary,
    });

    agent.addMessages({
      role: "user",
      content: summaryContent,
      extra: {
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        compaction: {
          replacedMessages: replacedRange,
          request,
          response,
        },
      },
    });

    this.start = agent.messages.length - 1;
    this.nCompactions += 1;

    return [
      ...agent.messages.slice(0, N_PRESERVED_MESSAGES),
      ...agent.messages.slice(this.start),
    ];
  }

  public serialize(): Record<string, unknown> {
    return {
      mode: "compact",
      start: this.start,
      n_compactions: this.nCompactions,
      threshold: this.threshold,
      compaction_disabled: this.compactionDisabled,
    };
  }
}

export function createContextManager(options: {
  mode: ContextMode;
  contextWindow?: number;
  threshold?: number;
  keepRatio?: number;
}): AgentContextManager {
  switch (options.mode) {
    case "truncate":
      return new TruncateContextManager({
        contextWindow: options.contextWindow,
        threshold: options.threshold,
        keepRatio: options.keepRatio,
      });
    case "compact":
      return new CompactContextManager({
        contextWindow: options.contextWindow,
        threshold: options.threshold,
      });
    case "full":
    default:
      return new FullContextManager();
  }
}
