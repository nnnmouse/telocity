/**
 * Shared contracts for the LLM layer: endpoint payloads, strategy interfaces,
 * configuration schema, and the JSONL batch exchange format.
 *
 * Runtime constants live here alongside the types because the config validator
 * and the strategies import them as values.
 */
import type { Agent as HttpAgent } from "node:http";
import type { ClientHttp2Session } from "node:http2";
import type { Agent as HttpsAgent } from "node:https";
import type { TLSSocket } from "node:tls";

import type { BaseAppConfig } from "./types.ts";

export interface IMiniResponseHeaders {
  get(name: string): string | null;
}

export interface CancellableJob {
  cancel: () => void;
}

/**
 * Transport resources owned by one job: pooled HTTP agents, the HTTP/2
 * sessions and sockets that may stay alive, and the per-authority protocol
 * decision.
 *
 * The job (LLM instance, chat session, agent session) creates one context and
 * reuses it for all of its requests, so one probe pins HTTP/2 versus HTTP/1.1
 * per authority until `evictHost` drops it; stray calls that pass no context
 * fall back to a shared process-wide one. The maps are engine bookkeeping,
 * not a caller API. `shutdown` drains gracefully (GOAWAY/FIN, bounded wait)
 * then destroys, while `destroy` is immediate and terminal: afterwards
 * `llmFetch` rejects with `TypeError("fetch failed")`, which is the path
 * `LLM.cancel` takes.
 */
export interface INetworkContext {
  readonly httpAgent: HttpAgent;
  readonly httpsAgent: HttpsAgent;
  readonly h2Sessions: Map<string, ClientHttp2Session>;
  readonly h2IdleTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly h2ActiveRequests: Map<string, number>;
  readonly protocolCache: Map<string, "h2" | "http/1.1">;
  readonly pendingProbes: Map<string, Promise<"h2" | "http/1.1">>;
  readonly activeProbeSockets: Set<TLSSocket>;
  readonly probeSafetyTimers: Set<ReturnType<typeof setTimeout>>;
  readonly establishedSockets: Map<string, TLSSocket>;

  destroy(): void;
  shutdown(): Promise<void>;
  isDestroyed(): boolean;
  evictHost(authority: string): void;
}

export interface GenerateOptions {
  localJSONL?: boolean;
  regex?: string;
  dryRun?: boolean;
}

/**
 * Error shape for failed API calls. `status` is the HTTP status, `retryAfter`
 * is the server's backoff hint in seconds, and `code` is the internal error
 * code, such as `API_ERROR_429`.
 */
export interface LLMAPIError extends Error {
  code?: string;
  status?: number;
  retryAfter?: number;
}

export type OutputTextPart = {
  type: "output_text";
  text: string;
};

export type ReasoningTextPart = {
  type: "reasoning_text";
  text: string;
};

export type MessageOutputItem = {
  type: "message";
  id?: string;
  role?: "assistant";
  content: OutputTextPart[];
};

export type ReasoningOutputItem = {
  type: "reasoning";
  id?: string;
  summary?: { type: "summary_text"; text: string }[];
  encrypted_content?: string | null;
  content?: ReasoningTextPart[];
};

export type FunctionCallOutputItem = {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
};

export type FunctionCallOutputResultItem = {
  type: "function_call_output";
  call_id: string;
  output: string;
};

export type OutputItem =
  | MessageOutputItem
  | ReasoningOutputItem
  | FunctionCallOutputItem
  | FunctionCallOutputResultItem;

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: ToolCallFunction;
}

export interface ToolCallDelta {
  index?: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface ResponsesToolDefinition {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export type ToolDefinition = ChatToolDefinition | ResponsesToolDefinition;

export type ToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } }
  | { type: "function"; name: string };

/**
 * One decoded provider payload: an SSE event while streaming, or a full
 * response body when not. Kept loose because every endpoint family reports
 * deltas differently. Strategies narrow on the branch they understand:
 * `choices` for chat/completions, `output`/`response` for responses, and the
 * error fields for provider-side failures.
 */
export type ParsedStreamChunk = {
  type?: string;
  delta?: string;
  text?: string;
  error?: { message?: string; type?: string; code?: string | number };
  response?: {
    id?: string;
    status?: string;
    error?: { message?: string; code?: string | number };
    output?: OutputItem[];
    incomplete_details?: {
      reason?: string;
    };
  };
  output?: OutputItem[];
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      content?: string;
      reasoning_content?: string; // llama and deepseek APIs
      reasoning?: string; // openrouter
      tool_calls?: ToolCallDelta[];
    };
    message?: {
      content?: string;
      reasoning_content?: string; // llama and deepseek APIs
      reasoning?: string; // openrouter
      tool_calls?: ToolCall[];
    };
    text?: string;
  }>;
  item?: OutputItem;
};

export type ImageContentPart = {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "low" | "high" | "auto";
  };
};

export type InputAudioContentPart = {
  type: "input_audio";
  input_audio: {
    data: string;
    format: string;
  };
};

export type TextContentPart = {
  type: "text";
  text: string;
};

export type MessageContent =
  | string
  | (TextContentPart | ImageContentPart | InputAudioContentPart)[];

export interface OpenRouterReasoningDetail {
  type: string;
  index?: number;
  format?: string;
  text?: string;
  summary?: string;
  data?: string; // For encrypted chunks
  signature?: string | null;
}

/**
 * A single conversation turn in the shape the supported endpoints accept.
 *
 * `content` is plain text or an array of text/image/audio parts. Reasoning
 * travels in provider-specific carriers: `reasoning_content` for llama.cpp and
 * DeepSeek, `reasoning`/`reasoning_details` for OpenRouter.
 */
export interface Message {
  role: string;
  content: MessageContent;
  reasoning_content?: string;
  encrypted_reasoning?: string;
  reasoning?: string;
  reasoning_summary?: string;
  reasoning_details?: OpenRouterReasoningDetail[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export type ResponsesInputContentPart =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string }
  | {
      type: "input_image";
      image_url?: string;
      image_base64?: string;
    };

export interface ResponsesMessage {
  type: "message";
  role: string;
  content: ResponsesInputContentPart[];
}

export type ResponsesInputItem =
  | ResponsesMessage
  | ReasoningOutputItem
  | FunctionCallOutputItem
  | FunctionCallOutputResultItem;

export type StreamChunkKind =
  | "delta"
  | "output"
  | "conditional"
  | "reasoning"
  | "reasoning_output";

export interface StreamChunkItem {
  text: string;
  kind: StreamChunkKind;
}

export const VALID_REASONING_EFFORT_VALUES = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffortValue =
  (typeof VALID_REASONING_EFFORT_VALUES)[number];

export interface JsonSchemaResponseFormat {
  type: "json_schema";
  json_schema: {
    name: string;
    description?: string;
    schema: Record<string, unknown>;
    strict?: boolean;
  };
}
export type ResponseFormat =
  | JsonSchemaResponseFormat
  | { type: "text" | "json_object" }
  | Record<string, unknown>;

export type ResponsesPayload = {
  input: ResponsesInputItem[] | string;
  instructions?: string;
  model?: string;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  presence_penalty?: number;
  seed?: number;
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  store?: boolean;
  include?: string[];
  reasoning?: {
    effort?: ReasoningEffortValue;
    summary?: "auto" | boolean;
  }; // official v1/responses API
  response_format?: ResponseFormat;
  grammar?: string; // llama
  chat_template_kwargs?: {
    reasoning_effort?: ReasoningEffortValue; // gptoss
    enable_thinking?: boolean /* Alibaba Cloud */;
    conversational_mode?: boolean; // Nemotron
    preserve_thinking?: boolean; // Nemotron
    [key: string]: unknown;
  }; // llama
  provider?: OpenRouterProviderConfig; // openrouter exclusive
  session_id?: string; // openrouter exclusive
  max_tokens?: number;
};

export interface OpenRouterProviderConfig {
  order?: string[];
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  data_collection?: "allow" | "deny";
  zdr?: boolean;
  enforce_distillable_text?: boolean;
  only?: string[];
  ignore?: string[];
  quantizations?: string[];
  sort?: string | { by: string; partition?: string };
  preferred_min_throughput?:
    | number
    | { p50?: number; p75?: number; p90?: number; p99?: number };
  preferred_max_latency?:
    | number
    | { p50?: number; p75?: number; p90?: number; p99?: number };
  max_price?: {
    prompt?: number;
    completion?: number;
    request?: number;
    image?: number;
  };
}

export type ChatCompletionsPayload = {
  messages: Message[];
  stream: boolean;
  model?: string;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  seed?: number;
  reasoning_effort?: ReasoningEffortValue; // official v1/chat/completions
  reasoning?: { effort?: ReasoningEffortValue; enabled?: boolean };
  thinking?: { type: "enabled" | "disabled" }; // DeepSeek
  chat_template_kwargs?: {
    reasoning_effort?: ReasoningEffortValue; // gptoss
    enable_thinking?: boolean /* Alibaba Cloud */;
    conversational_mode?: boolean; // Nemotron
    preserve_thinking?: boolean; // Nemotron
    [key: string]: unknown;
  }; // llama
  enable_thinking?: boolean; // Alibaba Cloud
  response_format?: ResponseFormat;
  grammar?: string; // llama
  provider?: OpenRouterProviderConfig; // openrouter exclusive
  session_id?: string; // openrouter exclusive
  thinking_budget_tokens?: number; // llama
  reasoning_control?: boolean; // llama
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  max_tokens?: number;
};

export type CompletionsPayload = {
  prompt: string;
  stream: boolean;
  model?: string;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  seed?: number;
  reasoning_effort?: ReasoningEffortValue;
  chat_template_kwargs?: {
    reasoning_effort?: ReasoningEffortValue; // gptoss
    enable_thinking?: boolean /* Alibaba Cloud */;
    conversational_mode?: boolean; // Nemotron
    preserve_thinking?: boolean; // Nemotron
    [key: string]: unknown;
  }; // llama
  grammar?: string; // llama
  max_tokens?: number;
};

/**
 * A togglable setting: `[enabled, value]`.
 *
 * Disabled params are skipped when a strategy builds a payload, so a preset can
 * carry a value the user turned off without it leaking into the request.
 */
export type ConfigParam<T> = readonly [enabled: boolean, value: T];

/**
 * A prompt setting as `[enabled, text]`, optionally with the chat role to send
 * it as (`[enabled, text, role]`). The LLM constructor normalizes the text
 * before either strategy sees it.
 */
export type PromptParam =
  | ConfigParam<string>
  | readonly [enabled: boolean, value: string, role: string];

export type StringParam = ConfigParam<string>;
export type NumberParam = ConfigParam<number>;

/**
 * Logical endpoint family, resolved to a concrete `BackendStrategy` by
 * `resolveStrategy` and to a relative request path by
 * `getRelativePathForEndpoint`. "deepseek" reuses chat/completions; the
 * OpenRouter entries add OpenRouter headers and payload fields.
 */
export type Endpoints =
  | "chatcompletions"
  | "completions"
  | "responses"
  | "deepseek"
  | "openrouter-chat"
  | "openrouter-responses";

/**
 * Everything an LLM instance can be configured with: transport, prompts,
 * sampling, provider extensions, and batch budgets.
 *
 * Callers pass resolved preset values and CLI overrides; `resolveConfig`
 * validates each supplied value and assigns it onto the instance, while the
 * concrete LLM classes carry the defaults. Orchestration-only knobs are
 * consumed outside request payloads and documented in `docs/config.md`.
 */
export interface LLMConfigurableProps {
  url?: string;
  endpoint?: Endpoints;
  apiKey?: string;
  rpm?: number;
  retryDelay?: number; // milliseconds
  maxAttempts?: number;
  maxFail?: number;
  tempValues?: number[];
  model?: StringParam;
  images?: string[];
  audio?: { data: string; format: string };
  temperature?: NumberParam;
  top_p?: NumberParam;
  top_k?: NumberParam;
  presence_penalty?: NumberParam;
  seed?: NumberParam;
  hardTimeout?: number; // minutes
  idleTimeout?: number; // minutes
  reasoning_effort?: ConfigParam<ReasoningEffortValue>; // official v1/chat/completions
  chat_template_kwargs?: ConfigParam<{
    /* llama */
    reasoning_effort?: ReasoningEffortValue; // gptoss
    enable_thinking?: boolean /* Alibaba Cloud */;
    conversational_mode?: boolean; // Nemotron
    preserve_thinking?: boolean; // Nemotron
  }>;
  reasoning?: ConfigParam<{ effort?: ReasoningEffortValue; enabled?: boolean }>; // official v1/responses API
  thinking?: ConfigParam<{ type: "enabled" | "disabled" }>; // DeepSeek
  include?: ConfigParam<string[]>; // v1/responses
  enable_thinking?: ConfigParam<boolean>; // Alibaba Cloud
  response_format?: ConfigParam<ResponseFormat>;
  grammar?: ConfigParam<string>; // llama
  provider?: ConfigParam<OpenRouterProviderConfig>; // openrouter exclusive
  thinking_budget_tokens?: NumberParam; // llama
  reasoning_control?: ConfigParam<boolean>; // llama
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  max_tokens?: NumberParam;
  systemPrompt?: PromptParam;
  prependPrompt?: PromptParam;
  prefill?: PromptParam;
  lastIndex?: number;
  chunkSize: number;
  batchSize: number;
  parallel: number;
  previousReasoning?: {
    encrypted?: string | null;
    unencrypted?: string | null;
  };
  retryFailedFrom?: string;
  stripEmpty?: boolean;
  markdownBrainRot?: boolean;
  failureMeansDeath?: boolean;
  forceStream?: boolean;
  injectORSessionId?: boolean; // openrouter exclusive
  session_id?: StringParam; // openrouter exclusive
  networkContext?: INetworkContext;
  extra_body?: Record<string, unknown>;
  allowH2?: boolean;
}

/**
 * Config props that also have a payload counterpart. Strategies list the subset
 * they support via `supportedParams`, and `LLM` copies only those into
 * `StrategyContext.commonParams`; everything else is consumed by the
 * orchestration layer.
 */
export type MappableParamKey = Extract<
  keyof LLMConfigurableProps,
  keyof ChatCompletionsPayload | keyof ResponsesPayload
>;

/**
 * Stop levels for batch runs: `requested` stops scheduling new work,
 * `forceful` stops after the current batch. Neither aborts in-flight requests;
 * that requires an explicit `cancel()`. The batch runner sets `requested` on
 * Ctrl-C and escalates to `forceful` after a grace period.
 */
export type TerminationState = "none" | "requested" | "forceful";

/**
 * State-format version embedded in persisted artifacts (chat logs and JSONL
 * batch metadata). It is recorded for forward detection but not validated on
 * read yet.
 */
export const CURRENT_STATE_VERSION = 1;

export const OPENROUTER_BATCH_ENDPOINTS = [
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
  "/v1/embeddings",
  "/v1/images/generations",
  "/v1/audio/transcriptions",
  "/v1/audio/speech",
] as const;

export type OpenRouterBatchEndpoint =
  (typeof OPENROUTER_BATCH_ENDPOINTS)[number];

/**
 * Optional OpenRouter Batch API defaults stored on a preset's `metadata`.
 * Kept separate from sync `model.provider` because OpenRouter's Batch API only
 * accepts `only` and `allow_fallbacks` (and rejects sync routing keys like
 * `order`, `sort`, or `zdr`).
 */
export interface OpenRouterBatchMetadata {
  model?: string;
  endpoint?: OpenRouterBatchEndpoint;
  provider?: {
    only?: string[];
    allow_fallbacks?: boolean;
  };
  callback_url?: string;
}

interface ConfigMetadata {
  helptext_key?: string;
  stripTags?: { start: string; end: string };
  display?: boolean;
  localJSONL?: boolean;
  stripEmpty?: boolean;
  markdownBrainRot?: boolean;
  defaultReasoning?: boolean;
  substitutionPrefix?: string;
  forceStream?: boolean;
  injectORSessionId?: boolean; // openrouter exclusive
  allowH2?: boolean;
  contextWindow?: number;
  preserveReasoning?: boolean;
  imageSupport?: boolean;
  orBatch?: OpenRouterBatchMetadata; // openrouter exclusive
}

/**
 * The subset of `LLMConfigurableProps` a preset may set per model. Per-variant
 * prompts live in `ConfigPrompt`; everything outside both is global
 * configuration.
 */
export type ConfigModelParams = Pick<
  LLMConfigurableProps,
  | "chunkSize"
  | "batchSize"
  | "parallel"
  | "maxAttempts"
  | "tempValues"
  | "url"
  | "endpoint"
  | "apiKey"
  | "rpm"
  | "retryDelay"
  | "maxFail"
  | "stripEmpty"
  | "markdownBrainRot"
  | "failureMeansDeath"
  | "model"
  | "temperature"
  | "top_p"
  | "top_k"
  | "presence_penalty"
  | "seed"
  | "hardTimeout"
  | "idleTimeout"
  | "reasoning_effort" // official v1/chat/completions
  | "chat_template_kwargs" // llama
  | "reasoning" // official v1/responses
  | "thinking" // DeepSeek
  | "include" // v1/responses
  | "enable_thinking" // Alibaba Cloud
  | "response_format"
  | "grammar" // llama
  | "provider" // openrouter exclusive
  | "session_id" // openrouter exclusive
  | "thinking_budget_tokens" // llama
  | "reasoning_control" // llama
  | "max_tokens"
  | "extra_body"
  | "allowH2"
>;

export interface ConfigPrompt {
  defSys?: PromptParam;
  defPrep?: PromptParam;
  defPrefill?: PromptParam;
}

/**
 * One model variant: per-preset parameters plus the default prompts to use when
 * the variant is active.
 */
export interface ConfigModelVariant {
  prompt?: ConfigPrompt;
  model: Partial<ConfigModelParams>;
}

interface ModelConfigBase {
  reasoningType: "reason_and_instruct" | "instruct_only" | "reason_only";
  metadata: ConfigMetadata;
}

export interface InstructOnlyModelConfig extends ModelConfigBase {
  reasoningType: "instruct_only";
  default: ConfigModelVariant;
}

export interface ReasonOnlyModelConfig extends ModelConfigBase {
  reasoningType: "reason_only";
  default: ConfigModelVariant;
}

export interface ReasonAndInstructModelConfig extends ModelConfigBase {
  reasoningType: "reason_and_instruct";
  instruct: ConfigModelVariant;
  reasoning: ConfigModelVariant;
}

/**
 * A named preset. `reasoningType` decides which variants must exist:
 * instruct-only and reason-only presets use `default`, while a combined preset
 * keeps separate `instruct` and `reasoning` variants.
 */
export type ModelConfig =
  | InstructOnlyModelConfig
  | ReasonOnlyModelConfig
  | ReasonAndInstructModelConfig;

export type ParamConfigs = Record<string, ModelConfig>;

export type SweAgentMode = "confirm" | "yolo" | "human";

export type SweContextMode = "full" | "truncate" | "compact";

export interface SweConfig {
  mode?: SweAgentMode;
  stepLimit?: number;
  costLimit?: number;
  wallTimeLimitSeconds?: number;
  timeout?: number;
  maxConsecutiveFormatErrors?: number;
  contextMode?: SweContextMode;
  contextWindow?: number;
  contextThreshold?: number;
  contextKeepRatio?: number;
  maxObservationChars?: number;
  confirmExit?: boolean;
  shell?: string;
  outputPath?: string;
  systemTemplate?: string;
  instanceTemplate?: string;
  extraInstructions?: string;
  platformInstructions?: Partial<Record<"win32" | "linux" | "darwin", string>>;
}

/**
 * Persisted global configuration. Per-command model names fall back to
 * `DEFAULT_MODEL`; `PARAM_CONFIGS` holds the named presets; `SWE` carries the
 * agent defaults; `VERSION` tracks the config file schema.
 */
export interface AppConfig extends BaseAppConfig {
  DEFAULT_MODEL: string;
  DEFAULT_MODEL_BT?: string;
  DEFAULT_MODEL_BP?: string;
  DEFAULT_MODEL_OS?: string;
  DEFAULT_MODEL_SWE?: string;
  DEFAULT_MODEL_CHAT?: string;
  DEFAULT_REASONING: boolean;
  HARD_TIMEOUT: number;
  IDLE_TIMEOUT: number;
  CHUNK_SIZE: number;
  BATCH_SIZE: number;
  PARALLEL: number;
  URL: string;
  ENDPOINT?: Endpoints;
  RPM: number;
  MAX_FAIL?: number;
  RETRY_DELAY: number;
  FAILURE_MEANS_DEATH?: boolean;
  SOURCE_LANGUAGE: string;
  TARGET_LANGUAGE: string;
  TEMPLATES?: Record<string, string>;
  PARAM_CONFIGS: ParamConfigs;
  PREFIX_REPLACEMENTS?: Record<string, string>;
  SWE?: SweConfig;
  VERSION?: number;
}

/**
 * Collects reasoning output during one completion. Endpoints expose it either
 * as encrypted blobs (replayed verbatim) or as plain text (streamed and
 * accumulated), so the tracker keeps both channels plus a summary.
 */
export interface IReasoningTracker {
  encrypted: string | null;
  unencrypted: string | null;
  summary: string | null;

  processOutputItem(
    item: OutputItem,
  ): { text: string; isReasoning: boolean } | null;
  appendUnencrypted(delta: string): void;
}

/**
 * Per-request state shared between the LLM loop and a strategy.
 *
 * `commonParams` is filtered against `supportedParams`; `prefill` is applied by
 * payload builders; `accumulator` is owned by the streaming loop and only
 * touched by the accumulate/finalize hooks; `emittedAnyDelta` records that
 * streamed text has started so late fallback output is not replayed.
 */
export interface StrategyContext {
  commonParams: Record<string, unknown>;
  prefill?: PromptParam;
  previousReasoning?: {
    encrypted?: string | null;
    unencrypted?: string | null;
  };
  reasoningTracker: IReasoningTracker;
  emittedAnyDelta?: boolean;
  accumulator?: unknown;
}

export interface GetHeadersOpts {
  apiKey?: string;
}

/**
 * Adapter for one endpoint family: build the payload from messages and context,
 * parse provider events into normalized chunks, and optionally handle buffers
 * that split across reads.
 *
 * `supportedParams` gates which config values reach the payload; `jsonlFormat`
 * selects the JSONL wire format used for batch compilation.
 */
export interface BackendStrategy {
  readonly supportedParams: ReadonlyArray<MappableParamKey>;
  readonly jsonlFormat?: "openai" | "openrouter";

  checkPayloadError?(payload: unknown): void;

  buildPayload(
    messages: Message[],
    context: StrategyContext,
    isStreaming: boolean,
  ):
    | ChatCompletionsPayload
    | ResponsesPayload
    | CompletionsPayload
    | Record<string, unknown>;

  parseChunk(
    chunk: ParsedStreamChunk,
    context: StrategyContext,
  ): Array<StreamChunkItem>;

  getHeaders?(opts?: GetHeadersOpts): Record<string, string>;

  processStreamBuffer?(
    buffer: string,
    context: StrategyContext,
  ): {
    chunks: Array<StreamChunkItem>;
    remainingBuffer: string;
    done?: boolean;
  };

  recoverTrailingBuffer?(
    buffer: string,
    context: StrategyContext,
  ): {
    chunks: Array<StreamChunkItem>;
    done?: boolean;
  } | null;

  createAccumulator?(messages: Message[], context: StrategyContext): unknown;
  accumulateChunk?(
    accumulator: unknown,
    chunk: ParsedStreamChunk,
    context: StrategyContext,
  ): void;
  finalizeAccumulator?(
    accumulator: unknown,
    finalContent: string,
    context: StrategyContext,
  ): Record<string, unknown>;

  updateResponseContent?(
    responseBody: Record<string, unknown>,
    formattedText: string,
  ): Record<string, unknown>;
}

export interface EndpointOptions {
  url?: string;
  strategy?: BackendStrategy;
  payload?: Record<string, unknown>;
  method?: string;
  isStreaming?: boolean;
  onRawResponse?: (data: unknown) => void;
  hardTimeout?: number;
  idleTimeout?: number;
  headers?: Record<string, string>;
}

export interface CompletionOptions {
  verbose?: boolean | ((chunk: string, isReasoning?: boolean) => Promise<void>);
  overrides?: Partial<LLMConfigurableProps>;
  signal?: AbortSignal;
  tracker?: IReasoningTracker;
  endpointOptions?: EndpointOptions;
}

export interface LLMDependencies {
  llmcall?: (
    messages: Message[],
    options?: CompletionOptions,
  ) => Promise<string>;
  strategy?: BackendStrategy;
}

/**
 * Frozen defaults for "no prompt": `[0]` is the system/prepend slot and `[1]`
 * is prefill.
 */
export const EMPTY_FIELD: readonly [PromptParam, PromptParam] = Object.freeze([
  [false, "", ""],
  [false, ""],
]);

/**
 * One decoded line from a batch response: which request it answers, whether it
 * failed, and the extracted content (reasoning included where the format keeps
 * it).
 */
export interface ParsedJsonlLine {
  customId: string;
  isError: boolean;
  text: string;
  reasoningText?: string;
}

/**
 * One line of a compiled batch: the OpenAI batch envelope plus optional
 * `telocity` metadata (model/endpoint/timeouts/formatting flags and version)
 * so a later response can be read with the settings it was compiled under. The
 * preset key is not carried.
 */
export interface JsonlBatchRequest {
  custom_id: string;
  method: string;
  url: string;
  body: Record<string, unknown>;
  telocity?: Partial<LLMConfigurableProps> & {
    version?: number;
  };
}

export interface ResolveJSONLStrategyOpts {
  line?: string;
  parsed?: Record<string, unknown>;
  format?: string;
}

/**
 * Per-format JSONL codec: `buildLine`/`buildResponse` write requests and
 * results, `parseLine`/`parseRequest` read either side back, and `formatName`
 * is the identifier recorded in batch metadata.
 */
export interface JSONLStrategy {
  readonly formatName: string;
  buildLine(
    customId: string,
    payload: Record<string, unknown>,
    requestUrl: string,
    meta?: Partial<LLMConfigurableProps>,
  ): string;
  buildResponse(
    customId: string,
    responseBody: Record<string, unknown> | null,
    errorObj: Record<string, unknown> | null,
  ): string;
  parseLine(line: string | Record<string, unknown>): ParsedJsonlLine;
  parseRequest(
    line: string | Record<string, unknown>,
  ): JsonlBatchRequest | null;
}

export interface BatchProcessOptions {
  verbose?: boolean | ((chunk: string, isReasoning?: boolean) => Promise<void>);
  onRetry?: () => void;
  onProgress?: (completed: number, total: number) => void;
}

export interface GenerateProcessedBatchesOptions {
  verbose?: boolean | ((chunk: string, isReasoning?: boolean) => Promise<void>);
  onRetry?: () => void;
  onProgress?: (completed: number, total: number) => void;
}
