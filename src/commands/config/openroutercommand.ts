import path from "node:path";
import readline from "node:readline/promises";

import type { OpenRouterBatchStateRecord } from "../../libs/openrouter/index.ts";
import type { Command } from "../../libs/types/index.ts";

import {
  blue,
  bold,
  createError,
  formatAlignedList,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  runConcur,
  simpleTemplate,
  x,
  yellowBright,
} from "../../libs/core/index.ts";
import {
  listLocalBatchStates,
  removeBatchState,
} from "../../libs/openrouter/index.ts";
import { resolveBatchInput } from "../openrouter/common.ts";

/**
 * `telocity config openrouter [batch.json | batch_id] [options]`
 *
 * Manages local OpenRouter batch tracking files under
 * `STATE_DIR/openrouter/batches/`. Strictly local: never touches remote
 * OpenRouter batches (use `telocity openrouter remove` for remote deletion).
 */
export default class CfgOpenRouterCommand implements Command {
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
      list: { type: "boolean", short: "l", default: false },
      all: { type: "boolean", short: "a", default: false },
      force: { type: "boolean", short: "f", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof CfgOpenRouterCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.openrouter,
          Cmd.options,
        ),
      );
    };

    const targetArg = positionals[0];

    if (argValues.help || (!argValues.list && !argValues.all && !targetArg)) {
      showHelp();
      return 0;
    }

    if (argValues.list) {
      const states = await listLocalBatchStates();
      if (states.length === 0) {
        log(a.s.m.c.cfg.noOrBatchStateFound);
        return 0;
      }

      states.sort((s1, s2) => s2.submittedAt.localeCompare(s1.submittedAt));

      log("");
      log(bold(blue(`=== ${a.s.m.c.cfg.orBatchStateHeader} ===`)));
      log("");

      const items = states.map((rec) => ({
        key: rec.batchId,
        description: `[${rec.status}] ${rec.model} · file=${path.basename(rec.sourcePath)} · submitted=${rec.submittedAt}`,
      }));

      log(
        formatAlignedList(items, {
          listIndentWidth: 2,
          firstColumnSeparator: " : ",
        }),
      );
      log("");
      return 0;
    }

    if (!a.isInteractive && !argValues.force) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    let targets: OpenRouterBatchStateRecord[] = [];

    if (argValues.all) {
      targets = await listLocalBatchStates();
      if (targets.length === 0) {
        log(a.s.m.c.cfg.noOrBatchStateFound);
        return 0;
      }
    } else if (targetArg) {
      const resolved = await resolveBatchInput(targetArg);
      if (!resolved.state) {
        throw createError(
          simpleTemplate(a.s.e.c.or.batchNotSubmitted, { FilePath: targetArg }),
          { code: "OR_BATCH_NOT_SUBMITTED" },
        );
      }
      targets = [resolved.state];
    }

    const performDelete = async () => {
      const tasks = targets.map((rec) => async () => {
        await removeBatchState(rec.fileHash);
      });
      await runConcur(tasks, { concurrency: 32 });
      log(
        yellowBright(
          simpleTemplate(a.s.m.c.cfg.orBatchStateDeleted, {
            Count: String(targets.length),
          }),
        ),
      );
    };

    log(red(a.s.m.c.cfg.filesToDelete));
    for (const rec of targets) {
      log(
        red(
          `  ${rec.batchId} (${path.basename(rec.sourcePath)}, ${rec.status})`,
        ),
      );
    }

    if (argValues.force) {
      await performDelete();
      return 0;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    try {
      const answer = (await rl.question(red(a.s.m.lcli.deletionConfirm)))
        .trim()
        .toLowerCase();
      if (answer === a.s.m.lcli.yN) {
        await performDelete();
      } else {
        log(red(a.s.m.lcli.deletionAborted));
      }
    } finally {
      rl.close();
    }

    return 0;
  }
}
