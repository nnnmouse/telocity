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
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { CancellableJob } from "../types/index.ts";
import type {
  AgentAction,
  AgentConfig,
  AgentContextManager,
  AgentContextTarget,
  AgentEnvironment,
  AgentMessage,
  AgentModel,
  AgentRunResult,
  ExecutionOutput,
  TrajectoryData,
} from "./types.ts";

import { atomicWriteFile, x } from "../core/index.ts";
import { createContextManager } from "./context.ts";
import {
  FormatError,
  InterruptAgentFlow,
  LimitsExceeded,
  Submitted,
  TimeExceeded,
} from "./exceptions.ts";
import {
  buildDefaultInstanceTemplate,
  buildDefaultSystemTemplate,
  renderAgentTemplate,
} from "./templates.ts";
import { executeTool } from "./tools.ts";

export interface SweAgentOptions extends Partial<AgentConfig> {
  fetchImpl?: typeof fetch;
}

/**
 * The execution loop: one step is one model call, which yields either tool
 * actions (run, observed, fed back) or a final answer that ends the loop
 * through an `exit`-role message. The message list is the trajectory and is
 * persisted after every step. Limits are checked before model calls; subclasses
 * gate actions (interactive confirmation) and replace the UI.
 */
export class SweAgent implements AgentContextTarget, CancellableJob {
  public readonly config: AgentConfig;
  public readonly model: AgentModel;
  public readonly env: AgentEnvironment;
  public readonly contextManager: AgentContextManager;
  public messages: AgentMessage[] = [];
  public nCalls: number = 0;
  public cost: number = 0;
  public totalTokens: number = 0;
  public nConsecutiveFormatErrors: number = 0;

  protected readonly fetchImpl?: typeof fetch;
  protected startTimeMs: number = Date.now();
  protected extraTemplateVars: Record<string, string | number | boolean> = {};

  public constructor(
    model: AgentModel,
    env: AgentEnvironment,
    options: SweAgentOptions = {},
  ) {
    this.model = model;
    this.env = env;
    this.fetchImpl = options.fetchImpl;
    this.config = this.buildBaseConfig(options);
    // Capture the window now: selection only falls back to
    // `model.contextWindow` when this value is undefined, so a later runtime
    // update is not observed when a window was resolved here.
    this.contextManager = createContextManager({
      mode: this.config.contextMode,
      contextWindow: this.config.contextWindow,
      threshold: this.config.contextThreshold,
      keepRatio: this.config.contextKeepRatio,
    });
  }

  public get workspaceRoot(): string {
    return this.env.cwd ?? this.env.getTemplateVars()["Cwd"] ?? process.cwd();
  }

  public get imageSupport(): boolean {
    return Boolean(this.model.imageSupport);
  }

  protected buildBaseConfig(config: Partial<AgentConfig>): AgentConfig {
    return {
      systemTemplate: config.systemTemplate,
      instanceTemplate: config.instanceTemplate,
      extraInstructions: config.extraInstructions,
      stepLimit: config.stepLimit ?? 0,
      costLimit: config.costLimit ?? 3,
      wallTimeLimitSeconds: config.wallTimeLimitSeconds ?? 0,
      maxConsecutiveFormatErrors: config.maxConsecutiveFormatErrors ?? 3,
      outputPath: config.outputPath,
      contextMode: config.contextMode ?? "full",
      contextWindow: config.contextWindow ?? this.model.contextWindow,
      contextThreshold: config.contextThreshold,
      contextKeepRatio: config.contextKeepRatio,
    };
  }

  public cancel(reason?: string, code?: string): void {
    this.model.cancel?.(reason, code);
  }

  public getElapsedSeconds(): number {
    return Math.floor((Date.now() - this.startTimeMs) / 1000);
  }

  /**
   * Template variables for prompt rendering. Precedence is later-wins: display
   * values from the environment, then run counters, then persistent
   * `extraTemplateVars` (which includes `Task`), then the per-call `extra` map.
   */
  public getTemplateVars(
    extra: Record<string, string | number | boolean> = {},
  ): Record<string, string | number | boolean> {
    const imageSupportLabel = this.imageSupport ? "enabled" : "disabled";
    return {
      ...this.env.getTemplateVars(),
      ImageSupport: imageSupportLabel,
      image_support: imageSupportLabel,
      n_model_calls: this.nCalls,
      model_cost: this.cost,
      elapsed_seconds: this.getElapsedSeconds(),
      ...this.extraTemplateVars,
      ...extra,
    };
  }

  protected renderTemplate(
    template: string,
    extra: Record<string, string | number | boolean> = {},
  ): string {
    return renderAgentTemplate(template, this.getTemplateVars(extra));
  }

  public addMessages(...messages: AgentMessage[]): AgentMessage[] {
    this.messages.push(...messages);
    return messages;
  }

  protected handleUncaughtException(err: unknown): AgentMessage[] {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    return this.addMessages({
      role: "exit",
      content: errorObj.message,
      extra: {
        exitStatus: errorObj.name || "Error",
        submission: "",
        exceptionStr: errorObj.message,
        traceback: errorObj.stack ?? "",
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      },
    });
  }

  /**
   * Runs a task from scratch: resets the conversation and counters, renders the
   * system and task prompts (appending extra instructions when configured),
   * then steps until an `exit`-role message appears.
   *
   * Failure handling: a `FormatError` adds the billed turn and consumes the
   * consecutive-format-error budget (a clean step resets it; `0` disables the
   * cap), an `InterruptAgentFlow` adds its messages and continues unless they
   * end in `exit`, and anything else is recorded as an `exit` message and
   * rethrown. The trajectory is saved in `finally` after every iteration, so
   * even a failed run leaves the last completed step on disk.
   */
  public async run(
    task: string,
    extraVars: Record<string, string | number | boolean> = {},
  ): Promise<AgentRunResult> {
    this.startTimeMs = Date.now();
    this.messages = [];
    this.nCalls = 0;
    this.cost = 0;
    this.totalTokens = 0;
    this.nConsecutiveFormatErrors = 0;
    this.extraTemplateVars = {
      ...this.extraTemplateVars,
      Task: task,
      task,
      ...extraVars,
    };

    const systemTemplate =
      this.config.systemTemplate ??
      buildDefaultSystemTemplate(this.imageSupport);
    const instanceTemplate =
      this.config.instanceTemplate ??
      buildDefaultInstanceTemplate(
        this.env.shellKind ?? "posix",
        process.platform,
        this.imageSupport,
      );
    let renderedInstance = this.renderTemplate(instanceTemplate);
    if (this.config.extraInstructions?.trim()) {
      const renderedExtra = this.renderTemplate(
        this.config.extraInstructions.trim(),
      );
      if (renderedExtra.trim()) {
        renderedInstance = `${renderedInstance}\n\n## Additional Instructions\n\n${renderedExtra}`;
      }
    }

    const now = Temporal.Now.instant().epochMilliseconds / 1000;
    this.addMessages(
      {
        role: "system",
        content: this.renderTemplate(systemTemplate),
        extra: { timestamp: now },
      },
      {
        role: "user",
        content: renderedInstance,
        extra: { timestamp: now },
      },
    );

    while (true) {
      try {
        await this.step();
        this.nConsecutiveFormatErrors = 0;
      } catch (err) {
        if (err instanceof FormatError) {
          this.cost += err.cost;
          this.totalTokens += err.totalTokens;
          this.nConsecutiveFormatErrors += 1;
          if (
            this.config.maxConsecutiveFormatErrors > 0 &&
            this.nConsecutiveFormatErrors >=
              this.config.maxConsecutiveFormatErrors
          ) {
            this.addMessages(...err.messages, {
              role: "exit",
              content: "RepeatedFormatError",
              extra: {
                exitStatus: "RepeatedFormatError",
                submission: "",
                timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
              },
            });
          } else {
            this.addMessages(...err.messages);
          }
        } else if (err instanceof InterruptAgentFlow) {
          this.addMessages(...err.messages);
        } else {
          this.handleUncaughtException(err);
          throw err;
        }
      } finally {
        await this.save(this.config.outputPath);
      }

      if (this.messages[this.messages.length - 1]?.role === "exit") {
        break;
      }
    }

    const lastExtra = this.messages[this.messages.length - 1]?.extra ?? {};
    return {
      exitStatus: lastExtra.exitStatus ?? "",
      submission: lastExtra.submission ?? "",
      steps: this.nCalls,
      cost: this.cost,
      totalTokens: this.totalTokens,
      outputPath: this.config.outputPath,
    };
  }

  public async step(signal?: AbortSignal): Promise<AgentMessage[]> {
    const message = await this.query(signal);
    return this.executeActions(message, signal);
  }

  /**
   * Enforces the step, cost, and wall-time caps before a model call; `0`
   * disables a cap. Cost and wall time accrue during a call, so a step can
   * overshoot its cap by one model call, plus any compaction call it triggers
   * while selecting messages (those are not checked here at all).
   */
  protected checkLimits(): void {
    if (
      (this.config.stepLimit > 0 && this.nCalls >= this.config.stepLimit) ||
      (this.config.costLimit > 0 && this.cost >= this.config.costLimit)
    ) {
      throw new LimitsExceeded([
        {
          role: "exit",
          content: "LimitsExceeded",
          extra: {
            exitStatus: "LimitsExceeded",
            submission: "",
            timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
          },
        },
      ]);
    }

    if (
      this.config.wallTimeLimitSeconds > 0 &&
      this.getElapsedSeconds() >= this.config.wallTimeLimitSeconds
    ) {
      throw new TimeExceeded([
        {
          role: "exit",
          content: "TimeExceeded",
          extra: {
            exitStatus: "TimeExceeded",
            submission: "",
            timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
          },
        },
      ]);
    }
  }

  /**
   * One billed model call: selects the context, counts the step, records cost
   * and usage, and appends the assistant message. `nCalls` increments before
   * the request, so a call that fails with `FormatError` still counts as a
   * step.
   */
  public async query(signal?: AbortSignal): Promise<AgentMessage> {
    this.checkLimits();
    const selectedMessages = await this.contextManager.selectMessages(
      this,
      signal,
    );
    this.nCalls += 1;
    const message = await this.model.query(selectedMessages, { signal });
    this.cost += message.extra?.cost ?? 0;
    this.totalTokens += message.extra?.usage?.totalTokens ?? 0;
    this.addMessages(message);
    return message;
  }

  /**
   * Permission hook called once per batch before anything executes. Subclasses
   * override it to prompt the user and may throw an `InterruptAgentFlow`
   * (rejection, interruption) to stop the batch; the base agent allows
   * everything.
   */
  // oxlint-disable-next-line require-await
  protected async authorizeActions(_actions: AgentAction[]): Promise<void> {
    // Subclasses override this hook to enforce interactive permission gating.
  }

  protected async executeSingleAction(
    action: AgentAction,
    signal?: AbortSignal,
  ): Promise<ExecutionOutput> {
    return await executeTool(action, {
      cwd: this.workspaceRoot,
      env: this.env,
      signal,
      fetchImpl: this.fetchImpl,
      imageSupport: this.imageSupport,
    });
  }

  /**
   * Runs the batch from one assistant turn. Authorization happens once for the
   * whole batch, then actions run sequentially in model order. Observations for
   * the actions that actually ran are appended in `finally`, so a throw after
   * some actions ran (for example an abort mid-batch) still feeds those results
   * back. Zero actions means the model submitted a final answer and raises
   * `Submitted`.
   */
  public async executeActions(
    message: AgentMessage,
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    const actions = message.extra?.actions ?? [];
    if (actions.length === 0) {
      throw new Submitted([
        {
          role: "exit",
          content: message.content,
          extra: {
            exitStatus: "Submitted",
            submission: message.content,
            timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
          },
        },
      ]);
    }

    const outputs: ExecutionOutput[] = [];
    let result: AgentMessage[] = [];
    try {
      await this.authorizeActions(actions);
      for (const action of actions) {
        outputs.push(await this.executeSingleAction(action, signal));
      }
    } finally {
      if (outputs.length > 0) {
        result = this.addMessages(
          ...this.model.formatObservationMessages(message, outputs),
        );
      }
    }
    return result;
  }

  protected getAgentTypeName(): string {
    return "SweAgent";
  }

  protected serializeAgentConfig(): Record<string, unknown> {
    return {
      step_limit: this.config.stepLimit,
      cost_limit: this.config.costLimit,
      wall_time_limit_seconds: this.config.wallTimeLimitSeconds,
      max_consecutive_format_errors: this.config.maxConsecutiveFormatErrors,
      output_path: this.config.outputPath ?? null,
      context_mode: this.config.contextMode,
      context_window: this.config.contextWindow ?? null,
    };
  }

  /**
   * Trajectory in the `mini-swe-agent-1.1` shape. `api_calls` is `nCalls`,
   * which includes compaction-summary calls; exit status and submission are
   * read from the last message, so they are empty when a run never reached an
   * exit sentinel. The version falls back when app state is uninitialized
   * (unit tests).
   */
  public serialize(): TrajectoryData {
    const lastMessage = this.messages[this.messages.length - 1];
    const lastExtra = lastMessage?.extra ?? {};

    let version = "0.0.0";
    try {
      version = x.a.P_VERSION;
    } catch {
      /* AppState may not be initialized in standalone unit tests */
    }

    return {
      info: {
        model_stats: {
          instance_cost: this.cost,
          api_calls: this.nCalls,
          total_tokens: this.totalTokens,
        },
        config: {
          agent: this.serializeAgentConfig(),
          agent_type: this.getAgentTypeName(),
          model: this.model.serialize(),
          environment: this.env.serialize(),
        },
        telocity_version: version,
        exit_status: lastExtra.exitStatus ?? "",
        submission: lastExtra.submission ?? "",
        context: this.contextManager.serialize(),
      },
      messages: this.messages,
      trajectory_format: "mini-swe-agent-1.1",
    };
  }

  /**
   * Writes the trajectory atomically and returns it. With no output path
   * nothing is written. Because `run` calls this from `finally`, a write
   * failure supersedes the step error that triggered the save.
   */
  public async save(outputPath?: string): Promise<TrajectoryData> {
    const data = this.serialize();
    if (outputPath) {
      const resolved = path.resolve(outputPath);
      await mkdir(path.dirname(resolved), { recursive: true });
      await atomicWriteFile(resolved, JSON.stringify(data, null, 2) + "\n");
    }
    return data;
  }
}
