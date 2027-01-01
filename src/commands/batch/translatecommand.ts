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
  buildTranslationInstructions,
  getDefaultModelForCommand,
  getDefaultModelParam,
  getPresetHelpText,
  JSONLRequestCompiler,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveFileContent,
  resolveLanguageName,
  resolveModelConfigWithEffort,
  resolveModelParam,
} from "../../libs/LLM/index.ts";
import { EMPTY_FIELD } from "../../libs/types/index.ts";

/**
 * `telocity batch translate <source> [target.jsonl] [options]`
 *
 * Compiles a translation job into batch request lines: one `request-N` entry
 * per source chunk for the preset's endpoint. Generation only — `batch run`
 * executes the file.
 */
export default class BatchTranslateCommand implements Command {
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
    const defaultModel = getDefaultModelForCommand("bt");
    return {
      ChunkSize: getDefaultModelParam("chunkSize", defaultModel),
      DefaultModel: defaultModel,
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
        default: getDefaultModelForCommand("bt"),
        valueCompletion: "preset",
      },
      source: {
        type: "string",
        short: "s",
        default: appConfig.SOURCE_LANGUAGE,
      },
      target: {
        type: "string",
        short: "t",
        default: appConfig.TARGET_LANGUAGE,
      },
      context: {
        type: "string",
        short: "i",
        default: "",
        valueCompletion: "file",
      },
      regex: { type: "string", short: "x" },
      dryrun: { type: "boolean", short: "d", default: false },
      reason: { type: "boolean", short: "r" },
      effort: REASONING_EFFORT_CLI_OPTION,
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchTranslateCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.translate,
          Cmd.options,
          {
            ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
            ...BatchTranslateCommand.helpReplacements,
          },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (!positionals[0] || (!argValues.dryrun && !positionals[1])) {
      showHelp();
      exitOne();
      throw createError(a.s.e.lllm.sourceTargetRequired, {
        code: "SOURCE_TARGET_REQUIRED",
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

    const sourcePath = positionals[0];
    const targetPath = positionals[1] ?? "";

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

    let sourceLang = argValues.source;
    let targetLang = argValues.target;

    const subPrefix = modelConfig.metadata?.substitutionPrefix;
    if (subPrefix) {
      sourceLang = resolveLanguageName(sourceLang, subPrefix);
      targetLang = resolveLanguageName(targetLang, subPrefix);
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

    const usePreFlag = defPrep[0];
    const useSystemFlag = defSys[0];
    const roleTag = defSys[2] || "system";
    const roleTag2 = defPrep[2] || "user";

    let sysPromptFinal: PromptParam = EMPTY_FIELD[0];
    if (useSystemFlag) {
      const sysTemplate = defSys[1];
      const systemContent = buildTranslationInstructions(
        sysTemplate,
        sourceLang,
        targetLang,
      );
      sysPromptFinal = [true, systemContent, roleTag];
    }

    let contextContent = "";
    if (argValues.context && argValues.context.trim() !== "") {
      contextContent = await resolveFileContent(argValues.context);
    }

    let finalUserContentTemplate = "";
    if (usePreFlag) {
      const prepTemplate = defPrep[1];
      let processedPrep = buildTranslationInstructions(
        prepTemplate,
        sourceLang,
        targetLang,
      );

      if (processedPrep.includes("{{ .ContextualInformation }}")) {
        processedPrep = simpleTemplate(processedPrep, {
          ContextualInformation: contextContent,
        });
        finalUserContentTemplate = processedPrep;
      } else {
        finalUserContentTemplate = [processedPrep, contextContent]
          .filter(Boolean)
          .join("\n\n");
      }
    } else {
      finalUserContentTemplate = contextContent;
    }

    let prependPromptFinal: PromptParam = EMPTY_FIELD[0];
    if (finalUserContentTemplate) {
      prependPromptFinal = [true, finalUserContentTemplate, roleTag2];
    }

    let prefillPromptFinal: PromptParam = EMPTY_FIELD[1];
    if (defPrefill[0]) {
      const prefillTemplate = defPrefill[1];
      const processedPrefill = buildTranslationInstructions(
        prefillTemplate,
        sourceLang,
        targetLang,
      );
      prefillPromptFinal = [true, processedPrefill];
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
        llmModelParams.chunkSize,
        appConfig.CHUNK_SIZE,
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
