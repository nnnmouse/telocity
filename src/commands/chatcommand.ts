import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { Command } from "../libs/types/index.ts";

import {
  ChatPresetController,
  ChatTerminalUI,
  formatChatLogAsMarkdown,
  InteractiveChat,
  loadChatLog,
} from "../libs/chat/index.ts";
import {
  config as appConfig,
  createError,
  dim,
  exitOne,
  generateHelpText,
  isEexistError,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";
import {
  getDefaultModelForCommand,
  getPresetHelpText,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveFileContent,
  validateFiles,
} from "../libs/LLM/index.ts";

/**
 * Opens an append-only JSONL chat log as a TTY REPL, or exports it as
 * Markdown. The log path positional is always required, but a missing or
 * blank log starts a new chat in REPL mode; export validates the path first.
 * A resumed log's saved `telocity` snapshot supplies the preset unless `-p`
 * is explicit; `ChatPresetController` owns preset/snapshot/effort layering.
 * The REPL needs an interactive stdin and shuts the network context down in
 * `finally`.
 *
 * `-e/--export` is the non-interactive path: it loads the log with the same
 * recovery rules, renders Markdown (with `-r` adding reasoning blocks), and
 * writes to `-o` or the second positional with `wx`, or to stdout. Export
 * never contacts the network and ignores the preset/model/URL options.
 */
export default class ChatCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get defaultChunkSize() {
    return 200000;
  }
  static get helpReplacements() {
    return {
      DefaultModel: getDefaultModelForCommand("chat"),
    };
  }
  static get options() {
    return {
      model: { type: "string", short: "m" },
      params: { type: "string", short: "p", valueCompletion: "preset" },
      url: { type: "string", short: "u" },
      apikey: { type: "string", short: "k" },
      reason: { type: "boolean", short: "r" },
      effort: REASONING_EFFORT_CLI_OPTION,
      sysprompt: { type: "string", short: "Y", valueCompletion: "file" },
      export: { type: "boolean", short: "e", default: false },
      outfile: { type: "string", short: "o", valueCompletion: "file" },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof ChatCommand;
    const { values: argValues, positionals } = parseArgs({
      args: argv,
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const chatHelp = () => {
      const replacements = {
        ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
        ...ChatCommand.helpReplacements,
      };
      const helpText = generateHelpText(
        a.s.help.commands.chat,
        Cmd.options,
        replacements,
      );
      log(helpText);
    };

    if (argValues.help) {
      chatHelp();
      return 0;
    }

    const logPath = positionals[1];
    if (!logPath) {
      exitOne();
      chatHelp();
      throw createError(a.s.e.c.chat.logPathRequired, {
        code: "CHAT_LOG_PATH_REQUIRED",
      });
    }

    const maxPositionals = argValues.export ? 3 : 2;
    if (positionals.length > maxPositionals) {
      throw createError(
        simpleTemplate(a.s.e.lcli.unexpectedPositional, {
          Argument: positionals[maxPositionals]!,
        }),
        { code: "UNEXPECTED_POSITIONAL" },
      );
    }

    if (argValues.export) {
      await validateFiles(logPath);
      const loaded = await loadChatLog(logPath);
      const markdown = formatChatLogAsMarkdown(loaded.data, {
        includeReasoning: Boolean(argValues.reason),
      });
      const outPath = argValues.outfile || positionals[2];
      if (outPath) {
        try {
          await writeFile(outPath, markdown + "\n", { flag: "wx" });
        } catch (err) {
          if (isEexistError(err)) {
            throw createError(
              simpleTemplate(a.s.e.lllm.targetFileExists, {
                TargetPath: outPath,
              }),
              { code: "TARGET_EXISTS" },
            );
          }
          throw err;
        }
        log(
          simpleTemplate(a.s.m.c.chat.exportedSuccessfully, {
            TargetPath: outPath,
          }),
        );
      } else {
        log(markdown);
      }
      return 0;
    }

    const initialEffort = parseReasoningEffortArg(argValues.effort);

    const ui = new ChatTerminalUI();
    if (!ui.isInteractiveInput()) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    const loaded = await loadChatLog(logPath);
    const hasSavedMeta = !loaded.wasEmpty || Boolean(loaded.data.telocity.url);
    const explicitParams = argValues.params !== undefined;
    const paramsKey =
      argValues.params ??
      (hasSavedMeta && loaded.data.telocity.paramsKey
        ? loaded.data.telocity.paramsKey
        : getDefaultModelForCommand("chat"));

    const controller = new ChatPresetController({
      paramsKey,
      explicitParams,
      savedMeta: hasSavedMeta ? loaded.data.telocity : undefined,
      initialReasoningToggle: Boolean(argValues.reason),
      initialEffort,
      cliModel: argValues.model,
      cliUrl: argValues.url,
      cliApiKey: argValues.apikey,
      defaultChunkSize: ChatCommand.defaultChunkSize,
    });

    try {
      const systemPromptOverride =
        argValues.sysprompt !== undefined
          ? await resolveFileContent(argValues.sysprompt)
          : undefined;

      const chat = new InteractiveChat({
        logPath: loaded.resolvedPath,
        controller,
        initialMessages: loaded.data.messages,
        initialStats: loaded.data.stats,
        systemPromptOverride,
        isNewChat: !loaded.data.messages.some(
          (m) => m.role === "user" || m.role === "assistant",
        ),
        needsNewlinePrefix: loaded.needsNewlinePrefix,
      });

      const result = await chat.run();

      log(
        dim(
          simpleTemplate(a.s.m.c.chat.sessionSummary, {
            Turns: result.turns,
            Messages: result.messages,
            Tokens: result.totalTokens,
            Cost: result.cost.toFixed(4),
          }),
        ),
      );
      log(
        simpleTemplate(a.s.m.c.chat.savedLog, {
          LogPath: path.resolve(result.logPath),
        }),
      );
      return 0;
    } finally {
      await controller.shutdown();
    }
  }
}
