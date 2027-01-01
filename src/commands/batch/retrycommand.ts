import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  createError,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  x,
} from "../../libs/core/index.ts";
import { getPresetHelpText } from "../../libs/LLM/index.ts";
import {
  deriveRetryPath,
  executeBatchRun,
  getBatchRunHelpReplacements,
  getBatchRunOptions,
} from "./common.ts";

/**
 * `telocity batch retry <source.jsonl> <results.jsonl> [retry_out.jsonl] [options]`
 *
 * Reads failed `custom_id` entries from `<results.jsonl>`, re-executes only
 * those requests from `<source.jsonl>` not already present in `[retry_out.jsonl]`
 * (default `<stem>_retry<ext>`), and writes the rerun results there for
 * `telocity batch merge` to fold back in.
 */
export default class BatchRetryCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file", "file"] as const;
  }
  static get helpReplacements() {
    return getBatchRunHelpReplacements();
  }
  static get options() {
    return getBatchRunOptions();
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchRetryCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.retry,
          Cmd.options,
          {
            ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
            ...BatchRetryCommand.helpReplacements,
          },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const sourcePath = positionals[0];
    const resultsPath = positionals[1];
    if (!sourcePath || !resultsPath) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceTargetRequired, {
        code: "SOURCE_TARGET_REQUIRED",
      });
    }

    const retryOutPath = positionals[2] || deriveRetryPath(sourcePath);
    return await executeBatchRun({
      argValues,
      sourcePath,
      targetPath: retryOutPath,
      retryFailedFrom: resultsPath,
    });
  }
}
