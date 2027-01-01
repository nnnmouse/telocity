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
} from "../../libs/core/index.ts";
import {
  mergeFailedRetries,
  resolveModelConfig,
  resolveStrategy,
} from "../../libs/LLM/index.ts";

/**
 * `telocity batch merge <original.jsonl> <retry.jsonl> [output.jsonl] [-p preset]`
 *
 * Merges successful retry lines from `<retry.jsonl>` back into
 * `<original.jsonl>` by `custom_id` (ignoring failed retries and appending
 * successes for unknown IDs). Overwrites `<original.jsonl>` in place when
 * `[output.jsonl]` is omitted.
 */
export default class BatchMergeCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file", "file"] as const;
  }
  static get options() {
    return {
      params: { type: "string", short: "p", valueCompletion: "preset" },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchMergeCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.merge,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (!positionals[0] || !positionals[1]) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceTargetRequired, {
        code: "SOURCE_TARGET_REQUIRED",
      });
    }

    const originalPath = positionals[0];
    const retryPath = positionals[1];
    const outputPath = positionals[2] ? positionals[2] : originalPath;

    let resolvedFormat: string | undefined;
    if (argValues.params) {
      const paramsKey = argValues.params;
      const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];
      if (!modelConfig) {
        throw createError(
          simpleTemplate(a.s.e.lllm.undefinedParam, {
            ParamKey: paramsKey,
          }),
          { code: "UNDEFINED_PARAM" },
        );
      }

      const defaultReasoning =
        modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;
      const activeConfig = resolveModelConfig(paramsKey, defaultReasoning);
      const endpointType = activeConfig.model.endpoint || appConfig.ENDPOINT;

      if (endpointType) {
        resolvedFormat = resolveStrategy(endpointType).jsonlFormat;
      }
    }

    await mergeFailedRetries(
      originalPath,
      retryPath,
      outputPath,
      resolvedFormat,
    );
    return 0;
  }
}
