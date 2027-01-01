import readline from "node:readline/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  blue,
  bold,
  createError,
  exitOne,
  formatAlignedList,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
  yellowBright,
} from "../../libs/core/index.ts";
import {
  deleteBatch,
  removeBatchState,
  resolveOpenRouterApiKey,
} from "../../libs/openrouter/index.ts";
import { resolveBatchInput } from "./common.ts";

/**
 * `telocity openrouter remove <batch.json | batch_id> [-f]`
 *
 * Deletes a finished OpenRouter batch (`DELETE /api/v1/batches/{id}`) and its
 * local tracking state record. Prompts interactively unless `-f/--force` is
 * passed, and refuses to run non-interactively without `-f/--force`.
 */
export default class OpenRouterBatchRemoveCommand implements Command {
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
      force: { type: "boolean", short: "f", default: false },
      apikey: { type: "string", short: "k" },
      params: {
        type: "string",
        short: "p",
        default: appConfig.DEFAULT_MODEL,
        valueCompletion: "preset",
      },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof OpenRouterBatchRemoveCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.remove,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const sourceArg = positionals[0];
    if (!sourceArg) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    if (!a.isInteractive && !argValues.force) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    const resolved = await resolveBatchInput(sourceArg);
    const batchId =
      resolved.kind === "id" ? resolved.batchId : resolved.state?.batchId;

    if (!batchId) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchNotSubmitted, { FilePath: sourceArg }),
        { code: "OR_BATCH_NOT_SUBMITTED" },
      );
    }

    const apiKey = resolveOpenRouterApiKey(argValues.apikey, argValues.params);

    if (!argValues.force) {
      log(
        red(
          simpleTemplate(a.s.m.c.or.batchDeleteConfirmPrompt, {
            BatchId: batchId,
          }),
        ),
      );
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        const answer = (await rl.question(red(a.s.m.lcli.deletionConfirm)))
          .trim()
          .toLowerCase();
        if (answer !== a.s.m.lcli.yN) {
          log(red(a.s.m.lcli.deletionAborted));
          return 0;
        }
      } finally {
        rl.close();
      }
    }

    const deleted = await deleteBatch(apiKey, batchId);

    if (resolved.state) {
      await removeBatchState(resolved.state.fileHash);
    }

    log("");
    log(bold(blue(`=== ${a.s.m.c.or.batchDeletedHeader} ===`)));
    log("");

    const rows: Array<{ key: string; description: string }> = [
      { key: a.s.m.c.or.batchId, description: deleted.id },
      {
        key: a.s.m.c.or.batchOpenRouterDeletion,
        description: yellowBright(deleted.deletion.openrouter),
      },
    ];

    if (deleted.deletion.upstream) {
      rows.push({
        key: a.s.m.c.or.batchUpstreamDeletion,
        description: `${deleted.deletion.upstream.provider} (${deleted.deletion.upstream.status})`,
      });
    }

    log(
      formatAlignedList(rows, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");

    return 0;
  }
}
