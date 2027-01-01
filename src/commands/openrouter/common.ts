import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type {
  OpenRouterBatchObject,
  OpenRouterBatchStateRecord,
} from "../../libs/openrouter/index.ts";

import {
  blue,
  bold,
  createError,
  formatAlignedList,
  isEnoentError,
  log,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import {
  findBatchStateById,
  hashBatchContent,
  isBatchIdCandidate,
  loadBatchStateByHash,
  OPENROUTER_MAX_BATCH_BYTES,
} from "../../libs/openrouter/index.ts";

export type ResolvedBatchInput =
  | {
      kind: "file";
      filePath: string;
      rawText: string;
      fileHash: string;
      state: OpenRouterBatchStateRecord | null;
    }
  | {
      kind: "id";
      batchId: string;
      state: OpenRouterBatchStateRecord | null;
    };

export function formatUnixTimestamp(unixSec?: number | null): string {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec)) {
    return x.a.s.m.c.or.notAvailable;
  }
  return new Date(unixSec * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
}

/**
 * Resolves a CLI target that may be either a local batch `.json` file or a raw
 * OpenRouter batch ID (`batch_...` / `batch-...`). Existing files always win.
 */
export async function resolveBatchInput(
  input: string,
): Promise<ResolvedBatchInput> {
  const { a } = x;
  try {
    const fileStats = await stat(input);
    if (fileStats.size > OPENROUTER_MAX_BATCH_BYTES) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchPayloadTooLarge, {
          SizeMB: (fileStats.size / 1_000_000).toFixed(2),
        }),
        { code: "OR_BATCH_TOO_LARGE" },
      );
    }
    const rawBuffer = await readFile(input);
    const rawText = rawBuffer.toString("utf-8");
    const fileHash = hashBatchContent(rawBuffer);
    const state = await loadBatchStateByHash(fileHash);
    return {
      kind: "file",
      filePath: path.resolve(input),
      rawText,
      fileHash,
      state,
    };
  } catch (err) {
    if (!isEnoentError(err)) {
      throw err;
    }
    if (isBatchIdCandidate(input)) {
      const batchId = input.trim();
      const state = await findBatchStateById(batchId);
      return {
        kind: "id",
        batchId,
        state,
      };
    }
    throw createError(
      simpleTemplate(a.s.e.lllm.fileNotFound, { FilePath: input }),
      { code: "ENOENT", cause: err },
    );
  }
}

export function renderBatchDetails(
  batch: OpenRouterBatchObject,
  extra?: {
    header?: string;
    sourcePath?: string;
    targetPath?: string;
  },
): void {
  const { a } = x;
  if (extra?.header) {
    log("");
    log(bold(blue(`=== ${extra.header} ===`)));
    log("");
  }

  const rows: Array<{ key: string; description: string }> = [
    { key: a.s.m.c.or.batchId, description: batch.id },
    {
      key: a.s.m.c.or.batchStatus,
      description:
        batch.status === "failed" ||
        batch.status === "expired" ||
        batch.status === "cancelled"
          ? red(batch.status)
          : yellow(batch.status),
    },
  ];

  if (batch.model) {
    rows.push({ key: a.s.m.c.or.batchModel, description: batch.model });
  }
  if (batch.endpoint) {
    rows.push({ key: a.s.m.c.or.batchEndpoint, description: batch.endpoint });
  }
  if (batch.provider) {
    rows.push({ key: a.s.m.c.or.batchProvider, description: batch.provider });
  }
  if (batch.request_counts) {
    const c = batch.request_counts;
    rows.push({
      key: a.s.m.c.or.batchRequests,
      description: `${c.completed} completed, ${c.failed} failed / ${c.total} total`,
    });
  }
  if (batch.created_at !== undefined) {
    rows.push({
      key: a.s.m.c.or.batchCreatedAt,
      description: formatUnixTimestamp(batch.created_at),
    });
  }
  if (batch.expires_at !== undefined) {
    rows.push({
      key: a.s.m.c.or.batchExpiresAt,
      description: formatUnixTimestamp(batch.expires_at),
    });
  }
  if (batch.usage && typeof batch.usage.cost === "number") {
    rows.push({
      key: a.s.m.c.or.totalCost,
      description: `$${batch.usage.cost.toFixed(6)}`,
    });
  }
  if (extra?.sourcePath) {
    rows.push({
      key: a.s.m.c.or.batchSourceFile,
      description: extra.sourcePath,
    });
  }
  if (extra?.targetPath) {
    rows.push({
      key: a.s.m.c.or.batchTargetFile,
      description: extra.targetPath,
    });
  }
  if (batch.error?.message) {
    rows.push({
      key: a.s.m.c.or.batchError,
      description: red(batch.error.message),
    });
  }

  log(
    formatAlignedList(rows, {
      listIndentWidth: 2,
      firstColumnSeparator: ": ",
    }),
  );
  log("");
}
