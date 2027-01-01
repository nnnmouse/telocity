import type { OpenRouterBatchEndpoint } from "../types/index.ts";

export const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";

/**
 * OpenRouter caps each batch request body at 200 MB. Using SI 200,000,000 bytes
 * keeps converted payloads safely under both decimal and binary interpretations.
 */
export const OPENROUTER_MAX_BATCH_BYTES = 200_000_000;

export const OPENROUTER_FINAL_BATCH_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "expired",
  "cancelled",
]);

/**
 * Status values accepted by `GET /api/v1/batches?status=...`. OpenRouter
 * explicitly rejects `finalizing` and `cancelling` as list filter parameters.
 */
export const OPENROUTER_LIST_FILTER_STATUSES = [
  "validating",
  "in_progress",
  "completed",
  "failed",
  "expired",
  "cancelled",
] as const;

export type OpenRouterListFilterStatus =
  (typeof OPENROUTER_LIST_FILTER_STATUSES)[number];

export interface OpenRouterBatchProviderConfig {
  only?: string[];
  allow_fallbacks?: boolean;
}

export interface OpenRouterBatchRequestItem {
  custom_id: string;
  body: Record<string, unknown>;
}

export interface OpenRouterBatchSubmitPayload {
  endpoint: OpenRouterBatchEndpoint;
  model: string;
  provider?: OpenRouterBatchProviderConfig;
  completion_window?: "24h";
  callback_url?: string;
  requests: OpenRouterBatchRequestItem[];
}

export interface OpenRouterBatchRequestCounts {
  total: number;
  completed: number;
  failed: number;
}

export interface OpenRouterBatchUsageSummary {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  is_byok?: boolean;
}

export interface OpenRouterBatchResultError {
  type?: string;
  error_type?: string;
  code?: number | string;
  message?: string;
  param?: string;
}

export interface OpenRouterBatchResultResponse {
  status_code: number;
  request_id?: string | null;
  body: Record<string, unknown>;
}

export interface OpenRouterBatchResultRow {
  id?: string;
  custom_id: string;
  response: OpenRouterBatchResultResponse | null;
  error: OpenRouterBatchResultError | null;
}

export interface OpenRouterBatchObject {
  id: string;
  object?: string;
  endpoint?: string;
  model?: string;
  completion_window?: string;
  status: string;
  created_at?: number;
  finalized_at?: number | null;
  provider?: string | null;
  expires_at?: number | null;
  request_counts?: OpenRouterBatchRequestCounts;
  usage?: OpenRouterBatchUsageSummary | null;
  results?: OpenRouterBatchResultRow[] | null;
  error?: {
    message?: string;
    code?: string | number;
    type?: string;
  } | null;
  output?: {
    uri?: string;
  } | null;
}

export interface OpenRouterBatchResultsPage {
  object?: string;
  data: OpenRouterBatchResultRow[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface OpenRouterBatchListResponse {
  object?: string;
  data: OpenRouterBatchObject[];
  first_id?: string | null;
  last_id?: string | null;
  has_more: boolean;
}

export interface OpenRouterBatchDeleteResponse {
  id: string;
  object?: string;
  deletion: {
    openrouter: string;
    upstream?: {
      provider: string;
      status: string;
    };
  };
}

export interface OpenRouterKeyInfoData {
  label?: string;
  limit: number | null;
  limit_reset: string | null;
  limit_remaining: number | null;
  include_byok_in_limit: boolean;
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  byok_usage: number;
  byok_usage_daily: number;
  byok_usage_weekly: number;
  byok_usage_monthly: number;
  is_free_tier: boolean;
}

export interface OpenRouterKeyInfoResponse {
  data: OpenRouterKeyInfoData;
}

/**
 * Local submission ledger stored under `STATE_DIR/openrouter/batches/<sha256>.json`.
 * Keyed by the SHA-256 of the submitted batch JSON bytes so re-running
 * `telocity or br <batch.json>` finds the live batch ID even if the file moved.
 */
export interface OpenRouterBatchStateRecord {
  version: number;
  batchId: string;
  fileHash: string;
  sourcePath: string;
  targetPath?: string;
  endpoint: string;
  model: string;
  provider?: string | null;
  status: string;
  createdAt?: number;
  expiresAt?: number | null;
  submittedAt: string;
  retrievedAt?: string;
  requestCount: number;
}
