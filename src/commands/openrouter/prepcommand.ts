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
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import { getPresetHelpText } from "../../libs/LLM/index.ts";
import {
  convertJsonlFileToOpenRouterBatch,
  deriveOpenRouterBatchTargetPath,
} from "../../libs/openrouter/index.ts";
import { OPENROUTER_BATCH_ENDPOINTS } from "../../libs/types/index.ts";

/**
 * `telocity openrouter prep <source.jsonl> [target.json]`
 *
 * Converts an existing Telocity request JSONL (compiled by `batch translate`
 * or `batch prompt`) into an OpenRouter Batch API `.json` payload with
 * streaming-safe key order (`requests` last) and local validation against
 * OpenRouter batch rules.
 */
export default class OpenRouterBatchPrepareCommand implements Command {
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
      model: { type: "string", short: "m" },
      endpoint: {
        type: "string",
        short: "e",
        completions: OPENROUTER_BATCH_ENDPOINTS,
      },
      provider: { type: "string", short: "P" },
      nofallbacks: { type: "boolean", short: "n", default: false },
      callback: { type: "string", short: "c" },
      params: { type: "string", short: "p", valueCompletion: "preset" },
      force: { type: "boolean", short: "F", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof OpenRouterBatchPrepareCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.prep,
          Cmd.options,
          {
            ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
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
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    const targetPath =
      positionals[1] || deriveOpenRouterBatchTargetPath(sourcePath);

    let presetBatchMeta;
    if (argValues.params) {
      const modelConfig = appConfig.PARAM_CONFIGS[argValues.params];
      if (!modelConfig) {
        throw createError(
          simpleTemplate(a.s.e.lllm.undefinedParam, {
            ParamKey: argValues.params,
          }),
          { code: "UNDEFINED_PARAM" },
        );
      }
      presetBatchMeta = modelConfig.metadata?.orBatch;
    }

    const providerOnly = argValues.provider
      ? argValues.provider
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    if (argValues.provider !== undefined && providerOnly?.length === 0) {
      throw createError(a.s.e.c.or.batchEmptyProviderList, {
        code: "OR_BATCH_EMPTY_PROVIDER",
      });
    }

    const result = await convertJsonlFileToOpenRouterBatch(
      sourcePath,
      targetPath,
      {
        model: argValues.model,
        endpoint: argValues.endpoint,
        providerOnly,
        allowFallbacks: argValues.nofallbacks ? false : undefined,
        callbackUrl: argValues.callback,
        presetBatchMeta,
        force: argValues.force,
      },
    );

    for (const warning of result.warnings) {
      log(yellow(warning));
    }

    log("");
    log(bold(blue(`=== ${a.s.m.c.or.batchPreparedHeader} ===`)));
    log("");

    const summaryRows: Array<{ key: string; description: string }> = [
      { key: a.s.m.c.or.batchSourceFile, description: sourcePath },
      { key: a.s.m.c.or.batchTargetFile, description: targetPath },
      { key: a.s.m.c.or.batchEndpoint, description: result.endpoint },
      { key: a.s.m.c.or.batchModel, description: result.model },
      {
        key: a.s.m.c.or.batchRequests,
        description: String(result.requestCount),
      },
      {
        key: a.s.m.c.or.batchSize,
        description: `${(result.byteLength / 1024).toFixed(1)} KB`,
      },
    ];

    if (result.provider) {
      const parts: string[] = [];
      if (result.provider.only?.length) {
        parts.push(`only=[${result.provider.only.join(", ")}]`);
      }
      if (result.provider.allow_fallbacks !== undefined) {
        parts.push(
          `allow_fallbacks=${String(result.provider.allow_fallbacks)}`,
        );
      }
      summaryRows.push({
        key: a.s.m.c.or.batchProvider,
        description: parts.join(", "),
      });
    }

    if (result.callbackUrl) {
      summaryRows.push({
        key: a.s.m.c.or.batchCallbackUrl,
        description: result.callbackUrl,
      });
    }

    log(
      formatAlignedList(summaryRows, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");

    return 0;
  }
}
