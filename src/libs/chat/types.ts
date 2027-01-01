import type {
  AgentImageAttachment,
  AgentReasoningInfo,
  AgentUsage,
} from "../agent/types.ts";
import type {
  ConfigParam,
  Endpoints,
  ModelConfig,
  NumberParam,
  OpenRouterProviderConfig,
  ReasoningEffortValue,
  StringParam,
} from "../types/index.ts";

export interface ChatMessageExtra {
  reasoning?: AgentReasoningInfo;
  reasoningPreserved?: boolean;
  usage?: AgentUsage;
  cost?: number;
  finishReason?: string;
  timestamp?: number;
  images?: AgentImageAttachment[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  extra?: ChatMessageExtra;
}

/**
 * Snapshot of the transport and model settings, written beside each chat-log
 * record so a resumed session can rebuild the model without its preset.
 *
 * `apiKey` is deliberately absent: snapshots never store credentials. When
 * the log is resumed without an explicit `-p`, the snapshot layers over a live
 * preset; `endpoint`/`url` are required only for the preset-less fallback.
 * Any model-side field added here
 * must also be picked up by `extractTelocityMeta` (`SNAPSHOT_MODEL_KEYS` plus
 * the explicit copies), otherwise resume silently drops it. `version` is
 * stamped with `CURRENT_STATE_VERSION`; neither it nor the `chat_format`
 * literal on the enclosing record is validated or migrated on read.
 */
export interface ChatTelocityMeta {
  version: number;
  paramsKey?: string;
  useReasoning: boolean;
  effort?: ReasoningEffortValue | null;
  preserveReasoning: boolean;
  imageSupport?: boolean;
  model?: StringParam;
  url?: string;
  endpoint?: Endpoints;
  rpm?: number;
  retryDelay?: number;
  maxAttempts?: number;
  maxFail?: number;
  tempValues?: number[];
  hardTimeout?: number;
  idleTimeout?: number;
  stripEmpty?: boolean;
  markdownBrainRot?: boolean;
  failureMeansDeath?: boolean;
  forceStream?: boolean;
  injectORSessionId?: boolean;
  allowH2?: boolean;
  extra_body?: Record<string, unknown>;
  temperature?: NumberParam;
  top_p?: NumberParam;
  top_k?: NumberParam;
  presence_penalty?: NumberParam;
  seed?: NumberParam;
  max_tokens?: NumberParam;
  reasoning_effort?: ConfigParam<ReasoningEffortValue>;
  chat_template_kwargs?: ConfigParam<{
    reasoning_effort?: ReasoningEffortValue;
    enable_thinking?: boolean;
    conversational_mode?: boolean;
    preserve_thinking?: boolean;
  }>;
  reasoning?: ConfigParam<{
    effort?: ReasoningEffortValue;
    enabled?: boolean;
  }>;
  thinking?: ConfigParam<{ type: "enabled" | "disabled" }>;
  include?: ConfigParam<string[]>;
  enable_thinking?: ConfigParam<boolean>;
  thinking_budget_tokens?: NumberParam;
  reasoning_control?: ConfigParam<boolean>;
  provider?: ConfigParam<OpenRouterProviderConfig>;
  session_id?: StringParam;
}

export interface ChatLogStats {
  apiCalls: number;
  totalTokens: number;
  cost: number;
}

export interface ChatLogMessageRecord extends ChatMessage {
  chat_format?: "telocity-chat-jsonl-1.0";
  telocity?: ChatTelocityMeta;
}

export interface ChatLogMetaRecord {
  type: "meta";
  chat_format: "telocity-chat-jsonl-1.0";
  telocity: ChatTelocityMeta;
  timestamp?: number;
}

export type ChatLogRecord = ChatLogMessageRecord | ChatLogMetaRecord;

export interface ChatLogData {
  chat_format: "telocity-chat-jsonl-1.0";
  telocity: ChatTelocityMeta;
  stats: ChatLogStats;
  messages: ChatMessage[];
}

export interface ChatRuntimeStatus {
  paramsKey: string;
  modelName: string;
  endpoint: string;
  reasoningType: ModelConfig["reasoningType"] | "snapshot";
  useReasoning: boolean;
  preserveReasoning: boolean;
  imageSupport: boolean;
  activeVariant: "reasoning" | "instruct" | "default" | "snapshot";
  effort: ReasoningEffortValue | null;
  effortPaths: string[];
  usingSnapshotFallback: boolean;
  stripEmpty?: boolean;
  markdownBrainRot?: boolean;
}

export interface ChatReasoningSwitchResult {
  changed: boolean;
  supported: boolean;
  status: ChatRuntimeStatus;
}

export interface ChatEffortSwitchResult {
  applied: boolean;
  switchedToReasoning: boolean;
  status: ChatRuntimeStatus;
}

export interface ChatQueryOptions {
  signal?: AbortSignal;
  onChunk?: (chunk: string, isReasoning?: boolean) => Promise<void> | void;
  onStreamEnd?: () => Promise<void> | void;
}
