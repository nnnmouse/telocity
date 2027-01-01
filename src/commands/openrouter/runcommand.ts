import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { OpenRouterBatchStateRecord } from "../../libs/openrouter/index.ts";
import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  atomicWriteFile,
  blue,
  bold,
  createError,
  exitOne,
  formatAlignedList,
  generateHelpText,
  isEexistError,
  isEnoentError,
  isNodeError,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import {
  analyzeBatchResultsJsonl,
  COST_SCALE,
  fetchAllBatchResults,
  orderBatchResults,
  resolveOpenRouterApiKey,
  saveBatchState,
  serializeBatchResultsJsonl,
  submitBatch,
  validateOpenRouterBatchJson,
} from "../../libs/openrouter/index.ts";
import { CURRENT_STATE_VERSION } from "../../libs/types/index.ts";
import { renderBatchDetails, resolveBatchInput } from "./common.ts";

function deriveResultsTargetPath(sourcePath: string): string {
  const ext = path.extname(sourcePath);
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath, ext);
  return path.join(dir, `${base}_results.jsonl`);
}

function extractCustomIdsFromBatchJson(rawText: string): string[] | undefined {
  try {
    const parsed = JSON.parse(rawText) as { requests?: unknown };
    if (!Array.isArray(parsed?.requests)) return undefined;
    const ids: string[] = [];
    for (const item of parsed.requests) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>)["custom_id"] === "string"
      ) {
        ids.push((item as Record<string, unknown>)["custom_id"] as string);
      }
    }
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `telocity openrouter run <batch.json | batch_id> [target.jsonl]`
 *
 * Stateful OpenRouter Batch API runner:
 * - First run on an unsent `.json` file validates locally, submits to
 *   `POST /api/v1/batches`, and records the batch ID under `STATE_DIR`.
 * - Subsequent runs on the same file (or directly on a batch ID) check status
 *   and retrieve cursor-paginated results when ready, reordering rows into the
 *   source file's `custom_id` order and inserting synthetic error lines for any
 *   omitted IDs so `telocity batch retry` and `telocity batch merge` work cleanly.
 */
export default class OpenRouterBatchRunCommand implements Command {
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
      apikey: { type: "string", short: "k" },
      params: {
        type: "string",
        short: "p",
        default: appConfig.DEFAULT_MODEL,
        valueCompletion: "preset",
      },
      wait: { type: "boolean", short: "w", default: false },
      interval: { type: "string", short: "i" },
      resubmit: { type: "boolean", short: "R", default: false },
      force: { type: "boolean", short: "F", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof OpenRouterBatchRunCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.run,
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

    let pollIntervalMs = 60_000;
    if (argValues.interval !== undefined) {
      const parsedSec = Number(argValues.interval);
      if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
        throw createError(
          simpleTemplate(a.s.e.c.or.batchInvalidInterval, {
            Value: argValues.interval,
          }),
          { code: "OR_BATCH_INVALID_INTERVAL" },
        );
      }
      pollIntervalMs = Math.round(parsedSec * 1_000);
    }

    const resolved = await resolveBatchInput(sourceArg);

    if (resolved.kind === "id" && argValues.resubmit) {
      throw createError(a.s.e.c.or.batchResubmitRequiresFile, {
        code: "OR_BATCH_RESUBMIT_REQUIRES_FILE",
      });
    }

    const apiKey = resolveOpenRouterApiKey(argValues.apikey, argValues.params);

    const targetPath =
      positionals[1] ||
      (resolved.kind === "file"
        ? deriveResultsTargetPath(sourceArg)
        : (resolved.state?.targetPath ?? `${resolved.batchId}_results.jsonl`));

    let batchId: string;
    let stateRecord: OpenRouterBatchStateRecord | null = resolved.state;
    let expectedCustomIds: string[] | undefined;

    if (resolved.kind === "file") {
      expectedCustomIds = extractCustomIdsFromBatchJson(resolved.rawText);
    } else if (resolved.state?.sourcePath) {
      try {
        const origRaw = await readFile(resolved.state.sourcePath, "utf-8");
        expectedCustomIds = extractCustomIdsFromBatchJson(origRaw);
      } catch {
        // Original batch file moved or deleted; proceed in returned order.
      }
    }

    // --- Submit Path ---
    if (resolved.kind === "file" && (!stateRecord || argValues.resubmit)) {
      const validated = validateOpenRouterBatchJson(resolved.rawText);
      expectedCustomIds = validated.customIds;

      const submitted = await submitBatch(apiKey, resolved.rawText);
      batchId = submitted.id;

      stateRecord = {
        version: CURRENT_STATE_VERSION,
        batchId: submitted.id,
        fileHash: resolved.fileHash,
        sourcePath: resolved.filePath,
        targetPath: path.resolve(targetPath),
        endpoint: submitted.endpoint ?? validated.endpoint,
        model: submitted.model ?? validated.model,
        provider: submitted.provider ?? null,
        status: submitted.status,
        createdAt: submitted.created_at,
        expiresAt: submitted.expires_at ?? null,
        submittedAt: new Date().toISOString(),
        requestCount: submitted.request_counts?.total ?? validated.requestCount,
      };
      await saveBatchState(stateRecord);

      renderBatchDetails(submitted, {
        header: a.s.m.c.or.batchSubmittedHeader,
        sourcePath: sourceArg,
      });

      if (!argValues.wait) {
        log(
          simpleTemplate(a.s.m.c.or.batchRetrieveHint, {
            Source: sourceArg,
          }),
        );
        return 0;
      }
    } else {
      batchId =
        resolved.kind === "id" ? resolved.batchId : stateRecord!.batchId;
    }

    // --- Retrieve / Poll Path ---
    if (!argValues.force) {
      try {
        await stat(targetPath);
        throw createError(
          simpleTemplate(a.s.e.lllm.targetFileExists, {
            TargetPath: targetPath,
          }),
          { code: "TARGET_EXISTS" },
        );
      } catch (err) {
        if (!isEnoentError(err)) {
          throw err;
        }
      }
    }

    const controller = new AbortController();
    const onSigint = () => {
      log(red(a.s.m.c.or.batchPollInterrupted));
      controller.abort();
    };
    if (a.isInteractive && argValues.wait) {
      process.on("SIGINT", onSigint);
    }

    try {
      const outcome = await fetchAllBatchResults(apiKey, batchId, {
        wait: argValues.wait,
        pollIntervalMs,
        signal: controller.signal,
        onPollStatus: (meta) => {
          if (argValues.wait) {
            const counts = meta.request_counts
              ? ` (${meta.request_counts.completed}/${meta.request_counts.total}, ${meta.request_counts.failed} failed)`
              : "";
            log(
              yellow(
                simpleTemplate(a.s.m.c.or.batchPollingStatus, {
                  BatchId: meta.id,
                  Status: `${meta.status}${counts}`,
                }),
              ),
            );
          }
        },
        onPageFetched: (totalSoFar) => {
          if (a.isInteractive) {
            process.stdout.write(
              `\r\x1b[K${simpleTemplate(a.s.m.c.or.batchDownloadingProgress, {
                Count: String(totalSoFar),
              })}`,
            );
            a.hasActiveProgressLine = true;
          }
        },
      });

      if (outcome.kind === "in_progress") {
        if (stateRecord) {
          stateRecord = {
            ...stateRecord,
            status: outcome.batch.status,
            provider: outcome.batch.provider ?? stateRecord.provider,
            expiresAt: outcome.batch.expires_at ?? stateRecord.expiresAt,
          };
          await saveBatchState(stateRecord);
        }
        renderBatchDetails(outcome.batch, {
          header: a.s.m.c.or.batchInProgressHeader,
        });
        return 0;
      }

      if (outcome.kind === "terminal_no_results") {
        if (stateRecord) {
          stateRecord = {
            ...stateRecord,
            status: outcome.batch.status,
            provider: outcome.batch.provider ?? stateRecord.provider,
          };
          await saveBatchState(stateRecord);
        }
        renderBatchDetails(outcome.batch, {
          header: a.s.m.c.or.batchEndedNoResultsHeader,
        });
        exitOne();
        return 1;
      }

      const ordered = orderBatchResults(
        outcome.results,
        expectedCustomIds,
        outcome.batch?.status,
      );
      const jsonlOutput = serializeBatchResultsJsonl(ordered.rows);

      if (argValues.force) {
        await atomicWriteFile(targetPath, jsonlOutput);
      } else {
        try {
          await writeFile(targetPath, jsonlOutput, { flag: "wx" });
        } catch (err) {
          if (isEexistError(err)) {
            throw createError(
              simpleTemplate(a.s.e.lllm.targetFileExists, {
                TargetPath: targetPath,
              }),
              { code: "TARGET_EXISTS", cause: err },
            );
          }
          throw err;
        }
      }

      const finalStatus = outcome.batch?.status ?? "completed";
      if (stateRecord) {
        stateRecord = {
          ...stateRecord,
          status: finalStatus,
          provider: outcome.batch?.provider ?? stateRecord.provider,
          targetPath: path.resolve(targetPath),
          retrievedAt: new Date().toISOString(),
        };
        await saveBatchState(stateRecord);
      }

      const stats = analyzeBatchResultsJsonl(jsonlOutput);

      if (ordered.missingIds.length > 0) {
        log(
          yellow(
            simpleTemplate(a.s.m.c.or.batchMissingResultsWarning, {
              Count: String(ordered.missingIds.length),
            }),
          ),
        );
      }

      log("");
      log(bold(blue(`=== ${a.s.m.c.or.batchRetrievedHeader} ===`)));
      log("");

      const summaryRows: Array<{ key: string; description: string }> = [
        { key: a.s.m.c.or.batchId, description: batchId },
        { key: a.s.m.c.or.batchStatus, description: yellow(finalStatus) },
        { key: a.s.m.c.or.batchTargetFile, description: targetPath },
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
          description:
            stats.failedRequests > 0
              ? red(String(stats.failedRequests))
              : String(stats.failedRequests),
        },
      ];

      const costDollars =
        outcome.batch?.usage?.cost ??
        (stats.totalCost > 0 ? stats.totalCost / COST_SCALE : undefined);
      if (costDollars !== undefined && costDollars > 0) {
        summaryRows.push({
          key: a.s.m.c.or.totalCost,
          description: `$${costDollars.toFixed(6)}`,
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
    } catch (err) {
      if (isNodeError(err) && err.code === "ABORT_ERR") {
        exitOne();
        return 1;
      }
      throw err;
    } finally {
      if (a.isInteractive && argValues.wait) {
        process.off("SIGINT", onSigint);
      }
    }
  }
}
