import path from "node:path";

import type {
  Endpoints,
  LLMConfigurableProps,
} from "../../libs/types/index.ts";

import {
  config as appConfig,
  createError,
  isNodeError,
  log,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import {
  LLMJSONLBatcher,
  llmRuntimeFlags,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveApiKey,
  resolveModelConfigWithEffort,
  resolveModelParam,
} from "../../libs/LLM/index.ts";

export function deriveResultsPath(sourcePath: string): string {
  const ext = path.extname(sourcePath);
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath, ext);
  return path.join(dir, `${base}_results${ext}`);
}

export function deriveRetryPath(sourcePath: string): string {
  const ext = path.extname(sourcePath);
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath, ext);
  return path.join(dir, `${base}_retry${ext}`);
}

export function deriveExportTextPath(resultsPath: string): string {
  const ext = path.extname(resultsPath);
  const dir = path.dirname(resultsPath);
  const base = path.basename(resultsPath, ext);
  if (ext.toLowerCase() === ".txt") {
    return path.join(dir, `${base}_exported.txt`);
  }
  const stripped = base.endsWith("_results")
    ? base.slice(0, -"_results".length)
    : base;
  return path.join(dir, `${stripped || base}.txt`);
}

export function getBatchRunHelpReplacements() {
  return {
    BatchSize: appConfig.BATCH_SIZE.toString(),
    Parallel: appConfig.PARALLEL.toString(),
    DefaultModel: appConfig.DEFAULT_MODEL,
  };
}

export function getBatchRunOptions() {
  return {
    batchsize: { type: "string", short: "b" },
    parallel: { type: "string", short: "P" },
    model: { type: "string", short: "m" },
    params: {
      type: "string",
      short: "p",
      default: appConfig.DEFAULT_MODEL,
      valueCompletion: "preset",
    },
    url: { type: "string", short: "u" },
    apikey: { type: "string", short: "k" },
    force: { type: "boolean", short: "F", default: false },
    reason: { type: "boolean", short: "r" },
    effort: REASONING_EFFORT_CLI_OPTION,
    stream: { type: "boolean", short: "T", default: false },
    help: { type: "boolean", short: "h" },
  } as const;
}

export interface BatchRunArgValues {
  batchsize?: string;
  parallel?: string;
  model?: string;
  params: string;
  url?: string;
  apikey?: string;
  force: boolean;
  reason?: boolean;
  effort?: string;
  stream: boolean;
}

export async function executeBatchRun(params: {
  argValues: BatchRunArgValues;
  sourcePath: string;
  targetPath: string;
  retryFailedFrom?: string;
}): Promise<number> {
  const { a } = x;
  const { argValues, sourcePath, targetPath, retryFailedFrom } = params;

  llmRuntimeFlags.NO_STREAM = !argValues.stream;

  const effortOverride = parseReasoningEffortArg(argValues.effort);

  const paramsKey = argValues.params;
  const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];
  if (!modelConfig) {
    throw createError(
      simpleTemplate(a.s.e.lllm.undefinedParam, { ParamKey: paramsKey }),
      { code: "UNDEFINED_PARAM" },
    );
  }

  const defaultReasoning =
    modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;

  const useReasoning = defaultReasoning
    ? !argValues.reason
    : !!argValues.reason;

  const { modelParams: llmModelParams } = resolveModelConfigWithEffort(
    paramsKey,
    useReasoning,
    effortOverride,
  );

  const explicitEndpoint: Endpoints | undefined =
    llmModelParams.endpoint || appConfig.ENDPOINT;

  const resolvedBatchSize = resolveModelParam(
    argValues.batchsize,
    llmModelParams.batchSize,
    appConfig.BATCH_SIZE,
  );

  // --stream only takes effect when batches are processed one-by-one.
  const batchSize = argValues.stream ? 1 : resolvedBatchSize;

  const options: LLMConfigurableProps = {
    ...llmModelParams,
    stripEmpty: modelConfig.metadata?.stripEmpty,
    markdownBrainRot: modelConfig.metadata?.markdownBrainRot,
    forceStream: modelConfig.metadata?.forceStream,
    batchSize,
    parallel: resolveModelParam(
      argValues.parallel,
      llmModelParams.parallel,
      appConfig.PARALLEL,
    ),
    rpm: resolveModelParam(undefined, llmModelParams.rpm, appConfig.RPM),
    maxFail: resolveModelParam(
      undefined,
      llmModelParams.maxFail,
      appConfig.MAX_FAIL ?? 5,
    ),
    retryDelay: resolveModelParam(
      undefined,
      llmModelParams.retryDelay,
      appConfig.RETRY_DELAY,
    ),
    apiKey: resolveApiKey(argValues.apikey, llmModelParams.apiKey),
    url: argValues.url || llmModelParams.url || appConfig.URL,
    allowH2: modelConfig.metadata?.allowH2 ?? llmModelParams.allowH2,
    model: argValues.model
      ? [true, argValues.model]
      : llmModelParams.model || [false, ""],
    chunkSize: 1,
    retryFailedFrom,
  };

  if (explicitEndpoint) {
    options.endpoint = explicitEndpoint;
  }

  try {
    const llm = await LLMJSONLBatcher.create(
      options,
      sourcePath,
      targetPath,
      undefined,
      effortOverride,
      argValues.force,
    );
    await llm.execute();
  } catch (err) {
    if (isNodeError(err) && err.code === "PROCESSING_ALREADY_COMPLETE") {
      process.exitCode = 0;
      if (err.cause instanceof Error) {
        log(err.cause.message);
      }
    } else {
      throw err;
    }
  }
  return 0;
}
