import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  exitOne,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import {
  analyzeBatchResultsJsonl,
  OPENROUTER_MAX_BATCH_BYTES,
  renderBatchStatsReport,
} from "../../libs/openrouter/index.ts";

/**
 * `telocity openrouter stats <results.jsonl>`
 *
 * Offline summary of an OpenRouter batch results JSONL file: request outcomes,
 * nano-dollar accumulated costs, token breakdowns, model/provider histograms,
 * and detailed failure reasons.
 */
export default class OpenRouterStatsCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file"] as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof OpenRouterStatsCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.stats,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const fileToParse = positionals[0];
    if (!fileToParse) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    try {
      const fileStats = await stat(fileToParse);
      if (fileStats.size > OPENROUTER_MAX_BATCH_BYTES) {
        throw createError(
          simpleTemplate(a.s.e.c.or.batchPayloadTooLarge, {
            SizeMB: (fileStats.size / 1_000_000).toFixed(2),
          }),
          { code: "OR_BATCH_TOO_LARGE" },
        );
      }
    } catch (err) {
      if (isEnoentError(err)) {
        throw createError(
          simpleTemplate(a.s.e.lllm.fileNotFound, { FilePath: fileToParse }),
          { code: "ENOENT", cause: err },
        );
      }
      throw err;
    }

    const content = await readFile(fileToParse, "utf-8");
    const summary = analyzeBatchResultsJsonl(content);
    renderBatchStatsReport(path.basename(fileToParse), summary);

    return 0;
  }
}
