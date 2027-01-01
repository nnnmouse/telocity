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
  deriveResultsPath,
  executeBatchRun,
  getBatchRunHelpReplacements,
  getBatchRunOptions,
} from "./common.ts";

/**
 * `telocity batch run <source.jsonl> [target.jsonl] [options]`
 *
 * Executes or resumes a JSONL batch natively, appending results to
 * `[target.jsonl]` (derived as `<stem>_results<ext>` when omitted) and skipping
 * every `custom_id` already present there.
 */
export default class BatchRunCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file"] as const;
  }
  static get helpReplacements() {
    return getBatchRunHelpReplacements();
  }
  static get options() {
    return getBatchRunOptions();
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchRunCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.run,
          Cmd.options,
          {
            ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
            ...BatchRunCommand.helpReplacements,
          },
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
      throw createError(a.s.e.lllm.sourceTargetRequired, {
        code: "SOURCE_TARGET_REQUIRED",
      });
    }

    const targetPath = positionals[1] || deriveResultsPath(sourcePath);
    return await executeBatchRun({
      argValues,
      sourcePath,
      targetPath,
    });
  }
}
