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
 * (such as CLI commands and non-derivative wrappers) are licensed solely under
 * LICENSE (MITNC-1.0).
 */
import { createInterface } from "node:readline/promises";

import type {
  AgentAction,
  AgentEnvironment,
  AgentMessage,
  AgentMode,
  AgentModel,
  AgentRuntimeController,
  AgentUI,
  AssistantStreamer,
  InteractiveAgentConfig,
  RuntimeStatusInfo,
} from "./types.ts";

import {
  blue,
  bold,
  dim,
  isNodeError,
  log,
  red,
  simpleTemplate,
  x,
  yellow,
  yellowBright,
} from "../core/index.ts";
import {
  handleInteractiveEffortCommand,
  llmRuntimeFlags,
  TerminalStreamer,
} from "../LLM/index.ts";
import { SweAgent, type SweAgentOptions } from "./agent.ts";
import {
  LimitsExceeded,
  Submitted,
  TimeExceeded,
  UserInterruption,
} from "./exceptions.ts";
import { evaluateActionsPermissions } from "./policy.ts";
import {
  BASH_TOOL_NAME,
  EDIT_TOOL_NAME,
  FETCH_TOOL_NAME,
  READ_TOOL_NAME,
  WRITE_TOOL_NAME,
} from "./tools.ts";

const PREVIEW_MAX_LINES = 60;
const PREVIEW_MAX_CHARS = 3000;

function truncatePreviewText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (
    lines.length <= PREVIEW_MAX_LINES &&
    normalized.length <= PREVIEW_MAX_CHARS
  ) {
    return normalized;
  }
  if (lines.length > PREVIEW_MAX_LINES) {
    const headCount = 35;
    const tailCount = 15;
    const omitted = lines.length - headCount - tailCount;
    const head = lines.slice(0, headCount).join("\n");
    const tail = lines.slice(lines.length - tailCount).join("\n");
    const combined = `${head}\n... (${omitted} lines omitted) ...\n${tail}`;
    return combined.length <= PREVIEW_MAX_CHARS
      ? combined
      : `${combined.slice(0, PREVIEW_MAX_CHARS)}\n... (${normalized.length - PREVIEW_MAX_CHARS} chars omitted)`;
  }
  const headChars = Math.floor(PREVIEW_MAX_CHARS * 0.7);
  const tailChars = PREVIEW_MAX_CHARS - headChars;
  const omittedChars = normalized.length - headChars - tailChars;
  return `${normalized.slice(0, headChars)}\n... (${omittedChars} chars omitted) ...\n${normalized.slice(normalized.length - tailChars)}`;
}

/**
 * Renders one action for the terminal display. Text bodies are capped at 60
 * lines and 3000 chars; over the line cap the head and tail are shown (35 + 15
 * lines) with an omitted count, and over the char cap a 70/30 head/tail split
 * is used. Read and fetch show their normalized summary; bash shows the raw
 * command with its timeout.
 */
export function formatActionPreview(
  action: AgentAction,
  index?: number,
  total?: number,
): string {
  const label =
    total !== undefined && total > 1 && index !== undefined
      ? `Action ${index + 1}/${total}: `
      : "";

  switch (action.toolName) {
    case WRITE_TOOL_NAME: {
      const bytes = Buffer.byteLength(action.content, "utf-8");
      const lines =
        action.content === ""
          ? 0
          : action.content.split("\n").length -
            (action.content.endsWith("\n") ? 1 : 0);
      const header = `${label}write ${action.path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes)`;
      if (!action.content) {
        return `${bold(blue(header))}\n${dim("(empty file)")}`;
      }
      return `${bold(blue(header))}\n\`\`\`\n${truncatePreviewText(action.content)}\n\`\`\``;
    }

    case EDIT_TOOL_NAME: {
      const header = `${label}edit ${action.path} (${action.edits.length} replacement${action.edits.length === 1 ? "" : "s"})`;
      if (action.edits.length === 0) {
        return bold(blue(header));
      }
      const hunks = action.edits.map((e, i) => {
        const oldLines = e.oldText
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => `- ${l}`);
        const newLines = e.newText
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => `+ ${l}`);
        const hunkHeader =
          action.edits.length > 1 ? `@@ edit ${i + 1} @@\n` : "";
        return `${hunkHeader}${oldLines.join("\n")}\n${newLines.join("\n")}`;
      });
      return `${bold(blue(header))}\n\`\`\`diff\n${truncatePreviewText(hunks.join("\n...\n"))}\n\`\`\``;
    }

    case READ_TOOL_NAME:
      return dim(`${label}${action.summary}`);

    case FETCH_TOOL_NAME:
      return bold(blue(`${label}${action.summary}`));

    case BASH_TOOL_NAME: {
      const timeoutSuffix =
        action.timeoutSec !== undefined
          ? ` (timeout: ${action.timeoutSec}s)`
          : "";
      return `${label ? bold(blue(label.trimEnd())) + "\n" : ""}\`\`\`bash${timeoutSuffix}\n${action.command}\n\`\`\``;
    }
  }
}

const MODE_COMMANDS: Readonly<Record<string, AgentMode>> = Object.freeze({
  "/u": "human",
  "/c": "confirm",
  "/y": "yolo",
});

function writeToStream(
  stream: NodeJS.WriteStream,
  chunk: string,
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stream.write(chunk)) resolve();
    else stream.once("drain", resolve);
  });
}

/**
 * Default terminal UI for the agent: prints through the app logger, streams
 * assistant text through `TerminalStreamer`, and prompts on stdin.
 * `interactive` is a test override for the TTY check; `input`/`output` are a
 * test seam (and default to the process streams). SIGINT and a clean EOF both
 * return `null`, so callers that check `null` cannot mistake end-of-input for
 * an empty confirmation answer.
 */
export class TerminalAgentUI implements AgentUI {
  private readonly interactiveOverride?: boolean;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;

  public constructor(
    options: {
      interactive?: boolean;
      input?: NodeJS.ReadableStream;
      output?: NodeJS.WritableStream;
    } = {},
  ) {
    this.interactiveOverride = options.interactive;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
  }

  public isInteractiveInput(): boolean {
    if (this.interactiveOverride !== undefined) {
      return this.interactiveOverride;
    }
    try {
      return x.a.isInteractive && process.stdin.isTTY === true;
    } catch {
      return process.stdin.isTTY === true;
    }
  }

  public print(text: string): void {
    log(text);
  }

  public async writeRaw(text: string): Promise<void> {
    await writeToStream(process.stdout, text);
  }

  public async prompt(promptText: string): Promise<string | null> {
    const rl = createInterface({
      input: this.input,
      output: this.output,
    });

    const controller = new AbortController();
    const onSigInt = () => {
      controller.abort();
    };
    // A clean EOF closes the interface without ever answering; abort so
    // `question` settles and the caller sees end-of-input instead of hanging.
    const onClose = () => {
      controller.abort();
    };
    rl.once("SIGINT", onSigInt);
    rl.once("close", onClose);

    try {
      const answer = await rl.question(promptText, {
        signal: controller.signal,
      });
      return answer;
    } catch {
      return null;
    } finally {
      rl.off("SIGINT", onSigInt);
      rl.off("close", onClose);
      rl.close();
    }
  }

  public async promptMultiline(promptText: string): Promise<string | null> {
    const { a } = x;
    this.print(promptText);
    this.print(dim(a.s.m.c.swe.multilineHint));

    const rl = createInterface({
      input: this.input,
      output: this.output,
    });

    const lines: string[] = [];
    let cancelled = false;
    let completed = false;
    const onSigInt = () => {
      cancelled = true;
      rl.close();
    };
    rl.once("SIGINT", onSigInt);

    try {
      for await (const line of rl) {
        if (line.trim() === ".") {
          completed = true;
          break;
        }
        lines.push(line);
      }
      if (cancelled) {
        return null;
      }
      // EOF without the terminator and without a single line is end-of-input,
      // not an empty multiline submission (which would approve pending actions).
      if (!completed && lines.length === 0) {
        return null;
      }
      return lines.join("\n").trim();
    } catch {
      return null;
    } finally {
      rl.off("SIGINT", onSigInt);
      rl.close();
    }
  }

  /**
   * Streams assistant text with markdown/layout handling. Reasoning chunks are
   * shown only when `REASONING_CONTENT` is set and go to stderr on a non-TTY or
   * with `NO_STREAM`; normal text goes through the terminal streamer.
   */
  public createAssistantStreamer(): AssistantStreamer {
    const { a } = x;
    const streamWidth =
      process.stdout.isTTY &&
      typeof process.stdout.columns === "number" &&
      process.stdout.columns >= 20
        ? process.stdout.columns
        : a.TERMINAL_WIDTH;
    const streamer = new TerminalStreamer(
      streamWidth,
      async (chunk) => {
        await writeToStream(process.stdout, chunk);
      },
      !llmRuntimeFlags.NO_MARKDOWN,
      {
        stripEmpty: false,
        markdownBrainRot: false,
        streaming: !llmRuntimeFlags.NO_STREAM,
      },
    );

    return {
      process: async (chunk: string, isReasoning?: boolean) => {
        if (isReasoning) {
          if (process.env["REASONING_CONTENT"]) {
            if (!process.stdout.isTTY || llmRuntimeFlags.NO_STREAM) {
              await writeToStream(process.stderr, chunk);
              return;
            }
            await streamer.process(dim(chunk));
          }
          return;
        }
        await streamer.process(chunk);
      },
      flush: async () => {
        await streamer.flush();
      },
    };
  }
}

export interface InteractiveSweAgentOptions
  extends Partial<InteractiveAgentConfig>, SweAgentOptions {
  ui?: AgentUI;
  enableSignalHandling?: boolean;
  runtimeController?: AgentRuntimeController;
}

/**
 * Terminal-facing agent: prints step headers, previews tool calls, gates
 * actions through `evaluateActionPermission`, handles SIGINT as "interrupt or
 * exit?", and lets the user raise limits interactively. Confirmation is
 * batch-wide: one answer covers every action in the batch.
 */
export class InteractiveSweAgent extends SweAgent {
  public override readonly config: InteractiveAgentConfig;
  private readonly ui: AgentUI;
  private readonly enableSignalHandling: boolean;
  private readonly runtimeController?: AgentRuntimeController;
  private activeStepController: AbortController | null = null;
  private headerPrintedForStep = false;

  public constructor(
    model: AgentModel,
    env: AgentEnvironment,
    options: InteractiveSweAgentOptions = {},
  ) {
    super(model, env, options);
    this.ui = options.ui ?? new TerminalAgentUI();
    this.enableSignalHandling = options.enableSignalHandling ?? true;
    this.runtimeController = options.runtimeController;
    this.config = {
      ...this.buildBaseConfig(options),
      mode: options.mode ?? "human",
      confirmExit: options.confirmExit ?? true,
    };
  }

  public override cancel(reason?: string, code?: string): void {
    this.activeStepController?.abort(reason);
    super.cancel(reason, code);
  }

  public async promptForTask(): Promise<string | null> {
    const { a } = x;
    const promptText = `\n${bold(yellow(a.s.m.c.swe.whatDoYouWantToDo))}\n${bold(yellow(">"))} `;

    while (true) {
      const raw = await this.promptAndHandleSlashCommands(promptText);
      if (raw === null) {
        return null;
      }

      const trimmed = raw.trim();
      if (trimmed === "/q") {
        return null;
      }
      if (!trimmed || trimmed in MODE_COMMANDS) {
        continue;
      }
      return trimmed;
    }
  }

  private interrupt(
    content: string,
    interruptType: string = "UserInterruption",
  ): never {
    throw new UserInterruption([
      {
        role: "user",
        content,
        extra: {
          interruptType,
          timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        },
      },
    ]);
  }

  private exitUser(reason: string): never {
    throw new UserInterruption([
      {
        role: "exit",
        content: reason,
        extra: {
          exitStatus: "UserExit",
          submission: "",
          timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        },
      },
    ]);
  }

  private formatStepHeader(stepNumber: number): string {
    const costPart = this.cost > 0 ? `, $${this.cost.toFixed(4)}` : "";
    const tokenPart =
      this.totalTokens > 0 ? `, ${this.totalTokens} tokens` : "";
    let runtimePart = "";
    if (this.runtimeController) {
      const st = this.runtimeController.getStatus();
      const variantLabel = st.useReasoning ? "reasoning" : "instruct";
      const effortSuffix = st.effort ? `:${st.effort}` : "";
      runtimePart = ` | ${st.paramsKey}:${variantLabel}${effortSuffix}`;
    }
    return `\n${bold(red("swe-agent"))} ${dim(`(step ${stepNumber}${runtimePart}${costPart}${tokenPart})`)}:\n`;
  }

  private printRuntimeStatus(status: RuntimeStatusInfo): void {
    const { a } = x;
    const effortStr = status.effort
      ? `${status.effort} (${status.effortPaths.join(", ")})`
      : a.s.m.c.swe.noneDetected;
    const ctxWinStr =
      status.contextWindow !== undefined
        ? String(status.contextWindow)
        : a.s.m.c.swe.unsetLabel;
    const reasoningStr = status.useReasoning
      ? status.preserveReasoning
        ? `${a.s.m.c.swe.enabledLabel} (preserved)`
        : a.s.m.c.swe.enabledLabel
      : a.s.m.c.swe.disabledLabel;
    const imagesStr = status.imageSupport
      ? a.s.m.c.swe.enabledLabel
      : a.s.m.c.swe.disabledLabel;

    this.ui.print(
      simpleTemplate(a.s.m.c.swe.runtimeStatus, {
        Mode: bold(blue(this.config.mode)),
        Preset: bold(status.paramsKey),
        Model: status.modelName,
        Variant: status.activeVariant,
        Reasoning: reasoningStr,
        Effort: effortStr,
        Images: imagesStr,
        ContextMode: this.config.contextMode,
        ContextWindow: ctxWinStr,
        Steps: this.nCalls,
        Tokens: this.totalTokens,
        Cost: this.cost.toFixed(4),
      }),
    );
  }

  private async handleReasonCommand(arg?: string): Promise<void> {
    const { a } = x;
    if (!this.runtimeController) {
      this.ui.print(red(a.s.m.c.swe.runtimeControlUnavailable));
      return;
    }

    let desired: boolean | undefined;
    if (arg === "on" || arg === "true" || arg === "1") {
      desired = true;
    } else if (arg === "off" || arg === "false" || arg === "0") {
      desired = false;
    } else if (arg !== undefined) {
      this.ui.print(
        red(simpleTemplate(a.s.m.c.swe.invalidReasonArg, { Value: arg })),
      );
      return;
    }

    try {
      const res = await this.runtimeController.setReasoning(desired);
      if (!res.supported) {
        this.ui.print(
          yellow(
            simpleTemplate(a.s.m.c.swe.reasoningToggleUnsupported, {
              Preset: res.status.paramsKey,
              Type: res.status.reasoningType,
            }),
          ),
        );
        return;
      }
      const stateLabel = res.status.useReasoning
        ? a.s.m.c.swe.enabledLabel
        : a.s.m.c.swe.disabledLabel;
      const effortNote = res.status.effort ? ` (${res.status.effort})` : "";
      this.ui.print(
        simpleTemplate(a.s.m.c.swe.reasoningSwitched, {
          State: bold(blue(stateLabel)),
          Variant: res.status.activeVariant,
          Effort: effortNote,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ui.print(
        red(simpleTemplate(a.s.m.c.swe.configReloadFailed, { Error: msg })),
      );
    }
  }

  private async handleEffortCommand(arg?: string): Promise<void> {
    const { a } = x;
    if (!this.runtimeController) {
      this.ui.print(red(a.s.m.c.swe.runtimeControlUnavailable));
      return;
    }

    await handleInteractiveEffortCommand({
      arg,
      getStatus: () => this.runtimeController!.getStatus(),
      setEffort: (effort) => this.runtimeController!.setEffort(effort),
      print: (text) => this.ui.print(text),
    });
  }

  private async handleReloadCommand(): Promise<void> {
    const { a } = x;
    if (!this.runtimeController) {
      this.ui.print(red(a.s.m.c.swe.runtimeControlUnavailable));
      return;
    }
    try {
      const status = await this.runtimeController.reload();
      this.ui.print(a.s.m.c.swe.configReloaded);
      this.printRuntimeStatus(status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ui.print(
        red(simpleTemplate(a.s.m.c.swe.configReloadFailed, { Error: msg })),
      );
    }
  }

  /**
   * Prints what the loop appended: step headers and assistant prose (unless
   * streamed), action previews, the exit status line, and user-role
   * observations labelled Observation/FormatError/User. System messages stay
   * silent.
   */
  public override addMessages(...messages: AgentMessage[]): AgentMessage[] {
    for (const msg of messages) {
      if (msg.role === "system") {
        continue;
      }

      if (msg.role === "assistant") {
        if (!this.headerPrintedForStep && !msg.extra?.streamed) {
          this.ui.print(this.formatStepHeader(this.nCalls));
        }
        if (!msg.extra?.streamed && msg.content) {
          this.ui.print(msg.content);
        }
        const actions = msg.extra?.actions;
        if (actions && actions.length > 0) {
          const preview = actions
            .map((a, i) => formatActionPreview(a, i, actions.length))
            .join("\n\n");
          if (msg.content) {
            this.ui.print("");
          }
          this.ui.print(preview);
        }
        this.headerPrintedForStep = false;
        continue;
      }

      if (msg.role === "exit") {
        const status = msg.extra?.exitStatus || "Exit";
        const prev = this.messages[this.messages.length - 1];
        const alreadyPrinted =
          status === "Submitted" &&
          prev?.role === "assistant" &&
          prev.content === msg.content;
        this.ui.print(
          `\n${bold(yellowBright(`[${status}]`))}${!alreadyPrinted && msg.content ? `\n${msg.content}` : ""}`,
        );
        continue;
      }

      // role === "user"
      const label =
        msg.extra?.returncode !== undefined
          ? bold(blue("Observation"))
          : msg.extra?.interruptType === "FormatError"
            ? bold(yellow("FormatError"))
            : bold(blue("User"));

      this.ui.print(`\n${label}:\n${msg.content}`);
    }

    return super.addMessages(...messages);
  }

  /**
   * One step with its own abort controller. SIGINT is attached only for an
   * interactive input; an external abort is forwarded. A SIGINT or abort is
   * turned into a prompt (interrupt with instructions, or exit) instead of
   * surfacing as an error.
   */
  public override async step(signal?: AbortSignal): Promise<AgentMessage[]> {
    const ruleWidth = (() => {
      try {
        return Math.min(x.a.TERMINAL_WIDTH, 60);
      } catch {
        return 60;
      }
    })();
    this.ui.print(`\n${dim("─".repeat(ruleWidth))}`);

    const stepController = new AbortController();
    this.activeStepController = stepController;

    const onExternalAbort = () => {
      stepController.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        stepController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let sigIntTriggered = false;
    const onSigInt = () => {
      sigIntTriggered = true;
      stepController.abort("SIGINT");
    };

    const attachSigInt =
      this.enableSignalHandling && this.ui.isInteractiveInput();
    if (attachSigInt) {
      process.on("SIGINT", onSigInt);
    }

    try {
      return await super.step(stepController.signal);
    } catch (err) {
      if (
        sigIntTriggered ||
        (stepController.signal.aborted &&
          isNodeError(err) &&
          err.code === "ABORT_ERR")
      ) {
        if (attachSigInt) {
          process.off("SIGINT", onSigInt);
        }
        return await this.handleUserSigInt();
      }
      throw err;
    } finally {
      if (attachSigInt) {
        process.off("SIGINT", onSigInt);
      }
      if (signal) {
        signal.removeEventListener("abort", onExternalAbort);
      }
      this.activeStepController = null;
    }
  }

  private async handleUserSigInt(): Promise<never> {
    const { a } = x;
    if (!this.ui.isInteractiveInput()) {
      this.exitUser(a.s.m.c.swe.interruptedExiting);
    }

    const promptText = `\n${bold(yellow(a.s.m.c.swe.interruptedPrompt))}\n${bold(yellow(">"))} `;
    const response = await this.promptAndHandleSlashCommands(promptText);

    if (response === null || response === "/q") {
      this.exitUser(a.s.m.c.swe.interruptedExiting);
    }

    const trimmed = response.trim();
    const interruptionMessage =
      !trimmed || trimmed in MODE_COMMANDS
        ? "Temporary interruption caught."
        : trimmed;
    this.interrupt(`Interrupted by user: ${interruptionMessage}`);
  }

  /**
   * Streaming query plus interactive limit handling: `TimeExceeded` is never
   * extended, while `LimitsExceeded` prompts for new step and cost limits and
   * retries once. Empty answers keep the old limit; if the limits still exclude
   * the run after the update, the original error is rethrown (no prompt loop).
   */
  public override async query(signal?: AbortSignal): Promise<AgentMessage> {
    const { a } = x;

    try {
      return await this.queryWithStreaming(signal);
    } catch (err) {
      if (err instanceof TimeExceeded) {
        throw err;
      }
      if (err instanceof LimitsExceeded) {
        if (!this.ui.isInteractiveInput()) {
          throw err;
        }
        this.ui.print(
          yellow(
            simpleTemplate(a.s.m.c.swe.limitsExceededPrompt, {
              StepLimit: this.config.stepLimit,
              CostLimit: this.config.costLimit,
              Steps: this.nCalls,
              Cost: this.cost.toFixed(4),
            }),
          ),
        );

        const stepAnswer = await this.ui.prompt(
          `${a.s.m.c.swe.newStepLimitPrompt} `,
        );
        if (stepAnswer === null) {
          throw err;
        }
        const parsedSteps = Number.parseInt(stepAnswer.trim(), 10);
        if (
          stepAnswer.trim() !== "" &&
          (!Number.isFinite(parsedSteps) || parsedSteps < 0)
        ) {
          throw err;
        }

        const costAnswer = await this.ui.prompt(
          `${a.s.m.c.swe.newCostLimitPrompt} `,
        );
        if (costAnswer === null) {
          throw err;
        }
        const parsedCost = Number.parseFloat(costAnswer.trim());
        if (
          costAnswer.trim() !== "" &&
          (!Number.isFinite(parsedCost) || parsedCost < 0)
        ) {
          throw err;
        }

        const updatedStepLimit =
          stepAnswer.trim() === "" ? this.config.stepLimit : parsedSteps;
        const updatedCostLimit =
          costAnswer.trim() === "" ? this.config.costLimit : parsedCost;

        // Avoid an infinite loop if user did not lift whichever limit was exceeded
        const stillExceeded =
          (updatedStepLimit > 0 && this.nCalls >= updatedStepLimit) ||
          (updatedCostLimit > 0 && this.cost >= updatedCostLimit);
        if (stillExceeded) {
          throw err;
        }

        this.config.stepLimit = updatedStepLimit;
        this.config.costLimit = updatedCostLimit;
        return await this.queryWithStreaming(signal);
      }
      throw err;
    }
  }

  /**
   * Same order as the base query (limits, context selection, step counter) but
   * wires the stream callbacks; the header prints on the first visible chunk,
   * or before the finished message when nothing streamed.
   */
  private async queryWithStreaming(
    signal?: AbortSignal,
  ): Promise<AgentMessage> {
    this.checkLimits();
    const selectedMessages = await this.contextManager.selectMessages(
      this,
      signal,
    );
    this.nCalls += 1;

    const streamer = this.ui.createAssistantStreamer?.();
    this.headerPrintedForStep = false;

    const message = await this.model.query(selectedMessages, {
      signal,
      onChunk: streamer
        ? async (chunk: string, isReasoning?: boolean) => {
            const visibleReasoning =
              !isReasoning || Boolean(process.env["REASONING_CONTENT"]);
            if (!this.headerPrintedForStep && visibleReasoning) {
              this.headerPrintedForStep = true;
              this.ui.print(this.formatStepHeader(this.nCalls));
            }
            await streamer.process(chunk, isReasoning);
          }
        : undefined,
      onStreamEnd: streamer
        ? async () => {
            await streamer.flush();
          }
        : undefined,
    });

    this.cost += message.extra?.cost ?? 0;
    this.totalTokens += message.extra?.usage?.totalTokens ?? 0;
    this.addMessages(message);
    return message;
  }

  /**
   * On submission, optionally asks the user for a follow-up; a real answer
   * becomes a `UserInterruption` (steering) and keeps the run alive, while
   * empty input or `/q` lets the `Submitted` exit proceed.
   */
  public override async executeActions(
    message: AgentMessage,
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    try {
      return await super.executeActions(message, signal);
    } catch (err) {
      if (err instanceof Submitted) {
        await this.checkForNewTaskOrSubmit(err);
      }
      throw err;
    }
  }

  /**
   * Gating leg of the four-file contract: evaluates the whole batch, warns
   * once about out-of-workspace paths, and prompts. Empty input approves the
   * batch; a mode switch re-evaluates under the new mode; any other text
   * rejects every action in the batch with the user's message, which the model
   * sees as a user-role steering message (not a tool-result observation).
   * Non-interactive sessions fail closed.
   */
  protected override async authorizeActions(
    actions: AgentAction[],
  ): Promise<void> {
    const { a } = x;
    let warnedOutsideWorkspace = false;

    while (true) {
      const decisions = await evaluateActionsPermissions(
        actions,
        this.config.mode,
        this.workspaceRoot,
      );
      const pending = decisions.filter((d) => d.requiresConfirmation);
      if (pending.length === 0) {
        return;
      }

      if (!this.ui.isInteractiveInput()) {
        this.interrupt(
          "Actions not executed. Interactive confirmation is required for one or more actions.",
          "UserRejection",
        );
      }

      if (!warnedOutsideWorkspace) {
        for (const decision of pending) {
          if (decision.inWorkspace === false) {
            this.ui.print(
              bold(
                yellow(
                  simpleTemplate(a.s.m.c.swe.outsideWorkspaceWarning, {
                    Tool: decision.action.toolName,
                    Path: decision.resolvedPath ?? "",
                    Workspace: this.workspaceRoot,
                  }),
                ),
              ),
            );
          }
        }
        warnedOutsideWorkspace = true;
      }

      const promptText = `\n${bold(yellow(simpleTemplate(a.s.m.c.swe.confirmActionPrompt, { Count: pending.length })))}\n${bold(yellow(">"))} `;
      const raw = await this.promptAndHandleSlashCommands(promptText);

      if (raw === null || raw === "/q") {
        this.exitUser(a.s.m.c.swe.exitedByUser);
      }

      const trimmed = raw.trim();
      if (trimmed === "") {
        return;
      }

      // Mode switched via /y, /c, or /u: loop to re-evaluate permissions under the new mode
      if (trimmed in MODE_COMMANDS) {
        continue;
      }

      this.interrupt(
        `Actions not executed. The user rejected your actions with the following message: ${trimmed}`,
        "UserRejection",
      );
    }
  }

  private async checkForNewTaskOrSubmit(err: Submitted): Promise<never> {
    const { a } = x;
    if (this.config.confirmExit && this.ui.isInteractiveInput()) {
      while (true) {
        const promptText = `\n${bold(yellow(a.s.m.c.swe.confirmExitPrompt))}\n${bold(yellow(">"))} `;
        const raw = await this.promptAndHandleSlashCommands(promptText);

        if (raw === null || raw === "/q") {
          throw err;
        }

        const trimmed = raw.trim();
        if (trimmed in MODE_COMMANDS) {
          continue;
        }
        if (trimmed) {
          this.interrupt(
            `The user added a new task: ${trimmed}`,
            "UserNewTask",
          );
        }
        break;
      }
    }
    throw err;
  }

  /**
   * Reads a prompt and handles the interactive slash commands in place: `/m`
   * multiline, `/h`/`?`/`/` help, `/r`, `/e`, `/reload`, `/status`, and the
   * mode switches `/u`, `/c`, `/y`. Anything else is returned as the answer.
   * The slash token is matched case-insensitively, and mode switches plus `/q`
   * are returned normalized (`/y`, `/q`) so callers re-check the same spelling.
   */
  private async promptAndHandleSlashCommands(
    promptText: string,
  ): Promise<string | null> {
    const { a } = x;

    while (true) {
      const raw = await this.ui.prompt(promptText);
      if (raw === null) {
        return null;
      }

      const trimmed = raw.trim();
      const parts = trimmed.split(/\s+/);
      const cmd = parts[0]?.toLowerCase() ?? "";
      const arg = parts[1]?.toLowerCase();

      if (cmd === "/m" && parts.length === 1) {
        return await this.ui.promptMultiline(promptText);
      }

      if (cmd === "/h" || trimmed === "?" || trimmed === "/") {
        this.ui.print(
          simpleTemplate(a.s.m.c.swe.slashHelp, {
            Mode: bold(blue(this.config.mode)),
          }),
        );
        continue;
      }

      if (cmd === "/r" || cmd === "/reason") {
        await this.handleReasonCommand(arg);
        continue;
      }

      if (cmd === "/e" || cmd === "/effort") {
        await this.handleEffortCommand(arg);
        continue;
      }

      if (cmd === "/reload") {
        await this.handleReloadCommand();
        continue;
      }

      if (cmd === "/status") {
        if (this.runtimeController) {
          this.printRuntimeStatus(this.runtimeController.getStatus());
        } else {
          this.ui.print(
            simpleTemplate(a.s.m.c.swe.switchedMode, {
              Mode: bold(blue(this.config.mode)),
            }),
          );
        }
        continue;
      }

      if (cmd === "/q" && parts.length === 1) {
        return cmd;
      }

      const nextMode = MODE_COMMANDS[cmd];
      if (nextMode) {
        if (this.config.mode === nextMode) {
          this.ui.print(
            red(
              simpleTemplate(a.s.m.c.swe.alreadyInMode, {
                Mode: this.config.mode,
              }),
            ),
          );
          continue;
        }
        this.config.mode = nextMode;
        this.ui.print(
          simpleTemplate(a.s.m.c.swe.switchedMode, {
            Mode: bold(blue(this.config.mode)),
          }),
        );
        return cmd;
      }

      return raw;
    }
  }

  protected override getAgentTypeName(): string {
    return "InteractiveSweAgent";
  }

  protected override serializeAgentConfig(): Record<string, unknown> {
    return {
      ...super.serializeAgentConfig(),
      mode: this.config.mode,
      confirm_exit: this.config.confirmExit,
    };
  }
}
