import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  createError,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import {
  cancelBatch,
  resolveOpenRouterApiKey,
  saveBatchState,
} from "../../libs/openrouter/index.ts";
import { renderBatchDetails, resolveBatchInput } from "./common.ts";

/**
 * `telocity openrouter cancel <batch.json | batch_id>`
 *
 * Requests cancellation of a running OpenRouter batch
 * (`POST /api/v1/batches/{id}/cancel`). Accepts either a tracked batch `.json`
 * file or a raw batch ID.
 */
export default class OpenRouterBatchCancelCommand implements Command {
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
    const Cmd = this.constructor as typeof OpenRouterBatchCancelCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.cancel,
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
    const batch = await cancelBatch(apiKey, batchId);

    if (resolved.state) {
      await saveBatchState({
        ...resolved.state,
        status: batch.status,
        provider: batch.provider ?? resolved.state.provider,
      });
    }

    renderBatchDetails(batch, {
      header: a.s.m.c.or.batchCancelAcceptedHeader,
    });
    log(yellow(a.s.m.c.or.batchCancelAsyncNote));

    return 0;
  }
}
