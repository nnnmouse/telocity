import {
  blue,
  bold,
  formatAlignedList,
  log,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../core/index.ts";

interface OpenRouterBatchPromptDetails {
  cached_tokens?: number;
  cache_write_tokens?: number;
  audio_tokens?: number;
  video_tokens?: number;
}

interface OpenRouterBatchCompletionDetails {
  reasoning_tokens?: number;
  image_tokens?: number;
  audio_tokens?: number;
}

interface OpenRouterBatchCostDetails {
  upstream_inference_cost?: number;
  upstream_inference_prompt_cost?: number;
  upstream_inference_completions_cost?: number;
}

interface OpenRouterBatchUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  prompt_tokens_details?: OpenRouterBatchPromptDetails;
  completion_tokens_details?: OpenRouterBatchCompletionDetails;
  cost_details?: OpenRouterBatchCostDetails;
}

interface OpenRouterBatchChoice {
  index: number;
  finish_reason?: string | null;
  message?: {
    role?: string;
    content?: string | null;
  } | null;
}

interface OpenRouterBatchBody {
  id?: string;
  model?: string;
  provider?: string;
  usage?: OpenRouterBatchUsage;
  choices?: OpenRouterBatchChoice[];
  error?: {
    message?: string;
  };
  status?: string;
  stop_reason?: string;
  incomplete_details?: {
    reason?: string;
  };
}

interface OpenRouterBatchResponse {
  status_code?: number;
  body?: OpenRouterBatchBody;
}

interface OpenRouterBatchLine {
  custom_id?: string;
  response?: OpenRouterBatchResponse | null;
  error?: {
    code?: number | string;
    type?: string;
    error_type?: string;
    message?: string;
  } | null;
}

export interface OpenRouterBatchFailure {
  customId: string;
  status: number | string;
  errorMsg: string;
}

export interface OpenRouterBatchStatsSummary {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  totalCost: number; // Integer nano-dollars (scaled by COST_SCALE)
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  audioPromptTokens: number;
  videoPromptTokens: number;
  reasoningTokens: number;
  imageCompletionTokens: number;
  audioCompletionTokens: number;
  upstreamInferenceCost: number; // Integer nano-dollars
  upstreamInferencePromptCost: number; // Integer nano-dollars
  upstreamInferenceCompletionsCost: number; // Integer nano-dollars
  modelCounts: Record<string, number>;
  providerCounts: Record<string, number>;
  failedList: OpenRouterBatchFailure[];
}

// Scale multiplier (10^9) to store sub-cent prices as integer nano-dollars
export const COST_SCALE = 1_000_000_000;

function safeNum(val: unknown): number {
  return typeof val === "number" && !Number.isNaN(val) ? val : 0;
}

/**
 * Classifies every line of an OpenRouter results JSONL without network access
 * and aggregates token counts, nano-dollar costs, model/provider histograms,
 * and failure details.
 */
export function analyzeBatchResultsJsonl(
  content: string,
): OpenRouterBatchStatsSummary {
  const { a } = x;
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const stats: OpenRouterBatchStatsSummary = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    totalCost: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    audioPromptTokens: 0,
    videoPromptTokens: 0,
    reasoningTokens: 0,
    imageCompletionTokens: 0,
    audioCompletionTokens: 0,
    upstreamInferenceCost: 0,
    upstreamInferencePromptCost: 0,
    upstreamInferenceCompletionsCost: 0,
    modelCounts: {},
    providerCounts: {},
    failedList: [],
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    stats.totalRequests++;

    let parsed: OpenRouterBatchLine;
    try {
      parsed = JSON.parse(line) as OpenRouterBatchLine;
    } catch (err) {
      stats.failedRequests++;
      const errMsg = err instanceof Error ? err.message : String(err);
      stats.failedList.push({
        customId: `line-${i + 1}`,
        status: a.s.m.c.or.malformed,
        errorMsg: simpleTemplate(a.s.e.c.or.jsonParseFailed, {
          Error: errMsg,
        }),
      });
      continue;
    }

    const customId = parsed.custom_id || `line-${i + 1}`;
    const rootError = parsed.error;
    const response = parsed.response;

    if (rootError) {
      stats.failedRequests++;
      stats.failedList.push({
        customId,
        status:
          rootError.code ||
          rootError.type ||
          rootError.error_type ||
          a.s.m.c.or.notAvailable,
        errorMsg: rootError.message || JSON.stringify(rootError),
      });
      continue;
    }

    if (!response) {
      stats.failedRequests++;
      stats.failedList.push({
        customId,
        status: a.s.m.c.or.notAvailable,
        errorMsg: simpleTemplate(a.s.e.c.or.missingResponseField, {}),
      });
      continue;
    }

    const statusCode = response.status_code;
    if (statusCode !== 200) {
      stats.failedRequests++;
      let errMsg = simpleTemplate(a.s.m.c.or.unknownError, {});
      const body = response.body;
      if (body && typeof body === "object") {
        if (body.error) {
          errMsg = body.error.message || JSON.stringify(body.error);
        } else {
          errMsg = JSON.stringify(body);
        }
      }
      stats.failedList.push({
        customId,
        status: statusCode || a.s.m.c.or.notAvailable,
        errorMsg: errMsg,
      });
      continue;
    }

    const body = response.body || {};
    const bodyError = body.error;

    const firstChoice = body.choices?.[0];
    const finishReason = firstChoice?.finish_reason;

    const isIncomplete = body.status === "incomplete";
    const isBodyFailed = body.status === "failed";
    const incompleteReason = body.incomplete_details?.reason;
    const stopReason = body.stop_reason;

    const hasChoiceError =
      finishReason === "error" ||
      isBodyFailed ||
      stopReason === "schema_enforcement_failed";

    const hasLengthError =
      finishReason === "length" ||
      stopReason === "max_tokens" ||
      (isIncomplete &&
        (incompleteReason === "max_output_tokens" ||
          incompleteReason === "max_tokens"));

    const hasFilterError =
      finishReason === "content_filter" ||
      (isIncomplete && incompleteReason === "content_filter");

    const hasFailedOrCancelledError =
      isIncomplete &&
      (incompleteReason === "failed" || incompleteReason === "cancelled");

    if (
      bodyError ||
      hasChoiceError ||
      hasLengthError ||
      hasFilterError ||
      hasFailedOrCancelledError
    ) {
      stats.failedRequests++;
      let errMsg = simpleTemplate(a.s.m.c.or.unknownError, {});
      if (bodyError) {
        errMsg = bodyError.message || JSON.stringify(bodyError);
      } else if (stopReason === "schema_enforcement_failed") {
        errMsg = a.s.e.c.or.schemaEnforcementFailed;
      } else if (isBodyFailed) {
        errMsg = simpleTemplate(a.s.e.c.or.responseExecutionFailedOrCancelled, {
          Reason: "failed",
        });
      } else if (hasChoiceError) {
        errMsg = simpleTemplate(a.s.m.c.or.streamTerminatedError, {});
      } else if (hasLengthError) {
        errMsg = simpleTemplate(a.s.e.c.or.maxTokensReached, {});
      } else if (hasFilterError) {
        errMsg = simpleTemplate(a.s.e.c.or.contentFilterTriggered, {});
      } else if (hasFailedOrCancelledError) {
        errMsg = simpleTemplate(a.s.e.c.or.responseExecutionFailedOrCancelled, {
          Reason: incompleteReason ?? "unknown",
        });
      }
      stats.failedList.push({
        customId,
        status: statusCode || a.s.m.c.or.notAvailable,
        errorMsg: errMsg,
      });
      continue;
    }

    stats.successfulRequests++;

    const model = body.model;
    const provider = body.provider;

    if (model) {
      stats.modelCounts[model] = (stats.modelCounts[model] || 0) + 1;
    }
    if (provider) {
      stats.providerCounts[provider] =
        (stats.providerCounts[provider] || 0) + 1;
    }

    const usage = body.usage || {};
    stats.totalCost += Math.round(safeNum(usage.cost) * COST_SCALE);
    stats.totalPromptTokens += safeNum(usage.prompt_tokens);
    stats.totalCompletionTokens += safeNum(usage.completion_tokens);
    stats.totalTokens += safeNum(usage.total_tokens);

    const promptDetails = usage.prompt_tokens_details || {};
    stats.cachedTokens += safeNum(promptDetails.cached_tokens);
    stats.cacheWriteTokens += safeNum(promptDetails.cache_write_tokens);
    stats.audioPromptTokens += safeNum(promptDetails.audio_tokens);
    stats.videoPromptTokens += safeNum(promptDetails.video_tokens);

    const completionDetails = usage.completion_tokens_details || {};
    stats.reasoningTokens += safeNum(completionDetails.reasoning_tokens);
    stats.imageCompletionTokens += safeNum(completionDetails.image_tokens);
    stats.audioCompletionTokens += safeNum(completionDetails.audio_tokens);

    const costDetails = usage.cost_details || {};
    stats.upstreamInferenceCost += Math.round(
      safeNum(costDetails.upstream_inference_cost) * COST_SCALE,
    );
    stats.upstreamInferencePromptCost += Math.round(
      safeNum(costDetails.upstream_inference_prompt_cost) * COST_SCALE,
    );
    stats.upstreamInferenceCompletionsCost += Math.round(
      safeNum(costDetails.upstream_inference_completions_cost) * COST_SCALE,
    );
  }

  return stats;
}

export function renderBatchStatsReport(
  fileName: string,
  stats: OpenRouterBatchStatsSummary,
): void {
  const { a } = x;

  log("");
  log(
    bold(
      blue(
        simpleTemplate(a.s.m.c.or.batchStatsHeader, {
          FileName: fileName,
        }),
      ),
    ),
  );
  log("");

  const generalList = [
    {
      key: a.s.m.c.or.totalRequests,
      description: String(stats.totalRequests),
    },
    {
      key: a.s.m.c.or.successfulRequests,
      description: String(stats.successfulRequests),
    },
    {
      key: a.s.m.c.or.failedRequests,
      description: String(stats.failedRequests),
    },
  ];
  log(bold(yellow(`[${a.s.m.c.or.generalSection}]`)));
  log(
    formatAlignedList(generalList, {
      listIndentWidth: 2,
      firstColumnSeparator: ": ",
    }),
  );
  log("");

  const finalTotalCost = stats.totalCost / COST_SCALE;
  const finalUpstreamCost = stats.upstreamInferenceCost / COST_SCALE;
  const finalUpstreamPromptCost =
    stats.upstreamInferencePromptCost / COST_SCALE;
  const finalUpstreamCompletionsCost =
    stats.upstreamInferenceCompletionsCost / COST_SCALE;

  const totalCostStr = finalTotalCost.toFixed(6);
  const upstreamCostStr = finalUpstreamCost.toFixed(6);

  const costList = [];

  if (finalTotalCost !== finalUpstreamCost && finalTotalCost > 0) {
    costList.push({
      key: a.s.m.c.or.totalCost,
      description: `$${totalCostStr}`,
    });
  }

  if (finalUpstreamCost > 0) {
    costList.push({
      key: a.s.m.c.or.upstreamInferenceCost,
      description: `$${upstreamCostStr}`,
    });
  }
  if (finalUpstreamPromptCost > 0) {
    costList.push({
      key: a.s.m.c.or.upstreamPromptCost,
      description: `$${finalUpstreamPromptCost.toFixed(6)}`,
    });
  }
  if (finalUpstreamCompletionsCost > 0) {
    costList.push({
      key: a.s.m.c.or.upstreamCompletionCost,
      description: `$${finalUpstreamCompletionsCost.toFixed(6)}`,
    });
  }

  if (costList.length > 0) {
    log(bold(yellow(`[${a.s.m.c.or.costsSection}]`)));
    log(
      formatAlignedList(costList, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");
  }

  const tokensList = [];

  if (stats.totalPromptTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.totalPromptTokens,
      description: String(stats.totalPromptTokens),
    });
  }
  if (stats.totalCompletionTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.totalCompletionTokens,
      description: String(stats.totalCompletionTokens),
    });
  }
  if (stats.totalTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.totalTokens,
      description: String(stats.totalTokens),
    });
  }

  if (stats.cachedTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.cachedTokens,
      description: String(stats.cachedTokens),
    });
  }
  if (stats.cacheWriteTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.cacheWriteTokens,
      description: String(stats.cacheWriteTokens),
    });
  }
  if (stats.audioPromptTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.audioPromptTokens,
      description: String(stats.audioPromptTokens),
    });
  }
  if (stats.videoPromptTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.videoPromptTokens,
      description: String(stats.videoPromptTokens),
    });
  }

  if (stats.reasoningTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.reasoningTokens,
      description: String(stats.reasoningTokens),
    });
  }
  if (stats.imageCompletionTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.imageCompletionTokens,
      description: String(stats.imageCompletionTokens),
    });
  }
  if (stats.audioCompletionTokens > 0) {
    tokensList.push({
      key: a.s.m.c.or.audioCompletionTokens,
      description: String(stats.audioCompletionTokens),
    });
  }

  if (tokensList.length > 0) {
    log(bold(yellow(`[${a.s.m.c.or.tokensSection}]`)));
    log(
      formatAlignedList(tokensList, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");
  }

  if (Object.keys(stats.modelCounts).length > 0) {
    const modelsList = Object.entries(stats.modelCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([model, count]) => ({
        key: model,
        description: `${count} request(s)`,
      }));
    log(bold(yellow(`[${a.s.m.c.or.modelsSection}]`)));
    log(
      formatAlignedList(modelsList, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");
  }

  if (Object.keys(stats.providerCounts).length > 0) {
    const providersList = Object.entries(stats.providerCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([provider, count]) => ({
        key: provider,
        description: `${count} request(s)`,
      }));
    log(bold(yellow(`[${a.s.m.c.or.providersSection}]`)));
    log(
      formatAlignedList(providersList, {
        listIndentWidth: 2,
        firstColumnSeparator: ": ",
      }),
    );
    log("");
  }

  if (stats.failedList.length > 0) {
    log(bold(red(`[${a.s.m.c.or.failedSection}]`)));
    const formattedFailures = stats.failedList.map((fail) => ({
      key: fail.customId,
      description: `[Status: ${fail.status}] ${fail.errorMsg}`,
    }));
    log(
      formatAlignedList(formattedFailures, {
        listIndentWidth: 2,
        firstColumnSeparator: " -> ",
      }),
    );
    log("");
  }
}
