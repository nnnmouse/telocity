/*
 * SPDX-License-Identifier: MIT OR Apache-2.0 OR LicenseRef-MITNC-1.0
 *
 * Upstream portions and designs derived from:
 * - mini-swe-agent (https://github.com/swe-agent/mini-swe-agent) —
 *   Copyright (c) 2025 Kilian A. Lieret and Carlos E. Jimenez.
 *   Licensed under the MIT License (see LICENSE-SWE).
 * - oppi (https://github.com/huggingface/oppi) —
 *   Copyright The Hugging Face Team and individual contributors.
 *   Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0).
 *
 * This derivative library file (including telocity modifications) is
 * triple-licensed under MIT, Apache-2.0, and the repository LICENSE
 * (MIT + NO CLAUDE License / MITNC-1.0). Non-derivative parts of telocity
 * (such as CLI commands and UI) are licensed solely under LICENSE (MITNC-1.0).
 */
import type {
  Message,
  ModelConfig,
  OpenRouterReasoningDetail,
  ReasoningEffortValue,
  SweAgentMode,
  SweContextMode,
  ToolCall,
} from "../types/index.ts";

export type AgentMode = SweAgentMode;

export type ContextMode = SweContextMode;

export type ShellKind = "posix" | "powershell" | "cmd";

export type AgentToolName = "bash" | "read" | "edit" | "write" | "fetch";

/**
 * Launcher description for the resolved shell. Command execution writes the
 * command to a temp script with `scriptExtension` and runs
 * `argsForScriptFile(scriptPath)` instead of passing it as argv: that avoids
 * argv length limits and Windows quote re-escaping, and lets the child's stdin
 * stay closed.
 */
export interface ShellSpec {
  executable: string;
  argsForCommand: (command: string) => string[];
  argsForScriptFile: (scriptPath: string) => string[];
  scriptExtension: ".sh" | ".ps1" | ".cmd";
  kind: ShellKind;
  displayName: string;
}

export interface ShellCommand {
  command: string;
  timeoutSec?: number;
}

export interface BashAgentAction extends ShellCommand {
  toolName: "bash";
  toolCallId: string;
}

export interface ReadAgentAction {
  toolName: "read";
  toolCallId: string;
  path: string;
  offset?: number;
  limit?: number;
  summary: string;
}

export interface FileTextEdit {
  oldText: string;
  newText: string;
}

export interface EditAgentAction {
  toolName: "edit";
  toolCallId: string;
  path: string;
  edits: FileTextEdit[];
  summary: string;
}

export interface WriteAgentAction {
  toolName: "write";
  toolCallId: string;
  path: string;
  content: string;
  summary: string;
}

export interface FetchAgentAction {
  toolName: "fetch";
  toolCallId: string;
  url: string;
  raw?: boolean;
  timeoutSec?: number;
  summary: string;
}

export type FileAgentAction =
  | ReadAgentAction
  | EditAgentAction
  | WriteAgentAction;

/**
 * One tool call emitted by the model, normalized from raw tool arguments
 * before it lands here. `tools.ts` executes it, `policy.ts` gates it and
 * `interactive.ts` previews it; keep those four in sync when a tool changes.
 *
 * Per-tool contracts: `read` uses a 1-based `offset` (clamped to at least 1)
 * and an optional `limit` of lines; `edit` needs every `oldText` to match the
 * pre-edit file exactly once with no overlaps, and applies the matches back to
 * front so earlier offsets stay valid; `bash` runs through a temp script, so
 * command length is not argv-bound; `fetch` turns HTML into text unless `raw`
 * is set.
 */
export type AgentAction =
  | BashAgentAction
  | ReadAgentAction
  | EditAgentAction
  | WriteAgentAction
  | FetchAgentAction;

export type PermissionReason =
  | "yolo_mode"
  | "in_workspace"
  | "fetch_allowed"
  | "outside_workspace"
  | "bash_requires_confirmation"
  | "confirm_mode";

export interface PermissionDecision {
  action: AgentAction;
  requiresConfirmation: boolean;
  reason: PermissionReason;
  resolvedPath?: string;
  inWorkspace?: boolean;
}

export interface ExecutionOutput {
  output: string;
  returncode: number;
  exceptionInfo: string;
  timedOut?: boolean;
  hint?: string;
  extra?: Record<string, unknown>;
  images?: AgentImageAttachment[];
}

export interface AgentImageAttachment {
  mimeType: string;
  dataUrl: string;
  source?: string;
  bytes?: number;
}

export interface AgentUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cost?: number;
}

export interface AgentReasoningInfo {
  unencrypted?: string | null;
  encrypted?: string | null;
  summary?: string | null;
  details?: OpenRouterReasoningDetail[] | null;
}

export interface AgentMessageExtra {
  actions?: AgentAction[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  rawOutput?: string;
  returncode?: number;
  timestamp?: number;
  exceptionInfo?: string;
  exitStatus?: string;
  submission?: string;
  exceptionStr?: string;
  traceback?: string;
  interruptType?: string;
  nActions?: number;
  modelResponse?: string;
  finishReason?: string;
  formatError?: boolean;
  usage?: AgentUsage;
  cost?: number;
  reasoning?: AgentReasoningInfo;
  reasoningPreserved?: boolean;
  response?: unknown;
  streamed?: boolean;
  images?: AgentImageAttachment[];
  /**
   * Set on the summary message a compaction inserted: half-open `[start, end)`
   * indices of the messages it replaced, in the array before the summary was
   * appended.
   */
  compaction?: {
    replacedMessages: [number, number];
    request: AgentMessage;
    response: AgentMessage;
  };
  [key: string]: unknown;
}

/**
 * One entry in the trajectory. Beyond the wire roles, `exit` is a local
 * pseudo-role that never reaches the model (`prepareApiMessages` skips it) and
 * ends the loop once it is the last message; `extra` then carries the outcome
 * (`exitStatus`, `submission`). Tool observations are `user` messages built by
 * `AgentModel.formatObservationMessages`.
 */
export interface AgentMessage {
  role: "system" | "user" | "assistant" | "exit";
  content: string;
  extra?: AgentMessageExtra;
}

export interface AgentExecuteOptions {
  cwd?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
}

export interface AgentEnvironment {
  readonly shellKind?: ShellKind;
  readonly cwd?: string;
  execute(
    action: ShellCommand,
    options?: AgentExecuteOptions,
  ): Promise<ExecutionOutput>;
  getTemplateVars(): Record<string, string>;
  serialize(): Record<string, unknown>;
}

export interface AgentQueryOptions {
  signal?: AbortSignal;
  onChunk?: (chunk: string, isReasoning?: boolean) => Promise<void> | void;
  onStreamStart?: () => void;
  onStreamEnd?: () => Promise<void> | void;
}

export interface AgentModel {
  readonly contextWindow: number | undefined;
  readonly preserveReasoning?: boolean;
  readonly imageSupport?: boolean;
  readonly endpoint?: string;
  query(
    messages: AgentMessage[],
    options?: AgentQueryOptions,
  ): Promise<AgentMessage>;
  queryText(
    messages: AgentMessage[],
    options?: AgentQueryOptions,
  ): Promise<AgentMessage>;
  formatObservationMessages(
    message: AgentMessage,
    outputs: ExecutionOutput[],
  ): AgentMessage[];
  prepareApiMessages?(
    messages: AgentMessage[],
    options?: {
      preserveReasoning?: boolean;
      includeTools?: boolean;
      includeImages?: boolean;
    },
  ): Message[];
  serialize(): Record<string, unknown>;
  cancel?(reason?: string, code?: string): void;
}

export interface AgentContextTarget {
  readonly messages: AgentMessage[];
  readonly model: AgentModel;
  nCalls: number;
  cost: number;
  totalTokens: number;
  addMessages(...messages: AgentMessage[]): AgentMessage[];
}

export interface AgentContextManager {
  selectMessages(
    agent: AgentContextTarget,
    signal?: AbortSignal,
  ): Promise<AgentMessage[]>;
  serialize(): Record<string, unknown>;
}

/**
 * Limits and context policy for a run. The agent constructor resolves a
 * partial into every required field (`buildBaseConfig`): by default a cost cap
 * is set while the step and wall-clock caps are disabled.
 *
 * `stepLimit` counts model calls (a compaction call included) and `costLimit`
 * is USD; 0 disables either, as it does for `wallTimeLimitSeconds` and
 * `maxConsecutiveFormatErrors`. Limits are checked before each model call, so
 * a run can overshoot by one step, and the compaction call made while
 * selecting messages is never checked.
 */
export interface AgentConfig {
  systemTemplate?: string;
  instanceTemplate?: string;
  extraInstructions?: string;
  stepLimit: number;
  costLimit: number;
  wallTimeLimitSeconds: number;
  maxConsecutiveFormatErrors: number;
  outputPath?: string;
  contextMode: ContextMode;
  contextWindow?: number;
  contextThreshold?: number;
  contextKeepRatio?: number;
}

export interface RuntimeStatusInfo {
  paramsKey: string;
  modelName: string;
  reasoningType: ModelConfig["reasoningType"];
  useReasoning: boolean;
  preserveReasoning?: boolean;
  activeVariant: "reasoning" | "instruct" | "default";
  effort: ReasoningEffortValue | null;
  effortPaths: string[];
  contextWindow?: number;
  imageSupport: boolean;
}

export interface ReasoningSwitchResult {
  changed: boolean;
  supported: boolean;
  status: RuntimeStatusInfo;
}

export interface EffortSwitchResult {
  applied: boolean;
  switchedToReasoning: boolean;
  status: RuntimeStatusInfo;
}

export interface AgentRuntimeController {
  getStatus(): RuntimeStatusInfo;
  setReasoning(enabled?: boolean): Promise<ReasoningSwitchResult>;
  setEffort(
    effort: ReasoningEffortValue | "reset",
  ): Promise<EffortSwitchResult>;
  reload(): Promise<RuntimeStatusInfo>;
  shutdown(): Promise<void>;
}

export interface InteractiveAgentConfig extends AgentConfig {
  mode: AgentMode;
  confirmExit: boolean;
}

export interface AgentRunResult {
  exitStatus: string;
  submission: string;
  steps: number;
  cost: number;
  totalTokens: number;
  outputPath?: string;
}

export interface AssistantStreamer {
  process(chunk: string, isReasoning?: boolean): Promise<void>;
  flush(): Promise<void>;
}

export interface AgentUI {
  print(text: string): void;
  writeRaw(text: string): Promise<void>;
  prompt(promptText: string): Promise<string | null>;
  promptMultiline(promptText: string): Promise<string | null>;
  isInteractiveInput(): boolean;
  createAssistantStreamer?(): AssistantStreamer;
}

export interface LocalEnvironmentConfig {
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  shell?: string;
  maxCaptureBytes?: number;
}

export interface TrajectoryData {
  info: {
    model_stats: {
      instance_cost: number;
      api_calls: number;
      total_tokens: number;
    };
    config: {
      agent: Record<string, unknown>;
      agent_type: string;
      model?: Record<string, unknown>;
      environment?: Record<string, unknown>;
    };
    telocity_version: string;
    exit_status: string;
    submission: string;
    context?: Record<string, unknown>;
  };
  messages: AgentMessage[];
  trajectory_format: "mini-swe-agent-1.1";
}
