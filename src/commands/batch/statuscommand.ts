import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  blue,
  createError,
  exitOne,
  formatAlignedList,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import { inspectBatchStatus, validateFiles } from "../../libs/LLM/index.ts";
import { deriveResultsPath } from "./common.ts";

/**
 * `telocity batch status <source.jsonl> [results.jsonl]`
 *
 * Offline inspector for JSONL batch progress: reports total, succeeded, failed,
 * pending, and malformed counts plus failure reasons. Accepts either a
 * request+results pair (auto-deriving `<stem>_results<ext>` when omitted) or a
 * standalone results JSONL file.
 */
export default class BatchStatusCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file"] as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchStatusCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.status,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const sourcePath = positionals[0];
    if (!sourcePath) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    const targetPath = positionals[1] || deriveResultsPath(sourcePath);

    await validateFiles(sourcePath);
    const sourceText = await readFile(sourcePath, "utf-8");
    let targetText: string | null = null;
    try {
      targetText = await readFile(targetPath, "utf-8");
    } catch (err) {
      if (!isEnoentError(err)) throw err;
    }

    const summary = inspectBatchStatus(sourceText, targetText);

    log(
      blue(
        simpleTemplate(a.s.m.c.br.statusHeader, {
          FileName: path.basename(sourcePath),
        }),
      ),
    );

    const statusRows: Array<{ key: string; description: string }> = [
      {
        key: a.s.m.c.br.statusTotal,
        description: yellow(String(summary.totalRequests)),
      },
      {
        key: a.s.m.c.br.statusSucceeded,
        description: yellow(String(summary.succeeded)),
      },
      {
        key: a.s.m.c.br.statusFailed,
        description:
          summary.failed > 0
            ? red(String(summary.failed))
            : yellow(String(summary.failed)),
      },
    ];

    if (summary.mode === "pair" || summary.pending > 0) {
      statusRows.push({
        key: a.s.m.c.br.statusPending,
        description: yellow(String(summary.pending)),
      });
    }

    if (summary.malformed > 0) {
      statusRows.push({
        key: a.s.m.c.br.statusMalformed,
        description: red(String(summary.malformed)),
      });
    }

    log(
      formatAlignedList(statusRows, {
        listIndentWidth: 2,
        firstColumnSeparator: " : ",
      }),
    );

    if (summary.failures.length > 0) {
      const maxShown = 25;
      const shown = summary.failures.slice(0, maxShown).map((f) => ({
        key: f.customId,
        description: f.reason,
      }));
      log(`\n${red(a.s.m.c.br.statusFailuresSection)}:`);
      log(
        formatAlignedList(shown, {
          listIndentWidth: 2,
          firstColumnSeparator: " : ",
        }),
      );
      if (summary.failures.length > maxShown) {
        log(
          simpleTemplate(a.s.m.c.br.statusMoreFailures, {
            Count: summary.failures.length - maxShown,
          }),
        );
      }
    }

    return 0;
  }
}
