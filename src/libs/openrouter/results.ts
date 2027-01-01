/**
 * Orders OpenRouter batch result rows back into input `custom_id` order and
 * serializes them as Telocity-compatible JSONL.
 *
 * OpenRouter returns batch results out of order and may omit unrun requests
 * entirely on `expired` or `cancelled` batches. Writing synthetic error lines
 * at missing positions preserves exact chunk order so `telocity br -R` retries
 * every unrun request and `telocity mg -F` merges them back in-place.
 */
import type { OpenRouterBatchResultRow } from "./types.ts";

export interface OrderedBatchResults {
  rows: OpenRouterBatchResultRow[];
  missingIds: string[];
  extraIds: string[];
}

export function orderBatchResults(
  rows: readonly OpenRouterBatchResultRow[],
  expectedCustomIds?: readonly string[],
  batchStatus?: string,
): OrderedBatchResults {
  if (!expectedCustomIds || expectedCustomIds.length === 0) {
    return {
      rows: [...rows],
      missingIds: [],
      extraIds: [],
    };
  }

  const byId = new Map<string, OpenRouterBatchResultRow>();
  for (const row of rows) {
    if (row && typeof row.custom_id === "string") {
      byId.set(row.custom_id, row);
    }
  }

  const ordered: OpenRouterBatchResultRow[] = [];
  const missingIds: string[] = [];
  const consumed = new Set<string>();

  for (const expectedId of expectedCustomIds) {
    const matched = byId.get(expectedId);
    if (matched) {
      ordered.push(matched);
      consumed.add(expectedId);
    } else {
      missingIds.push(expectedId);
      ordered.push({
        custom_id: expectedId,
        response: null,
        error: {
          type: "batch_missing_result",
          message: batchStatus
            ? `No result returned by OpenRouter (batch ended as ${batchStatus})`
            : "No result returned by OpenRouter",
        },
      });
    }
  }

  const extraIds: string[] = [];
  for (const row of rows) {
    if (!row || typeof row.custom_id !== "string") continue;
    if (!consumed.has(row.custom_id)) {
      ordered.push(row);
      extraIds.push(row.custom_id);
      consumed.add(row.custom_id);
    }
  }

  return { rows: ordered, missingIds, extraIds };
}

export function serializeBatchResultsJsonl(
  rows: readonly OpenRouterBatchResultRow[],
): string {
  if (rows.length === 0) return "";
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}
