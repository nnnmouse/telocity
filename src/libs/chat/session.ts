/**
 * Chat log persistence and preset resolution for interactive chat.
 *
 * A chat log is append-only NDJSON: one self-describing record per line, each
 * message carrying the `telocity` snapshot that was active when it was
 * written, with occasional `{"type":"meta"}` records. Loading takes the
 * newest snapshot and recomputes stats from the messages. The preset
 * controller rebuilds the live `LLM` from a preset, falling back to that
 * snapshot when the preset is gone, so old logs stay resumable.
 */
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import type {
  ConfigModelParams,
  Endpoints,
  LLMConfigurableProps,
  ModelConfig,
  ReasoningEffortValue,
} from "../types/index.ts";
import type {
  ChatEffortSwitchResult,
  ChatLogData,
  ChatLogRecord,
  ChatMessage,
  ChatQueryOptions,
  ChatReasoningSwitchResult,
  ChatRuntimeStatus,
  ChatTelocityMeta,
} from "./types.ts";

import {
  extractReasoningDetails,
  extractResponseMeta,
  prepareApiMessages,
} from "../agent/model.ts";
import {
  config as appConfig,
  atomicWriteFile,
  createError,
  isEnoentError,
  isNodeError,
  isObjectNotArray,
  reloadConfig,
  simpleTemplate,
  x,
} from "../core/index.ts";
import {
  buildInteractiveSessionId,
  createEffortParamNotFoundError,
  detectReasoningEffortTargets,
  isValidReasoningEffort,
  LLM,
  llmRuntimeFlags,
  NetworkContext,
  ReasoningTracker,
  resolveApiKey,
  resolveEffortVariantForPreset,
  resolveModelConfig,
  resolveModelParam,
  resolveReasoningEffortState,
} from "../LLM/index.ts";
import { CURRENT_STATE_VERSION, EMPTY_FIELD } from "../types/index.ts";

/**
 * Format tag stamped into saved and appended chat records.
 *
 * The tag and each record's `telocity.version` (`CURRENT_STATE_VERSION`) are
 * descriptive only: `loadChatLog` checks neither and there is no migration
 * step. The literal is typed in `chat/types.ts`, so changing it is a compile
 * error there rather than a silent mismatch.
 */
export const CHAT_LOG_FORMAT = "telocity-chat-jsonl-1.0" as const;

const VALID_ROLES = new Set<string>(["system", "user", "assistant"]);

const SNAPSHOT_MODEL_KEYS = [
  "model",
  "temperature",
  "top_p",
  "top_k",
  "presence_penalty",
  "seed",
  "max_tokens",
  "reasoning_effort",
  "chat_template_kwargs",
  "reasoning",
  "thinking",
  "include",
  "enable_thinking",
  "thinking_budget_tokens",
  "reasoning_control",
  "provider",
  "session_id",
  "extra_body",
] as const;

/**
 * Reads a persisted OpenRouter session id, accepting both the current
 * `[true, id]` tuple and the legacy raw-string form. Disabled, empty, and
 * malformed values yield `undefined`. The controller resolves this once, so
 * rebuilds and preset switches keep the id for the whole chat.
 */
function extractStoredSessionId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (
    Array.isArray(value) &&
    value[0] === true &&
    typeof value[1] === "string" &&
    value[1].length > 0
  ) {
    return value[1];
  }
  return undefined;
}

export function createEmptyChatLog(
  meta?: Partial<ChatTelocityMeta>,
): ChatLogData {
  return {
    chat_format: CHAT_LOG_FORMAT,
    telocity: {
      version: CURRENT_STATE_VERSION,
      useReasoning: false,
      preserveReasoning: false,
      ...meta,
    },
    stats: {
      apiCalls: 0,
      totalTokens: 0,
      cost: 0,
    },
    messages: [],
  };
}

function isChatMetaRecord(value: Record<string, unknown>): boolean {
  return value["type"] === "meta" && isObjectNotArray(value["telocity"]);
}

function isValidChatMessage(value: unknown): value is ChatMessage {
  if (!isObjectNotArray(value)) return false;
  const role = value["role"];
  const content = value["content"];
  if (typeof role !== "string" || !VALID_ROLES.has(role)) return false;
  if (typeof content !== "string") return false;
  if (value["extra"] !== undefined && !isObjectNotArray(value["extra"])) {
    return false;
  }
  if (value["telocity"] !== undefined && !isObjectNotArray(value["telocity"])) {
    return false;
  }
  return true;
}

function normalizeTelocityMeta(
  rawMeta: Record<string, unknown>,
): ChatTelocityMeta {
  return {
    version:
      typeof rawMeta["version"] === "number"
        ? rawMeta["version"]
        : CURRENT_STATE_VERSION,
    ...(rawMeta as Partial<ChatTelocityMeta>),
    useReasoning: Boolean(rawMeta["useReasoning"]),
    preserveReasoning: Boolean(rawMeta["preserveReasoning"]),
  };
}

function applySystemMessage(messages: ChatMessage[], msg: ChatMessage): void {
  if (!msg.content.trim()) {
    if (messages[0]?.role === "system") {
      messages.shift();
    }
    return;
  }
  if (messages[0]?.role === "system") {
    messages[0] = msg;
  } else {
    messages.unshift(msg);
  }
}

export interface LoadChatLogResult {
  data: ChatLogData;
  existed: boolean;
  wasEmpty: boolean;
  needsNewlinePrefix: boolean;
  resolvedPath: string;
}

/**
 * Reads a chat log and reconstructs the in-memory session.
 *
 * Recovery rules: a missing file loads as an empty log (`existed: false`); a
 * blank or meta-only file loads with `wasEmpty: true` (a meta-only file still
 * contributes its snapshot); any malformed line aborts the whole load instead
 * of being skipped, and a directory path is rejected. The newest `telocity`
 * snapshot (meta record or message record) wins, only the final system message
 * survives at index 0, stats are recomputed from assistant messages rather
 * than read from disk, and `needsNewlinePrefix` reports a missing trailing
 * newline so the next append can repair it.
 */
export async function loadChatLog(logPath: string): Promise<LoadChatLogResult> {
  const { a } = x;
  const resolvedPath = path.resolve(logPath);

  let rawText: string;
  try {
    const fileStats = await stat(resolvedPath);
    if (fileStats.isDirectory()) {
      throw createError(
        simpleTemplate(a.s.e.c.chat.invalidLogPath, { Path: logPath }),
        { code: "INVALID_CHAT_LOG_PATH" },
      );
    }
    rawText = await readFile(resolvedPath, "utf-8");
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        data: createEmptyChatLog(),
        existed: false,
        wasEmpty: true,
        needsNewlinePrefix: false,
        resolvedPath,
      };
    }
    throw err;
  }

  if (rawText.trim() === "") {
    return {
      data: createEmptyChatLog(),
      existed: true,
      wasEmpty: true,
      needsNewlinePrefix: rawText.length > 0 && !rawText.endsWith("\n"),
      resolvedPath,
    };
  }

  const messages: ChatMessage[] = [];
  const stats = { apiCalls: 0, totalTokens: 0, cost: 0 };
  let lastTelocity: ChatTelocityMeta | undefined;

  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw createError(
        simpleTemplate(a.s.e.c.chat.invalidLogFile, {
          Path: logPath,
          Error: `line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
        }),
        { code: "INVALID_CHAT_LOG", cause: err },
      );
    }

    if (!isObjectNotArray(parsed)) {
      throw createError(
        simpleTemplate(a.s.e.c.chat.invalidLogFile, {
          Path: logPath,
          Error: `line ${i + 1}: expected JSON object`,
        }),
        { code: "INVALID_CHAT_LOG" },
      );
    }

    if (isChatMetaRecord(parsed)) {
      lastTelocity = normalizeTelocityMeta(
        parsed["telocity"] as Record<string, unknown>,
      );
      continue;
    }

    if (!isValidChatMessage(parsed)) {
      throw createError(
        simpleTemplate(a.s.e.c.chat.invalidLogFile, {
          Path: logPath,
          Error: `line ${i + 1}: invalid chat message record`,
        }),
        { code: "INVALID_CHAT_LOG" },
      );
    }

    const rawTelocity = parsed["telocity"];
    if (isObjectNotArray(rawTelocity)) {
      lastTelocity = normalizeTelocityMeta(rawTelocity);
    }

    const msg: ChatMessage = {
      role: parsed.role,
      content: parsed.content,
      ...(parsed.extra !== undefined
        ? { extra: structuredClone(parsed.extra) }
        : {}),
    };

    if (msg.role === "system") {
      applySystemMessage(messages, msg);
    } else {
      messages.push(msg);
      if (msg.role === "assistant") {
        stats.apiCalls += 1;
        const tokens = msg.extra?.usage?.totalTokens;
        if (
          typeof tokens === "number" &&
          Number.isFinite(tokens) &&
          tokens > 0
        ) {
          stats.totalTokens += tokens;
        }
        const cost = msg.extra?.cost;
        if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
          stats.cost += cost;
        }
      }
    }
  }

  const telocity: ChatTelocityMeta = lastTelocity ?? {
    version: CURRENT_STATE_VERSION,
    useReasoning: false,
    preserveReasoning: false,
  };

  return {
    data: {
      chat_format: CHAT_LOG_FORMAT,
      telocity,
      stats,
      messages,
    },
    existed: true,
    wasEmpty: messages.length === 0,
    needsNewlinePrefix: !rawText.endsWith("\n"),
    resolvedPath,
  };
}

/**
 * Appends records to a chat log as NDJSON, creating parent directories.
 *
 * The caller owns record content, including the `telocity` snapshot; nothing
 * is stamped here. `needsNewlinePrefix` prepends an EOL to repair a log whose
 * last record lacks its trailing newline. Writes are a plain append with no
 * temp-file/rename protection, so an interrupted append can leave a partial
 * line, and the next `loadChatLog` rejects the file.
 */
export async function appendChatLogRecords(
  logPath: string,
  records: readonly ChatLogRecord[],
  options?: { needsNewlinePrefix?: boolean },
): Promise<string> {
  const resolvedPath = path.resolve(logPath);
  if (records.length === 0) {
    return resolvedPath;
  }
  await mkdir(path.dirname(resolvedPath), { recursive: true });
  const prefix = options?.needsNewlinePrefix ? "\n" : "";
  const payload =
    prefix + records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await appendFile(resolvedPath, payload, "utf-8");
  return resolvedPath;
}

/**
 * Rewrites the whole log atomically from `data`, stamping every message with
 * the log-level snapshot and persisting a lone meta record for an empty log.
 * Only tests use this; the interactive session appends instead.
 */
export async function saveChatLog(
  logPath: string,
  data: ChatLogData,
): Promise<string> {
  const resolvedPath = path.resolve(logPath);
  await mkdir(path.dirname(resolvedPath), { recursive: true });
  const lines = data.messages.map((msg) =>
    JSON.stringify({
      ...msg,
      chat_format: CHAT_LOG_FORMAT,
      telocity: data.telocity,
    }),
  );
  if (lines.length === 0) {
    lines.push(
      JSON.stringify({
        type: "meta",
        chat_format: CHAT_LOG_FORMAT,
        telocity: data.telocity,
      }),
    );
  }
  await atomicWriteFile(resolvedPath, lines.join("\n") + "\n");
  return resolvedPath;
}

/**
 * Builds the resume snapshot persisted with a chat record.
 *
 * `apiKey` is deliberately absent. Model parameters are copied through the
 * `SNAPSHOT_MODEL_KEYS` whitelist, which together with the explicit copies must
 * mirror `ChatTelocityMeta`; `extractModelParamsFromSnapshot` reads the same
 * list, so a field missing from both is silently dropped when a chat is
 * resumed.
 */
export function extractTelocityMeta(
  llm: LLMConfigurableProps,
  state: {
    paramsKey?: string;
    useReasoning: boolean;
    effort: ReasoningEffortValue | null;
    preserveReasoning: boolean;
  },
): ChatTelocityMeta {
  const meta: ChatTelocityMeta = {
    version: CURRENT_STATE_VERSION,
    ...(state.paramsKey ? { paramsKey: state.paramsKey } : {}),
    useReasoning: state.useReasoning,
    effort: state.effort,
    preserveReasoning: state.preserveReasoning,
    url: llm.url,
    endpoint: llm.endpoint,
    rpm: llm.rpm,
    retryDelay: llm.retryDelay,
    maxAttempts: llm.maxAttempts,
    maxFail: llm.maxFail,
    tempValues: llm.tempValues,
    hardTimeout: llm.hardTimeout,
    idleTimeout: llm.idleTimeout,
    stripEmpty: llm.stripEmpty,
    markdownBrainRot: llm.markdownBrainRot,
    failureMeansDeath: llm.failureMeansDeath,
    forceStream: llm.forceStream,
    injectORSessionId: llm.injectORSessionId,
    allowH2: llm.allowH2,
  };

  // Never persist apiKey in chat logs.
  for (const key of SNAPSHOT_MODEL_KEYS) {
    const val = llm[key];
    if (val !== undefined) {
      (meta as unknown as Record<string, unknown>)[key] = structuredClone(val);
    }
  }

  return meta;
}

/**
 * Inverse of `extractTelocityMeta` for the fields that can override preset
 * parameters when resuming; unknown snapshot fields are dropped. Values are
 * cloned so the resolved parameter object does not alias the snapshot.
 */
function extractModelParamsFromSnapshot(
  snapshot: ChatTelocityMeta,
): Partial<ConfigModelParams> {
  const out: Record<string, unknown> = {};
  if (snapshot.url !== undefined) out["url"] = snapshot.url;
  if (snapshot.endpoint !== undefined) out["endpoint"] = snapshot.endpoint;
  if (snapshot.rpm !== undefined) out["rpm"] = snapshot.rpm;
  if (snapshot.retryDelay !== undefined)
    out["retryDelay"] = snapshot.retryDelay;
  if (snapshot.maxAttempts !== undefined) {
    out["maxAttempts"] = snapshot.maxAttempts;
  }
  if (snapshot.maxFail !== undefined) out["maxFail"] = snapshot.maxFail;
  if (snapshot.tempValues !== undefined) {
    out["tempValues"] = structuredClone(snapshot.tempValues);
  }
  if (snapshot.hardTimeout !== undefined) {
    out["hardTimeout"] = snapshot.hardTimeout;
  }
  if (snapshot.idleTimeout !== undefined) {
    out["idleTimeout"] = snapshot.idleTimeout;
  }
  if (snapshot.failureMeansDeath !== undefined) {
    out["failureMeansDeath"] = snapshot.failureMeansDeath;
  }
  if (snapshot.allowH2 !== undefined) out["allowH2"] = snapshot.allowH2;

  for (const key of SNAPSHOT_MODEL_KEYS) {
    const val = snapshot[key];
    if (val !== undefined) {
      out[key] = structuredClone(val);
    }
  }

  return out as Partial<ConfigModelParams>;
}

function canResumeFromSnapshot(snapshot?: ChatTelocityMeta): boolean {
  return Boolean(snapshot && snapshot.endpoint && snapshot.url);
}

export interface ChatPresetControllerOptions {
  paramsKey: string;
  explicitParams?: boolean;
  savedMeta?: ChatTelocityMeta;
  initialReasoningToggle?: boolean;
  initialEffort?: ReasoningEffortValue;
  cliModel?: string;
  cliUrl?: string;
  cliApiKey?: string;
  defaultChunkSize?: number;
  reloadFromDisk?: boolean;
}

interface ResolvedChatBuildState {
  llm: LLM;
  llmOptions: LLMConfigurableProps;
  modelName: string;
  endpoint: string;
  streaming: boolean;
  preserveReasoning: boolean;
  status: ChatRuntimeStatus;
  meta: ChatTelocityMeta;
}

/**
 * Owns the live `LLM` for a chat session and the preset/snapshot rules behind
 * `/r`, `/e`, `/reload`, and resume.
 *
 * Resume rules: when the user did not pass an explicit `-p` (`explicitParams`
 * false), the stored snapshot overrides the preset's model parameters and
 * reasoning defaults; preset metadata still wins for feature flags
 * (`forceStream`, `injectORSessionId`, `imageSupport`, and the display
 * strip flags). The snapshot is the only source when the preset no longer
 * exists (`usingSnapshotFallback`). Construction throws `UNDEFINED_PARAM` when
 * neither a preset nor a resumable snapshot (needs `endpoint` and `url`)
 * exists. `-r` toggles reasoning, except on fixed `reasoningType` presets that
 * ignore both the toggle and the saved `useReasoning`. With a live preset,
 * every user setting change clears `activeSnapshot` so stale saved values
 * cannot shadow it. When `reloadFromDisk` is set, config is reloaded before
 * each switch.
 */
export class ChatPresetController {
  private readonly paramsKey: string;
  private readonly cliModel?: string;
  private readonly cliUrl?: string;
  private readonly cliApiKey?: string;
  private readonly defaultChunkSize: number;
  private readonly reloadFromDisk: boolean;
  private readonly networkContext: NetworkContext;

  private activeSnapshot?: ChatTelocityMeta;
  private readonly orSessionId: string;
  private useReasoning: boolean;
  private readonly effortOverrides = new Map<
    "reasoning" | "instruct" | "default" | "snapshot",
    ReasoningEffortValue
  >();

  private llm: LLM;
  private streaming: boolean;
  private _preserveReasoning: boolean;
  private currentStatus: ChatRuntimeStatus;
  private currentMeta: ChatTelocityMeta;

  public constructor(options: ChatPresetControllerOptions) {
    this.paramsKey = options.paramsKey;
    this.cliModel = options.cliModel;
    this.cliUrl = options.cliUrl;
    this.cliApiKey = options.cliApiKey;
    this.defaultChunkSize = options.defaultChunkSize ?? 200000;
    this.reloadFromDisk = options.reloadFromDisk ?? true;
    this.networkContext = new NetworkContext();

    // Only apply stored snapshot overrides when resuming without an explicit -p switch.
    this.activeSnapshot =
      !options.explicitParams && options.savedMeta
        ? structuredClone(options.savedMeta)
        : undefined;
    this.orSessionId =
      extractStoredSessionId(options.savedMeta?.session_id) ??
      buildInteractiveSessionId("chat");

    const modelConfig = this.tryGetModelConfig();
    if (!modelConfig && !canResumeFromSnapshot(this.activeSnapshot)) {
      throw createError(
        simpleTemplate(x.a.s.e.lllm.undefinedParam, {
          ParamKey: this.paramsKey,
        }),
        { code: "UNDEFINED_PARAM" },
      );
    }

    this.useReasoning = this.resolveInitialReasoning(
      modelConfig,
      this.activeSnapshot,
      Boolean(options.initialReasoningToggle),
    );

    const startupEffort =
      options.initialEffort ??
      (this.activeSnapshot?.effort &&
      isValidReasoningEffort(this.activeSnapshot.effort)
        ? this.activeSnapshot.effort
        : undefined);

    if (startupEffort !== undefined) {
      if (modelConfig) {
        const active = resolveModelConfig(this.paramsKey, this.useReasoning);
        const activeParams = this.activeSnapshot
          ? {
              ...structuredClone(active.model),
              ...extractModelParamsFromSnapshot(this.activeSnapshot),
            }
          : active.model;
        const check = resolveEffortVariantForPreset(
          this.paramsKey,
          modelConfig,
          this.useReasoning,
          activeParams,
        );
        if (!check.found) {
          if (options.initialEffort !== undefined) {
            throw createEffortParamNotFoundError(this.paramsKey);
          }
        } else {
          this.useReasoning = check.useReasoning;
          const targetVariant = this.resolveVariantKey(
            modelConfig,
            this.useReasoning,
          );
          this.effortOverrides.set(targetVariant, startupEffort);
        }
      } else if (this.activeSnapshot) {
        const snapParams = extractModelParamsFromSnapshot(this.activeSnapshot);
        const targets = detectReasoningEffortTargets(snapParams);
        if (targets.length > 0) {
          this.effortOverrides.set("snapshot", startupEffort);
        } else if (options.initialEffort !== undefined) {
          throw createEffortParamNotFoundError(this.paramsKey);
        }
      }
    }

    const built = this.buildRuntimeState(modelConfig);
    this.llm = built.llm;
    this.streaming = built.streaming;
    this._preserveReasoning = built.preserveReasoning;
    this.currentStatus = built.status;
    this.currentMeta = built.meta;
  }

  public get preserveReasoning(): boolean {
    return this._preserveReasoning;
  }

  private tryGetModelConfig(): ModelConfig | undefined {
    return appConfig.PARAM_CONFIGS[this.paramsKey];
  }

  private resolveInitialReasoning(
    modelConfig: ModelConfig | undefined,
    snapshot: ChatTelocityMeta | undefined,
    toggleFlag: boolean,
  ): boolean {
    if (!modelConfig) {
      const base = Boolean(snapshot?.useReasoning);
      return base ? !toggleFlag : toggleFlag;
    }
    if (modelConfig.reasoningType === "reason_only") {
      return true;
    }
    if (modelConfig.reasoningType === "instruct_only") {
      return false;
    }
    const base =
      snapshot !== undefined
        ? Boolean(snapshot.useReasoning)
        : (modelConfig.metadata?.defaultReasoning ??
          appConfig.DEFAULT_REASONING);
    return base ? !toggleFlag : toggleFlag;
  }

  private resolveVariantKey(
    modelConfig: ModelConfig | undefined,
    useReasoning: boolean,
  ): "reasoning" | "instruct" | "default" | "snapshot" {
    if (!modelConfig) {
      return "snapshot";
    }
    if (modelConfig.reasoningType === "reason_and_instruct") {
      return useReasoning ? "reasoning" : "instruct";
    }
    return "default";
  }

  /**
   * Assembles a fresh `LLM` and runtime status from the preset, snapshot, and
   * effort override.
   *
   * Layer order: preset model params -> snapshot overrides (when resuming) ->
   * per-variant effort override. Chat owns presentation, so the LLM always
   * gets `stripEmpty`/`markdownBrainRot` forced off while the configured
   * values are exposed through `ChatRuntimeStatus` and saved in the snapshot.
   * Reasoning preservation follows live preset metadata strictly; the saved
   * flag applies only in snapshot fallback. Chat-only options
   * (`batchSize`/`parallel` 1, empty prompt fields) and CLI model/url/API-key
   * precedence are pinned here.
   */
  private buildRuntimeState(
    modelConfig: ModelConfig | undefined,
  ): ResolvedChatBuildState {
    const usingSnapshotFallback = !modelConfig;

    let effectiveReasoning = this.useReasoning;
    let activeVariant: "reasoning" | "instruct" | "default" | "snapshot" =
      "default";
    let llmModelParams: Partial<ConfigModelParams>;

    if (modelConfig) {
      if (modelConfig.reasoningType === "reason_and_instruct") {
        activeVariant = effectiveReasoning ? "reasoning" : "instruct";
      } else if (modelConfig.reasoningType === "reason_only") {
        effectiveReasoning = true;
        activeVariant = "default";
      } else {
        effectiveReasoning = false;
        activeVariant = "default";
      }

      const activeConfig = resolveModelConfig(
        this.paramsKey,
        effectiveReasoning,
      );
      llmModelParams = structuredClone(activeConfig.model);

      // Layer stored snapshot params from the chat log when resuming without -p / /reload.
      if (this.activeSnapshot) {
        const snapOverrides = extractModelParamsFromSnapshot(
          this.activeSnapshot,
        );
        llmModelParams = { ...llmModelParams, ...snapOverrides };
      }
    } else {
      activeVariant = "snapshot";
      llmModelParams = this.activeSnapshot
        ? extractModelParamsFromSnapshot(this.activeSnapshot)
        : {};
    }

    const activeEffortOverride = this.effortOverrides.get(activeVariant);
    const effortState = resolveReasoningEffortState(
      llmModelParams,
      activeEffortOverride,
    );
    llmModelParams = effortState.modelParams;
    const { effort, effortPaths } = effortState;

    const injectORSessionId =
      modelConfig?.metadata?.injectORSessionId ??
      this.activeSnapshot?.injectORSessionId;

    const explicitEndpoint: Endpoints | undefined =
      llmModelParams.endpoint ||
      this.activeSnapshot?.endpoint ||
      appConfig.ENDPOINT;

    const forceStream =
      modelConfig?.metadata?.forceStream ?? this.activeSnapshot?.forceStream;
    const allowH2 =
      modelConfig?.metadata?.allowH2 ??
      this.activeSnapshot?.allowH2 ??
      llmModelParams.allowH2;
    const displayStripEmpty =
      modelConfig?.metadata?.stripEmpty ?? this.activeSnapshot?.stripEmpty;
    const displayMarkdownBrainRot =
      modelConfig?.metadata?.markdownBrainRot ??
      this.activeSnapshot?.markdownBrainRot;

    const llmOptions: LLMConfigurableProps = {
      ...llmModelParams,
      networkContext: this.networkContext,
      stripEmpty: false,
      markdownBrainRot: false,
      forceStream,
      injectORSessionId,
      chunkSize: this.defaultChunkSize,
      batchSize: 1,
      parallel: 1,
      rpm: resolveModelParam(undefined, llmModelParams.rpm, appConfig.RPM),
      retryDelay: resolveModelParam(
        undefined,
        llmModelParams.retryDelay,
        appConfig.RETRY_DELAY,
      ),
      apiKey: resolveApiKey(this.cliApiKey, llmModelParams.apiKey),
      systemPrompt: EMPTY_FIELD[0],
      prependPrompt: EMPTY_FIELD[0],
      prefill: EMPTY_FIELD[1],
      grammar: [false, ""],
      response_format: [false, { type: "text" }],
      url: this.cliUrl || llmModelParams.url || appConfig.URL,
      allowH2,
      model: this.cliModel
        ? [true, this.cliModel]
        : llmModelParams.model || [false, ""],
      ...(injectORSessionId ? { session_id: [true, this.orSessionId] } : {}),
    };

    if (explicitEndpoint) {
      llmOptions.endpoint = explicitEndpoint;
    }

    const llm = new LLM(llmOptions);
    const modelName =
      this.cliModel ||
      (llmModelParams.model?.[0] ? llmModelParams.model[1] : this.paramsKey);
    const streaming = !llmRuntimeFlags.NO_STREAM || Boolean(forceStream);

    // Follow preset metadata.preserveReasoning strictly when a live preset is active;
    // fall back to stored snapshot metadata only when the preset no longer exists.
    const preserveReasoning = modelConfig
      ? effectiveReasoning && Boolean(modelConfig.metadata?.preserveReasoning)
      : effectiveReasoning && Boolean(this.activeSnapshot?.preserveReasoning);
    const imageSupport = modelConfig
      ? Boolean(modelConfig.metadata?.imageSupport)
      : Boolean(this.activeSnapshot?.imageSupport);

    const status: ChatRuntimeStatus = {
      paramsKey: this.paramsKey,
      modelName,
      endpoint: explicitEndpoint ?? "",
      reasoningType: modelConfig ? modelConfig.reasoningType : "snapshot",
      useReasoning: effectiveReasoning,
      preserveReasoning,
      imageSupport,
      activeVariant,
      effort,
      effortPaths,
      usingSnapshotFallback,
      ...(displayStripEmpty !== undefined
        ? { stripEmpty: displayStripEmpty }
        : {}),
      ...(displayMarkdownBrainRot !== undefined
        ? { markdownBrainRot: displayMarkdownBrainRot }
        : {}),
    };

    const meta = extractTelocityMeta(llmOptions, {
      paramsKey: this.paramsKey,
      useReasoning: effectiveReasoning,
      effort,
      preserveReasoning,
    });
    if (displayStripEmpty !== undefined) {
      meta.stripEmpty = displayStripEmpty;
    }
    if (displayMarkdownBrainRot !== undefined) {
      meta.markdownBrainRot = displayMarkdownBrainRot;
    }
    if (imageSupport) {
      meta.imageSupport = true;
    }

    return {
      llm,
      llmOptions,
      modelName,
      endpoint: explicitEndpoint ?? "",
      streaming,
      preserveReasoning,
      status,
      meta,
    };
  }

  private commitState(built: ResolvedChatBuildState): ChatRuntimeStatus {
    this.llm = built.llm;
    this.streaming = built.streaming;
    this._preserveReasoning = built.preserveReasoning;
    this.currentStatus = built.status;
    this.currentMeta = built.meta;
    return this.getStatus();
  }

  private async maybeReloadFromDisk(): Promise<void> {
    if (this.reloadFromDisk) {
      await reloadConfig();
    }
  }

  public getStatus(): ChatRuntimeStatus {
    return {
      ...this.currentStatus,
      effortPaths: [...this.currentStatus.effortPaths],
    };
  }

  /**
   * Returns a detached copy used to stamp appended records, so later rebuilds
   * cannot mutate snapshots already written.
   */
  public getTelocityMeta(): ChatTelocityMeta {
    return structuredClone(this.currentMeta);
  }

  /**
   * Toggles or sets reasoning for the active preset.
   *
   * Presets with a fixed `reasoningType` report `supported: false` (after
   * re-committing runtime state) instead of throwing; a missing preset with a
   * usable snapshot reports the same. With a live preset the saved snapshot is
   * dropped so the preset's own settings apply.
   */
  public async setReasoning(
    enabled?: boolean,
  ): Promise<ChatReasoningSwitchResult> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.tryGetModelConfig();
    if (!modelConfig) {
      if (!canResumeFromSnapshot(this.activeSnapshot)) {
        throw createError(
          simpleTemplate(x.a.s.e.lllm.undefinedParam, {
            ParamKey: this.paramsKey,
          }),
          { code: "UNDEFINED_PARAM" },
        );
      }
      const status = this.commitState(this.buildRuntimeState(undefined));
      return { changed: false, supported: false, status };
    }

    if (modelConfig.reasoningType !== "reason_and_instruct") {
      // Clear stale snapshot overrides on variant/config refresh.
      this.activeSnapshot = undefined;
      const status = this.commitState(this.buildRuntimeState(modelConfig));
      return { changed: false, supported: false, status };
    }

    const previous = this.useReasoning;
    const target = enabled === undefined ? !previous : enabled;
    this.useReasoning = target;
    this.activeSnapshot = undefined;

    const status = this.commitState(this.buildRuntimeState(modelConfig));
    return {
      changed: target !== previous,
      supported: true,
      status,
    };
  }

  /**
   * Applies, changes, or resets the reasoning-effort override.
   *
   * A preset with no effort knob reports `applied: false` instead of
   * throwing. Overrides are keyed by variant (`reasoning`, `instruct`,
   * `default`, or `snapshot`), so a later `/r` variant switch starts from the
   * preset default again, and `"reset"` clears only the current variant. When
   * the preset has to switch variant to honor the effort,
   * `switchedToReasoning` reports it.
   */
  public async setEffort(
    effort: ReasoningEffortValue | "reset",
  ): Promise<ChatEffortSwitchResult> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.tryGetModelConfig();

    if (!modelConfig && !canResumeFromSnapshot(this.activeSnapshot)) {
      throw createError(
        simpleTemplate(x.a.s.e.lllm.undefinedParam, {
          ParamKey: this.paramsKey,
        }),
        { code: "UNDEFINED_PARAM" },
      );
    }

    if (effort === "reset") {
      const variantKey = this.resolveVariantKey(modelConfig, this.useReasoning);
      this.effortOverrides.delete(variantKey);
      if (modelConfig) {
        this.activeSnapshot = undefined;
      }
      const status = this.commitState(this.buildRuntimeState(modelConfig));
      return {
        applied: true,
        switchedToReasoning: false,
        status,
      };
    }

    let switchedToReasoning = false;
    if (modelConfig) {
      const resolution = resolveEffortVariantForPreset(
        this.paramsKey,
        modelConfig,
        this.useReasoning,
      );
      if (!resolution.found) {
        this.activeSnapshot = undefined;
        const status = this.commitState(this.buildRuntimeState(modelConfig));
        return {
          applied: false,
          switchedToReasoning: false,
          status,
        };
      }
      this.useReasoning = resolution.useReasoning;
      switchedToReasoning = resolution.switchedToReasoning;
      this.activeSnapshot = undefined;
    } else if (this.activeSnapshot) {
      const snapParams = extractModelParamsFromSnapshot(this.activeSnapshot);
      if (detectReasoningEffortTargets(snapParams).length === 0) {
        const status = this.commitState(this.buildRuntimeState(undefined));
        return {
          applied: false,
          switchedToReasoning: false,
          status,
        };
      }
    }

    const variantKey = this.resolveVariantKey(modelConfig, this.useReasoning);
    this.effortOverrides.set(variantKey, effort);
    const status = this.commitState(this.buildRuntimeState(modelConfig));
    return {
      applied: true,
      switchedToReasoning,
      status,
    };
  }

  /**
   * Reloads config from disk (`reloadFromDisk`), drops the saved snapshot when
   * a live preset exists, and re-commits runtime state.
   */
  public async reload(): Promise<ChatRuntimeStatus> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.tryGetModelConfig();
    if (!modelConfig && !canResumeFromSnapshot(this.activeSnapshot)) {
      throw createError(
        simpleTemplate(x.a.s.e.lllm.undefinedParam, {
          ParamKey: this.paramsKey,
        }),
        { code: "UNDEFINED_PARAM" },
      );
    }
    if (modelConfig) {
      this.activeSnapshot = undefined;
    }
    return this.commitState(this.buildRuntimeState(modelConfig));
  }

  /**
   * Runs one completion and returns the assistant message to persist.
   *
   * `MAX_TOKENS_REACHED` is not propagated: the partial text, reasoning
   * channels, usage, and cost already collected are saved with a
   * `finishReason` of `length`, so a truncated turn stays in the log.
   * Timestamps are epoch seconds. `onStreamEnd` runs from `finally`, including
   * on abort.
   */
  public async complete(
    messages: ChatMessage[],
    options: ChatQueryOptions = {},
  ): Promise<ChatMessage> {
    const preserveReasoning = this._preserveReasoning;
    const apiMessages = prepareApiMessages(
      messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.extra ? { extra: { ...m.extra } } : {}),
      })),
      {
        preserveReasoning,
        includeTools: false,
        includeImages: this.currentStatus.endpoint !== "completions",
      },
    );
    const tracker = new ReasoningTracker();
    let rawResponse: unknown;
    let partialContent = "";

    try {
      const content = await this.llm.completion(apiMessages, {
        signal: options.signal,
        tracker,
        verbose: options.onChunk
          ? async (chunk: string, isReasoning?: boolean) => {
              if (!isReasoning) {
                partialContent += chunk;
              }
              await options.onChunk!(chunk, isReasoning);
            }
          : false,
        endpointOptions: {
          isStreaming: this.streaming,
          onRawResponse: (raw: unknown) => {
            rawResponse = raw;
          },
        },
      });

      const meta = extractResponseMeta(rawResponse);
      const details = extractReasoningDetails(rawResponse);
      const reasoning =
        tracker.unencrypted || tracker.encrypted || tracker.summary || details
          ? {
              unencrypted: tracker.unencrypted,
              encrypted: tracker.encrypted,
              summary: tracker.summary,
              ...(details ? { details } : {}),
            }
          : undefined;

      return {
        role: "assistant",
        content,
        extra: {
          ...(reasoning ? { reasoning } : {}),
          reasoningPreserved: preserveReasoning,
          ...(meta.usage ? { usage: meta.usage } : {}),
          ...(meta.cost > 0 ? { cost: meta.cost } : {}),
          ...(meta.finishReason ? { finishReason: meta.finishReason } : {}),
          timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        },
      };
    } catch (err) {
      if (isNodeError(err) && err.code === "MAX_TOKENS_REACHED") {
        const meta = extractResponseMeta(rawResponse);
        const details = extractReasoningDetails(rawResponse);
        const reasoning =
          tracker.unencrypted || tracker.encrypted || tracker.summary || details
            ? {
                unencrypted: tracker.unencrypted,
                encrypted: tracker.encrypted,
                summary: tracker.summary,
                ...(details ? { details } : {}),
              }
            : undefined;
        return {
          role: "assistant",
          content: partialContent,
          extra: {
            ...(reasoning ? { reasoning } : {}),
            reasoningPreserved: preserveReasoning,
            ...(meta.usage ? { usage: meta.usage } : {}),
            ...(meta.cost > 0 ? { cost: meta.cost } : {}),
            finishReason: meta.finishReason ?? "length",
            timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
          },
        };
      }
      throw err;
    } finally {
      if (options.onStreamEnd) {
        await options.onStreamEnd();
      }
    }
  }

  public cancel(reason?: string, code?: string): void {
    this.llm.cancel(reason, code);
  }

  public async shutdown(): Promise<void> {
    await this.networkContext.shutdown();
  }
}

export interface FormatChatMarkdownOptions {
  includeReasoning?: boolean;
}

function extractReadableReasoning(
  reasoning: ChatMessage["extra"] extends infer E
    ? E extends { reasoning?: infer R }
      ? R
      : never
    : never,
): string {
  if (!reasoning) return "";
  if (reasoning.unencrypted && reasoning.unencrypted.trim()) {
    return reasoning.unencrypted.trim();
  }
  if (reasoning.summary && reasoning.summary.trim()) {
    return reasoning.summary.trim();
  }
  if (Array.isArray(reasoning.details)) {
    const parts: string[] = [];
    for (const d of reasoning.details) {
      if (d && typeof d === "object") {
        const rec = d as unknown as Record<string, unknown>;
        if (typeof rec["text"] === "string" && rec["text"].trim()) {
          parts.push(rec["text"].trim());
        } else if (
          typeof rec["summary"] === "string" &&
          rec["summary"].trim()
        ) {
          parts.push(rec["summary"].trim());
        }
      }
    }
    return parts.join("\n\n");
  }
  return "";
}

/**
 * Renders a log as Markdown for `chat -e`.
 *
 * Output is a plain document: message bodies are emitted verbatim without
 * escaping, images become labels, and reasoning is included only when
 * requested, collapsed inside `<details>`. The header summarizes preset,
 * model, tokens, and cost when present.
 */
export function formatChatLogAsMarkdown(
  data: ChatLogData,
  options: FormatChatMarkdownOptions = {},
): string {
  const includeReasoning = options.includeReasoning ?? false;
  const sections: string[] = [];

  const metaParts: string[] = [];
  if (data.telocity.paramsKey) {
    metaParts.push(`Preset: \`${data.telocity.paramsKey}\``);
  }
  if (data.telocity.model?.[0] && data.telocity.model[1]) {
    metaParts.push(`Model: \`${data.telocity.model[1]}\``);
  }
  if (data.stats.totalTokens > 0) {
    metaParts.push(`Tokens: ${data.stats.totalTokens}`);
  }
  if (data.stats.cost > 0) {
    metaParts.push(`Cost: $${data.stats.cost.toFixed(4)}`);
  }

  if (metaParts.length > 0) {
    sections.push(`# Chat Log\n\n_${metaParts.join(" · ")}_`);
  } else {
    sections.push("# Chat Log");
  }

  const roleHeaders: Record<ChatMessage["role"], string> = {
    system: "## System",
    user: "## User",
    assistant: "## Assistant",
  };

  for (const msg of data.messages) {
    const bodyParts: string[] = [];

    if (msg.extra?.images && msg.extra.images.length > 0) {
      const labels = msg.extra.images.map(
        (img, idx) => img.source || `image-${idx + 1} (${img.mimeType})`,
      );
      bodyParts.push(`_[Attached image(s): ${labels.join(", ")}]_`);
    }

    if (includeReasoning && msg.role === "assistant" && msg.extra?.reasoning) {
      const reasoningText = extractReadableReasoning(msg.extra.reasoning);
      if (reasoningText) {
        bodyParts.push(
          `<details>\n<summary>Reasoning</summary>\n\n${reasoningText}\n\n</details>`,
        );
      }
    }

    if (msg.content) {
      bodyParts.push(msg.content);
    }

    sections.push(
      bodyParts.length > 0
        ? `${roleHeaders[msg.role]}\n\n${bodyParts.join("\n\n")}`
        : roleHeaders[msg.role],
    );
  }

  return sections.join("\n\n");
}
