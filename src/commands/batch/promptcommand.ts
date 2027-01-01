import type {
  Command,
  Endpoints,
  LLMConfigurableProps,
  PromptParam,
} from "../../libs/types/index.ts";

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
  getDefaultModelForCommand,
  getPresetHelpText,
  JSONLRequestCompiler,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveFileContent,
  resolveModelConfigWithEffort,
  resolveModelParam,
  resolvePromptPreset,
} from "../../libs/LLM/index.ts";
import { EMPTY_FIELD } from "../../libs/types/index.ts";

/**
 * `telocity batch prompt [source|-] [target.jsonl] [options]`
 *
 * Compiles a generic prompt job into batch request lines: one `request-N`
 * entry per source chunk. Deliberately ignores the preset's `defPrep`
 * (translation template); instructions come from `-i/--prompt` or
 * `-S/--pselector`.
 */
export default class BatchPromptCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file"] as const;
  }
  static get defaultChunkSize() {
    return 200000;
  }
  static get helpReplacements() {
    return {
      ChunkSize: this.defaultChunkSize.toString(),
      DefaultModel: getDefaultModelForCommand("bp"),
      FormatsList:
        "openai-chatcompletions, openai-responses, openai-completions",
    };
  }
  static get options() {
    return {
      chunksize: { type: "string", short: "c" },
      model: { type: "string", short: "m" },
      params: {
        type: "string",
        short: "p",
        default: getDefaultModelForCommand("bp"),
        valueCompletion: "preset",
      },
      prompt: { type: "string", short: "i", valueCompletion: "file" },
      sysprompt: { type: "string", short: "s", valueCompletion: "file" },
      pselector: { type: "string", short: "S", valueCompletion: "template" },
      regex: { type: "string", short: "x" },
      dryrun: { type: "boolean", short: "d", default: false },
      reason: { type: "boolean", short: "r" },
      effort: REASONING_EFFORT_CLI_OPTION,
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchPromptCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.prompt,
          Cmd.options,
          {
            ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
            ...BatchPromptCommand.helpReplacements,
          },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (argValues.prompt && argValues.pselector) {
      throw createError(a.s.e.v.mutuallyExclusivePrompts, {
        code: "MUTUALLY_EXCLUSIVE_INPUTS",
      });
    }

    if (argValues.regex) {
      try {
        new RegExp(argValues.regex);
      } catch (err) {
        throw createError(
          simpleTemplate(a.s.e.lllm.invalidRegex, {
            Pattern: argValues.regex,
            Error: err instanceof Error ? err.message : String(err),
          }),
          { code: "INVALID_REGEX_PATTERN", cause: err },
        );
      }
    }

    const effortOverride = parseReasoningEffortArg(argValues.effort);

    let sourcePath = "-";
    let targetPath = "";

    if (positionals[1]) {
      sourcePath = positionals[0]!;
      targetPath = positionals[1]!;
    } else if (positionals[0]) {
      if (argValues.dryrun) {
        sourcePath = positionals[0]!;
      } else {
        targetPath = positionals[0]!;
      }
    } else if (argValues.dryrun) {
      sourcePath = "-";
    } else {
      showHelp();
      exitOne();
      throw createError(a.s.e.lllm.sourceTargetRequired, {
        code: "SOURCE_TARGET_REQUIRED",
      });
    }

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
    const isLocalJSONL = !!modelConfig.metadata?.localJSONL;

    const defaultReasoning =
      modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;

    const useReasoning = defaultReasoning
      ? !argValues.reason
      : !!argValues.reason;

    const { activeConfig, modelParams: llmModelParams } =
      resolveModelConfigWithEffort(paramsKey, useReasoning, effortOverride);

    const endpointType: Endpoints | undefined =
      llmModelParams.endpoint || appConfig.ENDPOINT;

    const promptSettings = activeConfig.prompt || {};
    const defSys = promptSettings.defSys || EMPTY_FIELD[0];
    const defPrep = promptSettings.defPrep || EMPTY_FIELD[0];
    const defPrefill = promptSettings.defPrefill || EMPTY_FIELD[1];

    const roletag = defSys[2] || "system";
    const roletag2 = defPrep[2] || "user";

    let sysPromptFinal: PromptParam = EMPTY_FIELD[0];
    let prependPromptFinal: PromptParam = EMPTY_FIELD[0];

    const useDefaultSystemPrompt = defSys[0];

    if (argValues.sysprompt) {
      const resolvedSys = await resolveFileContent(argValues.sysprompt);
      sysPromptFinal = [true, resolvedSys, roletag];
    } else if (useDefaultSystemPrompt) {
      sysPromptFinal = [true, defSys[1], roletag];
    }

    if (argValues.prompt) {
      const resolvedPrompt = await resolveFileContent(argValues.prompt);
      prependPromptFinal = [true, resolvedPrompt, roletag2];
    } else if (argValues.pselector) {
      const resolvedPrompt = resolvePromptPreset(argValues.pselector);
      prependPromptFinal = [true, resolvedPrompt, roletag2];
    }

    let prefillPromptFinal: PromptParam = EMPTY_FIELD[1];
    if (defPrefill[0]) {
      prefillPromptFinal = defPrefill;
    }

    const hasInstructions =
      (prependPromptFinal[0] && prependPromptFinal[1].trim() !== "") ||
      (prefillPromptFinal[0] && prefillPromptFinal[1].trim() !== "");

    if (!hasInstructions && !argValues.dryrun) {
      throw createError(a.s.e.lllm.promptMissing, {
        code: "PROMPT_MISSING",
      });
    }

    const options: LLMConfigurableProps = {
      ...llmModelParams,
      url: llmModelParams.url || appConfig.URL,
      allowH2: modelConfig.metadata?.allowH2 ?? llmModelParams.allowH2,
      stripEmpty: modelConfig.metadata?.stripEmpty,
      markdownBrainRot: modelConfig.metadata?.markdownBrainRot,
      forceStream: modelConfig.metadata?.forceStream,
      injectORSessionId: modelConfig.metadata?.injectORSessionId,
      chunkSize: resolveModelParam(
        argValues.chunksize,
        undefined,
        BatchPromptCommand.defaultChunkSize,
      ),
      systemPrompt: sysPromptFinal,
      prependPrompt: prependPromptFinal,
      prefill: prefillPromptFinal,
      endpoint: endpointType,
      model: argValues.model
        ? [true, argValues.model]
        : llmModelParams.model || [false, ""],
      batchSize: 1,
      parallel: 1,
    };

    const generator = new JSONLRequestCompiler(options);
    await generator.compile(sourcePath, targetPath, {
      localJSONL: isLocalJSONL,
      regex: argValues.regex,
      dryRun: argValues.dryrun,
    });

    return 0;
  }
}
