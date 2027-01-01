import path from "node:path";

import type {
  AgentImageAttachment,
  AgentUI,
  AssistantStreamer,
} from "../agent/types.ts";
import type { CancellableJob } from "../types/index.ts";
import type {
  ChatLogData,
  ChatLogStats,
  ChatMessage,
  ChatRuntimeStatus,
} from "./types.ts";

import {
  formatBytes,
  isHttpUrl,
  loadImageFromFile,
  loadImageFromUrl,
  stripOuterQuotes,
} from "../agent/images.ts";
import { TerminalAgentUI } from "../agent/interactive.ts";
import {
  blue,
  bold,
  dim,
  isNodeError,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../core/index.ts";
import {
  handleInteractiveEffortCommand,
  llmRuntimeFlags,
  resolveFileContent,
  TerminalStreamer,
} from "../LLM/index.ts";
import {
  appendChatLogRecords,
  CHAT_LOG_FORMAT,
  type ChatPresetController,
} from "./session.ts";

const CLEAR_SP_TOKENS = new Set(["clear", "none", "off"]);

function writeToStream(
  stream: NodeJS.WriteStream,
  chunk: string,
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stream.write(chunk)) resolve();
    else stream.once("drain", resolve);
  });
}

export interface ChatTerminalUIOptions {
  interactive?: boolean;
  getFormatting?: () => {
    stripEmpty?: boolean;
    markdownBrainRot?: boolean;
  };
}

/**
 * Terminal UI for `chat` that keeps SWE's input/prompt conventions while
 * matching `oneshot`'s CLI output streaming (fixed `a.TERMINAL_WIDTH` wrapping,
 * preset `stripEmpty` / `markdownBrainRot`, and un-dimmed reasoning chunks).
 *
 * Reasoning chunks are printed only when `REASONING_CONTENT` is set, and are
 * written to stderr when stdout is not a TTY or output streaming is off.
 */
export class ChatTerminalUI extends TerminalAgentUI {
  private readonly getFormatting?: () => {
    stripEmpty?: boolean;
    markdownBrainRot?: boolean;
  };

  public constructor(options: ChatTerminalUIOptions = {}) {
    super({ interactive: options.interactive });
    this.getFormatting = options.getFormatting;
  }

  private buildStreamer(streaming: boolean): AssistantStreamer {
    const { a } = x;
    const formatting = this.getFormatting?.();
    const streamer = new TerminalStreamer(
      a.TERMINAL_WIDTH,
      async (chunk) => {
        await writeToStream(process.stdout, chunk);
      },
      !llmRuntimeFlags.NO_MARKDOWN,
      {
        stripEmpty: formatting?.stripEmpty,
        markdownBrainRot: formatting?.markdownBrainRot,
        streaming,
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
            await streamer.process(chunk);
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

  public override createAssistantStreamer(): AssistantStreamer {
    return this.buildStreamer(!llmRuntimeFlags.NO_STREAM);
  }

  /**
   * Static non-streaming formatter (`TerminalStreamer` with `streaming: false`)
   * for replaying `/history` cleanly in a single AST pass per message.
   * `flush()` resets the internal buffer/state so one instance can be reused.
   */
  public createStaticStreamer(): AssistantStreamer {
    return this.buildStreamer(false);
  }
}

export interface InteractiveChatOptions {
  logPath: string;
  controller: ChatPresetController;
  ui?: AgentUI;
  initialMessages?: ChatMessage[];
  initialStats?: ChatLogStats;
  systemPromptOverride?: string;
  enableSignalHandling?: boolean;
  isNewChat?: boolean;
  needsNewlinePrefix?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ChatRunResult {
  logPath: string;
  turns: number;
  messages: number;
  totalTokens: number;
  cost: number;
}

/**
 * Interactive chat loop that appends every turn to the chat log.
 *
 * Turn invariant: the user message is added to `messages` before the request
 * but only written, together with the assistant reply, after the completion
 * succeeds; abort or error rolls it back and restores that turn's staged
 * images, so a failed turn never leaves an orphan user record. A constructor
 * `systemPromptOverride` is applied synchronously while its log record is
 * deferred to `run()`, which flushes it before the first prompt.
 * `promptUserMessage` dispatches slash commands; other text becomes a turn.
 */
export class InteractiveChat implements CancellableJob {
  public readonly logPath: string;
  public readonly messages: ChatMessage[];
  public stats: ChatLogStats;

  private readonly controller: ChatPresetController;
  private readonly ui: AgentUI;
  private readonly enableSignalHandling: boolean;
  private readonly isNewChat: boolean;
  private readonly fetchImpl?: typeof fetch;
  private activeAbortController: AbortController | null = null;
  private needsNewlinePrefix: boolean;
  private pendingSystemPromptRecord: ChatMessage | null = null;
  private pendingImages: AgentImageAttachment[] = [];

  public constructor(options: InteractiveChatOptions) {
    this.logPath = path.resolve(options.logPath);
    this.controller = options.controller;
    this.ui =
      options.ui ??
      new ChatTerminalUI({
        getFormatting: () => {
          const st = this.controller.getStatus();
          return {
            stripEmpty: st.stripEmpty,
            markdownBrainRot: st.markdownBrainRot,
          };
        },
      });
    this.enableSignalHandling = options.enableSignalHandling ?? true;
    this.messages = options.initialMessages
      ? structuredClone(options.initialMessages)
      : [];
    this.stats = options.initialStats
      ? { ...options.initialStats }
      : { apiCalls: 0, totalTokens: 0, cost: 0 };
    this.isNewChat =
      options.isNewChat ??
      !this.messages.some((m) => m.role === "user" || m.role === "assistant");
    this.needsNewlinePrefix = Boolean(options.needsNewlinePrefix);
    this.fetchImpl = options.fetchImpl;

    if (options.systemPromptOverride !== undefined) {
      this.applySystemPrompt(options.systemPromptOverride);
    }
  }

  public cancel(reason?: string, code?: string): void {
    this.activeAbortController?.abort(reason);
    this.controller.cancel(reason, code);
  }

  public getSystemPrompt(): string | undefined {
    const first = this.messages[0];
    return first?.role === "system" ? first.content : undefined;
  }

  public getPendingImages(): readonly AgentImageAttachment[] {
    return this.pendingImages;
  }

  /**
   * Sets or clears the system prompt, which always lives at `messages[0]`.
   *
   * Clearing removes the in-memory message but returns an empty-content
   * system record so a later load also sees no prompt. The record is queued
   * in `pendingSystemPromptRecord` for `run()`; command handlers append it
   * immediately and clear the queue.
   */
  public applySystemPrompt(rawContent: string): ChatMessage | null {
    const trimmed = rawContent.trim();
    if (!trimmed) {
      if (this.messages[0]?.role === "system") {
        this.messages.shift();
        const clearMsg: ChatMessage = {
          role: "system",
          content: "",
          extra: {
            timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
          },
        };
        this.pendingSystemPromptRecord = clearMsg;
        return clearMsg;
      }
      return null;
    }

    const msg: ChatMessage = {
      role: "system",
      content: trimmed,
      extra: {
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      },
    };
    if (this.messages[0]?.role === "system") {
      this.messages[0] = msg;
    } else {
      this.messages.unshift(msg);
    }
    this.pendingSystemPromptRecord = msg;
    return msg;
  }

  public serialize(): ChatLogData {
    return {
      chat_format: CHAT_LOG_FORMAT,
      telocity: this.controller.getTelocityMeta(),
      stats: { ...this.stats },
      messages: this.messages,
    };
  }

  /**
   * Appends one self-describing record per message, each stamped with the
   * controller's current snapshot. The first append after a resumed log
   * repairs a missing trailing newline, then drops the flag.
   */
  private async appendMessages(...messages: ChatMessage[]): Promise<string> {
    const telocity = this.controller.getTelocityMeta();
    const records = messages.map((msg) => ({
      ...msg,
      chat_format: CHAT_LOG_FORMAT,
      telocity,
    }));
    const savedPath = await appendChatLogRecords(this.logPath, records, {
      needsNewlinePrefix: this.needsNewlinePrefix,
    });
    this.needsNewlinePrefix = false;
    return savedPath;
  }

  /**
   * Persists a meta-only record after a switch or reload, so the next load
   * resumes with the new reasoning/effort snapshot.
   */
  private async appendMeta(): Promise<string> {
    const savedPath = await appendChatLogRecords(
      this.logPath,
      [
        {
          type: "meta",
          chat_format: CHAT_LOG_FORMAT,
          telocity: this.controller.getTelocityMeta(),
          timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        },
      ],
      { needsNewlinePrefix: this.needsNewlinePrefix },
    );
    this.needsNewlinePrefix = false;
    return savedPath;
  }

  private formatAssistantHeader(): string {
    const st = this.controller.getStatus();
    const variantLabel = st.useReasoning
      ? st.preserveReasoning
        ? "reasoning+"
        : "reasoning"
      : "instruct";
    const effortSuffix = st.effort ? `:${st.effort}` : "";
    const metaPart = `${st.paramsKey}:${variantLabel}${effortSuffix}`;
    return `\n${bold(blue("assistant"))} ${dim(`(${metaPart})`)}:\n`;
  }

  private printRuntimeStatus(status: ChatRuntimeStatus): void {
    const { a } = x;
    const effortStr = status.effort
      ? `${status.effort}${status.effortPaths.length > 0 ? ` (${status.effortPaths.join(", ")})` : ""}`
      : a.s.m.c.swe.noneDetected;
    const reasoningStr = status.useReasoning
      ? status.preserveReasoning
        ? `${a.s.m.c.swe.enabledLabel} (preserved)`
        : a.s.m.c.swe.enabledLabel
      : a.s.m.c.swe.disabledLabel;
    const imagesStr = status.imageSupport
      ? a.s.m.c.swe.enabledLabel
      : a.s.m.c.swe.disabledLabel;
    const sysPromptLabel = this.getSystemPrompt()
      ? a.s.m.c.chat.setLabel
      : a.s.m.c.chat.noneLabel;

    this.ui.print(
      simpleTemplate(a.s.m.c.chat.runtimeStatus, {
        Preset: bold(status.paramsKey),
        Model: status.modelName,
        Variant: status.activeVariant,
        Reasoning: reasoningStr,
        Effort: effortStr,
        Images: imagesStr,
        SystemPrompt: sysPromptLabel,
        Messages: this.messages.length,
        Tokens: this.stats.totalTokens,
        Cost: this.stats.cost.toFixed(4),
        LogPath: this.logPath,
      }),
    );
  }

  private async printHistory(): Promise<void> {
    const { a } = x;
    if (this.messages.length === 0) {
      this.ui.print(dim(a.s.m.c.chat.emptyHistory));
      return;
    }

    const staticStreamer =
      this.ui instanceof ChatTerminalUI ? this.ui.createStaticStreamer() : null;
    const status = this.controller.getStatus();
    const emitsSeparator =
      !status.stripEmpty &&
      (!llmRuntimeFlags.NO_MARKDOWN || Boolean(status.markdownBrainRot));

    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i]!;
      const label =
        msg.role === "system"
          ? bold(yellow("system"))
          : msg.role === "assistant"
            ? bold(blue("assistant"))
            : bold(blue("user"));
      const reasoningNote =
        msg.role === "assistant" && msg.extra?.reasoning
          ? ` ${dim(a.s.m.c.chat.hasReasoningTag)}`
          : "";
      const imagesNote =
        msg.role === "user" && msg.extra?.images && msg.extra.images.length > 0
          ? ` ${dim(
              simpleTemplate(a.s.m.c.chat.hasImageTag, {
                Count: msg.extra.images.length,
              }),
            )}`
          : "";

      if (!staticStreamer) {
        this.ui.print(
          `\n${label}${reasoningNote}${imagesNote}:\n${msg.content}`,
        );
        continue;
      }

      const prefix = i > 0 && emitsSeparator ? "" : "\n";
      this.ui.print(`${prefix}${label}${reasoningNote}${imagesNote}:`);

      if (
        msg.role === "assistant" &&
        process.env["REASONING_CONTENT"] &&
        msg.extra?.reasoning?.unencrypted
      ) {
        await staticStreamer.process(msg.extra.reasoning.unencrypted, true);
        await staticStreamer.flush();
      }

      await staticStreamer.process(msg.content);
      await staticStreamer.flush();
    }
  }

  /**
   * Queues `/img` attachments for the next turn.
   *
   * Legacy `/completions` endpoints cannot send images and are refused before
   * loading; a preset without `metadata.imageSupport` only warns, because the
   * model may still accept them. Attachments stay in memory until `sendTurn`
   * attaches them to a user message, and are restored if that turn fails.
   */
  private async handleImageCommand(rawArg: string): Promise<void> {
    const { a } = x;
    const trimmed = rawArg.trim();
    const lower = trimmed.toLowerCase();

    if (!trimmed || lower === "list") {
      if (this.pendingImages.length === 0) {
        this.ui.print(dim(a.s.m.c.chat.noImagesQueued));
        return;
      }
      this.ui.print(a.s.m.c.chat.imagesListHeader);
      for (let i = 0; i < this.pendingImages.length; i++) {
        const img = this.pendingImages[i]!;
        const sizePart =
          img.bytes !== undefined ? `, ${formatBytes(img.bytes)}` : "";
        this.ui.print(
          `  ${i + 1}. ${img.source ?? img.mimeType} (${img.mimeType}${sizePart})`,
        );
      }
      return;
    }

    if (lower === "clear") {
      if (this.pendingImages.length === 0) {
        this.ui.print(dim(a.s.m.c.chat.noImagesQueued));
        return;
      }
      const count = this.pendingImages.length;
      this.pendingImages = [];
      this.ui.print(
        simpleTemplate(a.s.m.c.chat.imagesCleared, { Count: count }),
      );
      return;
    }

    const status = this.controller.getStatus();
    if (status.endpoint === "completions") {
      this.ui.print(red(a.s.e.c.chat.imageNotSupportedCompletions));
      return;
    }

    const target = stripOuterQuotes(trimmed);
    const result = isHttpUrl(target)
      ? await loadImageFromUrl(target, { fetchImpl: this.fetchImpl })
      : await loadImageFromFile(path.resolve(target), {
          sourceLabel: target,
        });

    if (!result.ok) {
      this.ui.print(
        red(
          simpleTemplate(a.s.e.c.chat.imageLoadFailed, {
            Source: target,
            Error: result.message,
          }),
        ),
      );
      return;
    }

    this.pendingImages.push(result.attachment);
    this.ui.print(
      simpleTemplate(a.s.m.c.chat.imageAttached, {
        Source: result.attachment.source ?? target,
        Mime: result.attachment.mimeType,
        Size: formatBytes(result.attachment.bytes ?? 0),
        Pending: this.pendingImages.length,
      }),
    );
    if (!status.imageSupport) {
      this.ui.print(dim(a.s.m.c.chat.imagesDisabledHint));
    }
  }

  private async handleSystemPromptCommand(rawArg: string): Promise<void> {
    const { a } = x;
    const trimmedArg = rawArg.trim();

    if (trimmedArg !== "") {
      if (CLEAR_SP_TOKENS.has(trimmedArg.toLowerCase())) {
        if (!this.getSystemPrompt()) {
          this.ui.print(dim(a.s.m.c.chat.systemPromptEmpty));
          return;
        }
        const clearMsg = this.applySystemPrompt("");
        if (clearMsg) {
          this.pendingSystemPromptRecord = null;
          await this.appendMessages(clearMsg);
        }
        this.ui.print(a.s.m.c.chat.systemPromptCleared);
        return;
      }

      const resolved = await resolveFileContent(trimmedArg);
      const spMsg = this.applySystemPrompt(resolved);
      if (spMsg) {
        this.pendingSystemPromptRecord = null;
        await this.appendMessages(spMsg);
      }
      this.ui.print(a.s.m.c.chat.systemPromptUpdated);
      return;
    }

    const current = this.getSystemPrompt();
    if (current) {
      this.ui.print(
        `${bold(yellow(a.s.m.c.chat.currentSystemPromptLabel))}\n${current}\n`,
      );
    }

    const promptText = `${bold(yellow(a.s.m.c.chat.systemPromptPrompt))}\n${bold(yellow("sp>"))} `;
    const answer = await this.ui.prompt(promptText);
    if (answer === null) {
      this.ui.print(dim(a.s.m.c.chat.systemPromptUnchanged));
      return;
    }

    const trimmed = answer.trim();
    if (trimmed === "") {
      this.ui.print(dim(a.s.m.c.chat.systemPromptUnchanged));
      return;
    }

    if (trimmed === "/m") {
      const multiline = await this.ui.promptMultiline(promptText);
      if (multiline === null) {
        this.ui.print(dim(a.s.m.c.chat.systemPromptUnchanged));
        return;
      }
      if (!multiline.trim()) {
        this.ui.print(dim(a.s.m.c.chat.systemPromptUnchanged));
        return;
      }
      const spMsg = this.applySystemPrompt(multiline);
      if (spMsg) {
        this.pendingSystemPromptRecord = null;
        await this.appendMessages(spMsg);
      }
      this.ui.print(a.s.m.c.chat.systemPromptUpdated);
      return;
    }

    if (CLEAR_SP_TOKENS.has(trimmed.toLowerCase())) {
      const clearMsg = this.applySystemPrompt("");
      if (clearMsg) {
        this.pendingSystemPromptRecord = null;
        await this.appendMessages(clearMsg);
      }
      this.ui.print(a.s.m.c.chat.systemPromptCleared);
      return;
    }

    const resolved = await resolveFileContent(trimmed);
    const spMsg = this.applySystemPrompt(resolved);
    if (spMsg) {
      this.pendingSystemPromptRecord = null;
      await this.appendMessages(spMsg);
    }
    this.ui.print(a.s.m.c.chat.systemPromptUpdated);
  }

  private async handleReasonCommand(arg?: string): Promise<void> {
    const { a } = x;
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
      const res = await this.controller.setReasoning(desired);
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
      await this.appendMeta();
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
    await handleInteractiveEffortCommand({
      arg,
      getStatus: () => this.controller.getStatus(),
      setEffort: (effort) => this.controller.setEffort(effort),
      print: (text) => this.ui.print(text),
      onApplied: () => this.appendMeta(),
    });
  }

  private async handleReloadCommand(): Promise<void> {
    const { a } = x;
    try {
      const status = await this.controller.reload();
      await this.appendMeta();
      this.ui.print(a.s.m.c.swe.configReloaded);
      this.printRuntimeStatus(status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ui.print(
        red(simpleTemplate(a.s.m.c.swe.configReloadFailed, { Error: msg })),
      );
    }
  }

  private formatPromptText(): string {
    return this.pendingImages.length > 0
      ? `\n${dim(`[${this.pendingImages.length} img]`)} ${bold(yellow(">"))} `
      : `\n${bold(yellow(">"))} `;
  }

  /**
   * Reads input and dispatches slash commands, returning text for a turn.
   *
   * Supported commands: `/sp`, `/img` (`/image`), `/m`, `/r` (`/reason`),
   * `/e` (`/effort`), `/reload`, `/status`, `/history` (`/log`), `/q`, and
   * `/h` (also `?` and `/`). First-token commands are case-insensitive; the
   * whole-line aliases `/q`, `/m`, and `/h` are not, and take no arguments.
   * Unknown slash input is sent as a normal message. Empty lines and handled
   * commands loop; `null` means end of input.
   */
  private async promptUserMessage(): Promise<string | null> {
    const { a } = x;

    while (true) {
      const promptText = this.formatPromptText();
      const raw = await this.ui.prompt(promptText);
      if (raw === null) {
        return null;
      }

      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }

      const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const cmd = match?.[1]?.toLowerCase() ?? "";
      const rest = match?.[2] ?? "";
      const firstArg = rest.split(/\s+/)[0]?.toLowerCase() || undefined;

      if (trimmed === "/q") {
        return null;
      }

      if (trimmed === "/m") {
        const multiline = await this.ui.promptMultiline(promptText);
        if (multiline === null || !multiline.trim()) {
          continue;
        }
        return multiline;
      }

      if (trimmed === "/h" || trimmed === "?" || trimmed === "/") {
        this.ui.print(a.s.m.c.chat.slashHelp);
        continue;
      }

      if (cmd === "/sp") {
        await this.handleSystemPromptCommand(rest);
        continue;
      }

      if (cmd === "/img" || cmd === "/image") {
        await this.handleImageCommand(rest);
        continue;
      }

      if (cmd === "/r" || cmd === "/reason") {
        await this.handleReasonCommand(firstArg);
        continue;
      }

      if (cmd === "/e" || cmd === "/effort") {
        await this.handleEffortCommand(firstArg);
        continue;
      }

      if (cmd === "/reload") {
        await this.handleReloadCommand();
        continue;
      }

      if (cmd === "/status") {
        this.printRuntimeStatus(this.controller.getStatus());
        continue;
      }

      if (cmd === "/history" || cmd === "/log") {
        await this.printHistory();
        continue;
      }

      return raw;
    }
  }

  /**
   * Sends one turn and persists it as a user/assistant record pair on success.
   *
   * SIGINT is intercepted only when signal handling is enabled and the UI is
   * interactive; it aborts just this turn. Abort returns `null` after rolling
   * back the user message and restoring the staged images; other failures
   * roll back and rethrow. The assistant header prints on the first visible
   * chunk, or after completion when nothing streamed visibly (non-streaming,
   * or reasoning-only with reasoning hidden).
   */
  public async sendTurn(userContent: string): Promise<ChatMessage | null> {
    const { a } = x;
    const stagedImages =
      this.pendingImages.length > 0 ? [...this.pendingImages] : undefined;
    this.pendingImages = [];
    const userMessage: ChatMessage = {
      role: "user",
      content: userContent,
      extra: {
        timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
        ...(stagedImages ? { images: stagedImages } : {}),
      },
    };
    this.messages.push(userMessage);

    const stepController = new AbortController();
    this.activeAbortController = stepController;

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

    const streamer = this.ui.createAssistantStreamer?.();
    let headerPrinted = false;

    try {
      const assistantMessage = await this.controller.complete(this.messages, {
        signal: stepController.signal,
        onChunk: streamer
          ? async (chunk: string, isReasoning?: boolean) => {
              const visibleReasoning =
                !isReasoning || Boolean(process.env["REASONING_CONTENT"]);
              if (!headerPrinted && visibleReasoning) {
                headerPrinted = true;
                this.ui.print(this.formatAssistantHeader());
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

      if (!headerPrinted) {
        this.ui.print(this.formatAssistantHeader());
        if (assistantMessage.content) {
          this.ui.print(assistantMessage.content);
        }
      } else {
        await this.ui.writeRaw("\n");
      }

      this.messages.push(assistantMessage);
      this.stats.apiCalls += 1;
      this.stats.totalTokens += assistantMessage.extra?.usage?.totalTokens ?? 0;
      this.stats.cost += assistantMessage.extra?.cost ?? 0;
      await this.appendMessages(userMessage, assistantMessage);

      return assistantMessage;
    } catch (err) {
      if (
        sigIntTriggered ||
        (stepController.signal.aborted &&
          isNodeError(err) &&
          err.code === "ABORT_ERR")
      ) {
        this.messages.pop();
        if (stagedImages) {
          this.pendingImages = [...stagedImages, ...this.pendingImages];
        }
        this.ui.print(`\n${yellow(a.s.m.c.chat.turnInterrupted)}`);
        return null;
      }
      this.messages.pop();
      if (stagedImages) {
        this.pendingImages = [...stagedImages, ...this.pendingImages];
      }
      throw err;
    } finally {
      if (attachSigInt) {
        process.off("SIGINT", onSigInt);
      }
      this.activeAbortController = null;
    }
  }

  /**
   * Runs the prompt loop until EOF/`/q`: prints the new/resumed banner,
   * flushes a constructor-provided system prompt record, then prompts. `turns`
   * counts `stats.apiCalls` for the whole possibly-resumed log, not just this
   * session's prompts.
   */
  public async run(): Promise<ChatRunResult> {
    const { a } = x;
    const status = this.controller.getStatus();

    if (status.usingSnapshotFallback) {
      this.ui.print(
        yellow(
          simpleTemplate(a.s.m.c.chat.resumedFromSnapshotOnly, {
            Preset: status.paramsKey,
          }),
        ),
      );
    }

    if (this.isNewChat) {
      this.ui.print(
        `\n${bold(yellow(a.s.m.c.chat.newChatBanner))}\n${dim(
          simpleTemplate(a.s.m.c.chat.logFileInfo, { Path: this.logPath }),
        )}`,
      );
    } else {
      const sysPromptLabel = this.getSystemPrompt()
        ? a.s.m.c.chat.setLabel
        : a.s.m.c.chat.noneLabel;
      this.ui.print(
        `\n${bold(
          yellow(
            simpleTemplate(a.s.m.c.chat.resumedChatBanner, {
              Count: this.messages.length,
              Preset: status.paramsKey,
              SystemPrompt: sysPromptLabel,
            }),
          ),
        )}\n${dim(
          simpleTemplate(a.s.m.c.chat.logFileInfo, { Path: this.logPath }),
        )}`,
      );
    }

    if (this.pendingSystemPromptRecord) {
      const spMsg = this.pendingSystemPromptRecord;
      this.pendingSystemPromptRecord = null;
      await this.appendMessages(spMsg);
    }

    while (true) {
      const input = await this.promptUserMessage();
      if (input === null) {
        break;
      }
      await this.sendTurn(input);
    }

    return {
      logPath: this.logPath,
      turns: this.stats.apiCalls,
      messages: this.messages.length,
      totalTokens: this.stats.totalTokens,
      cost: this.stats.cost,
    };
  }
}
