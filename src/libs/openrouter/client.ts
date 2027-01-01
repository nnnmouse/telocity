/**
 * HTTP client for OpenRouter's key-status and Batch API endpoints over
 * Telocity's `llmFetch` transport seam.
 *
 * Implements the pagination, `409`/`503 Retry-After` polling, transient cursor
 * retry, empty-page status inspection, and `400`/`413` inline fallback rules
 * specified in OpenRouter's Batch API documentation.
 */
import type {
  OpenRouterBatchDeleteResponse,
  OpenRouterBatchListResponse,
  OpenRouterBatchObject,
  OpenRouterBatchResultRow,
  OpenRouterBatchResultsPage,
  OpenRouterKeyInfoData,
  OpenRouterKeyInfoResponse,
  OpenRouterListFilterStatus,
} from "./types.ts";

import { createError, simpleTemplate, x } from "../core/index.ts";
import { llmFetch } from "../LLM/index.ts";
import { buildOpenRouterHeaders } from "./auth.ts";
import {
  OPENROUTER_API_BASE,
  OPENROUTER_FINAL_BATCH_STATUSES,
  OPENROUTER_LIST_FILTER_STATUSES,
} from "./types.ts";

export interface OpenRouterAPIError extends Error {
  code?: string;
  status?: number;
  retryAfter?: number;
}

export interface FetchBatchResultsOptions {
  wait?: boolean;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  acceptTimeoutMs?: number;
  pageLimit?: number;
  rateLimitDelayMs?: number;
  serverErrorDelayMs?: number;
  maxTransientRetries?: number;
  signal?: AbortSignal;
  onPollStatus?: (batch: OpenRouterBatchObject) => void;
  onPageFetched?: (totalRowsSoFar: number, pageRows: number) => void;
}

export type FetchBatchResultsOutcome =
  | { kind: "in_progress"; batch: OpenRouterBatchObject }
  | {
      kind: "ready";
      results: OpenRouterBatchResultRow[];
      batch?: OpenRouterBatchObject;
    }
  | { kind: "terminal_no_results"; batch: OpenRouterBatchObject };

export interface ListBatchesOptions {
  statuses?: OpenRouterListFilterStatus[];
  limit?: number;
  after?: string;
  createdAfter?: string;
  createdBefore?: string;
  fetchAll?: boolean;
  signal?: AbortSignal;
}

function parseRetryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers?.get("retry-after");
  if (!raw) return undefined;
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) {
    return num;
  }
  const asDate = Date.parse(raw);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, (asDate - Date.now()) / 1000);
  }
  return undefined;
}

async function cancelBodyQuietly(response: Response): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    /* ignore */
  }
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    if (!raw) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: string };
        message?: string;
      };
      if (parsed?.error?.message) return parsed.error.message;
      if (parsed?.message) return parsed.message;
    } catch {
      // Plain text error body
    }
    return raw;
  } catch {
    return `HTTP ${response.status}`;
  }
}

function makeApiError(
  message: string,
  status: number,
  code: string,
  retryAfter?: number,
): OpenRouterAPIError {
  const err = createError(message, { code }) as OpenRouterAPIError;
  err.status = status;
  if (retryAfter !== undefined) {
    err.retryAfter = retryAfter;
  }
  return err;
}

export function interruptibleSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(
      createError(x.a.s.e.lcli.processingAborted, {
        code: "ABORT_ERR",
        immediateExitCode: false,
      }),
    );
  }

  return new Promise((resolve, reject) => {
    // oxlint-disable-next-line prefer-const
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(
        createError(x.a.s.e.lcli.processingAborted, {
          code: "ABORT_ERR",
          immediateExitCode: false,
        }),
      );
    };

    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Fetches OpenRouter API key status, limits, and usage (`GET /api/v1/key`).
 */
export async function getKeyInfo(
  apiKey: string,
  timeoutMs = 10_000,
): Promise<OpenRouterKeyInfoData> {
  const { a } = x;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await llmFetch(`${OPENROUTER_API_BASE}/key`, {
      method: "GET",
      headers: buildOpenRouterHeaders(apiKey),
      signal: controller.signal,
    });
  } catch (err) {
    const isTimeout = controller.signal.aborted;
    let errMsg: string;
    if (isTimeout) {
      errMsg = simpleTemplate(a.s.e.c.or.requestTimedOut, {
        Seconds: Math.round(timeoutMs / 1000),
      });
    } else if (err instanceof Error) {
      errMsg = err.message;
    } else {
      errMsg = String(err);
    }

    throw createError(
      simpleTemplate(a.s.e.c.or.fetchFailed, {
        Status: isTimeout ? "Timeout" : "Error",
        Error: errMsg,
      }),
      { code: "FETCH_FAILED", cause: err },
    );
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw createError(
      simpleTemplate(a.s.e.c.or.fetchFailed, {
        Status: response.status.toString(),
        Error: errorText,
      }),
      { code: "FETCH_FAILED" },
    );
  }

  const result = (await response.json()) as Partial<OpenRouterKeyInfoResponse>;
  if (!result || !result.data) {
    throw createError(a.s.e.c.or.invalidResponse, {
      code: "INVALID_OPENROUTER_RESPONSE",
    });
  }

  return result.data;
}

/**
 * Submits a serialized OpenRouter Batch API JSON payload (`POST /api/v1/batches`).
 * Expects `202 Accepted` and disables transparent pre-response retries so a
 * non-idempotent submission is never silently duplicated.
 */
export async function submitBatch(
  apiKey: string,
  serializedJson: string,
  signal?: AbortSignal,
): Promise<OpenRouterBatchObject> {
  const { a } = x;
  let response: Response;
  try {
    response = await llmFetch(`${OPENROUTER_API_BASE}/batches`, {
      method: "POST",
      headers: buildOpenRouterHeaders(apiKey, {
        "Content-Type": "application/json",
      }),
      body: serializedJson,
      signal,
      disableTransparentRetry: true,
    });
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "submit",
        Status: "Error",
        Error: err instanceof Error ? err.message : String(err),
      }),
      { code: "OR_BATCH_SUBMIT_FAILED", cause: err },
    );
  }

  if (response.status !== 202) {
    const detail = await readErrorDetail(response);
    const retryAfter = parseRetryAfterSeconds(response);
    const code =
      response.status === 402
        ? "OR_BATCH_PAYMENT_REQUIRED"
        : response.status === 413
          ? "OR_BATCH_TOO_LARGE"
          : response.status === 429
            ? "OR_BATCH_RATE_LIMITED"
            : `OR_API_ERROR_${response.status}`;

    throw makeApiError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "submit",
        Status: String(response.status),
        Error: detail,
      }),
      response.status,
      code,
      retryAfter,
    );
  }

  const batch = (await response.json()) as Partial<OpenRouterBatchObject>;
  if (!batch || typeof batch.id !== "string" || batch.id.trim() === "") {
    throw createError(a.s.e.c.or.batchInvalidApiResponse, {
      code: "OR_BATCH_INVALID_RESPONSE",
    });
  }
  return batch as OpenRouterBatchObject;
}

/**
 * Retrieves batch metadata (and inline `results` when ready) via
 * `GET /api/v1/batches/{id}`.
 */
export async function getBatch(
  apiKey: string,
  batchId: string,
  signal?: AbortSignal,
): Promise<OpenRouterBatchObject> {
  const { a } = x;
  let response: Response;
  try {
    response = await llmFetch(
      `${OPENROUTER_API_BASE}/batches/${encodeURIComponent(batchId)}`,
      {
        method: "GET",
        headers: buildOpenRouterHeaders(apiKey),
        signal,
      },
    );
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "get",
        Status: "Error",
        Error: err instanceof Error ? err.message : String(err),
      }),
      { code: "OR_BATCH_GET_FAILED", cause: err },
    );
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response);
    const code =
      response.status === 402
        ? "OR_BATCH_PAYMENT_REQUIRED"
        : response.status === 404
          ? "OR_BATCH_NOT_FOUND"
          : response.status === 410
            ? "OR_BATCH_EXPIRED"
            : `OR_API_ERROR_${response.status}`;

    throw makeApiError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "get",
        Status: String(response.status),
        Error: detail,
      }),
      response.status,
      code,
      parseRetryAfterSeconds(response),
    );
  }

  const batch = (await response.json()) as Partial<OpenRouterBatchObject>;
  if (!batch || typeof batch.id !== "string") {
    throw createError(a.s.e.c.or.batchInvalidApiResponse, {
      code: "OR_BATCH_INVALID_RESPONSE",
    });
  }
  return batch as OpenRouterBatchObject;
}

/**
 * Fetches all normalized rows for a batch via cursor-paginated
 * `GET /api/v1/batches/{id}/results`, avoiding huge inline downloads on large
 * batches while falling back to `GET /api/v1/batches/{id}` when `/results`
 * returns `400` (e.g. speech/legacy Vertex) or `413` (oversized row > 4 MiB).
 */
export async function fetchAllBatchResults(
  apiKey: string,
  batchId: string,
  options: FetchBatchResultsOptions = {},
): Promise<FetchBatchResultsOutcome> {
  const { a } = x;
  const wait = options.wait ?? false;
  const pollIntervalMs = options.pollIntervalMs ?? 60_000;
  const pollTimeoutMs = options.pollTimeoutMs ?? 96 * 60 * 60 * 1_000;
  const acceptTimeoutMs = options.acceptTimeoutMs ?? 16 * 60 * 1_000;
  const pageLimit = Math.min(1000, Math.max(1, options.pageLimit ?? 500));
  const rateLimitDelayMs = options.rateLimitDelayMs ?? 30_000;
  const serverErrorDelayMs = options.serverErrorDelayMs ?? 5_000;
  const maxTransientRetries = options.maxTransientRetries ?? 5;

  const pollDeadline = Date.now() + pollTimeoutMs;
  const acceptDeadline = Date.now() + acceptTimeoutMs;

  let cursor: string | null = null;
  let transientRetries = 0;
  const allResults: OpenRouterBatchResultRow[] = [];

  while (true) {
    const params = new URLSearchParams({ limit: String(pageLimit) });
    if (cursor !== null) {
      params.set("cursor", cursor);
    }

    let response: Response;
    try {
      response = await llmFetch(
        `${OPENROUTER_API_BASE}/batches/${encodeURIComponent(batchId)}/results?${params.toString()}`,
        {
          method: "GET",
          headers: buildOpenRouterHeaders(apiKey),
          signal: options.signal,
        },
      );
    } catch (err) {
      if (options.signal?.aborted) {
        throw createError(a.s.e.lcli.processingAborted, {
          code: "ABORT_ERR",
          immediateExitCode: false,
          cause: err,
        });
      }
      throw createError(
        simpleTemplate(a.s.e.c.or.batchApiFailed, {
          Operation: "results",
          Status: "Error",
          Error: err instanceof Error ? err.message : String(err),
        }),
        { code: "OR_BATCH_RESULTS_FAILED", cause: err },
      );
    }

    const retryAfter = parseRetryAfterSeconds(response);

    // Just-accepted batch whose job row is not yet readable returns 503 + Retry-After.
    if (
      response.status === 503 &&
      retryAfter !== undefined &&
      Date.now() < acceptDeadline
    ) {
      await cancelBodyQuietly(response);
      if (!wait) {
        return {
          kind: "in_progress",
          batch: { id: batchId, status: "validating" },
        };
      }
      await interruptibleSleep(
        Math.max(1_000, retryAfter * 1_000),
        options.signal,
      );
      continue;
    }

    // Batch is still running, finalizing, or settling.
    if (response.status === 409) {
      await cancelBodyQuietly(response);
      const meta = await getBatch(apiKey, batchId, options.signal);
      options.onPollStatus?.(meta);

      if (!wait) {
        return { kind: "in_progress", batch: meta };
      }
      if (Date.now() >= pollDeadline) {
        throw makeApiError(
          simpleTemplate(a.s.e.c.or.batchPollTimedOut, { BatchId: batchId }),
          409,
          "OR_BATCH_POLL_TIMEOUT",
        );
      }
      await interruptibleSleep(pollIntervalMs, options.signal);
      continue;
    }

    // Single row exceeds 4 MiB page budget (413), or unsupported batch type for
    // `/results` (400 on first page, e.g. `/v1/audio/speech` or legacy Vertex).
    if (
      response.status === 413 ||
      (response.status === 400 && cursor === null)
    ) {
      const detail = await readErrorDetail(response);
      let meta: OpenRouterBatchObject;
      try {
        meta = await getBatch(apiKey, batchId, options.signal);
      } catch {
        throw makeApiError(
          simpleTemplate(a.s.e.c.or.batchApiFailed, {
            Operation: "results",
            Status: String(response.status),
            Error: detail,
          }),
          response.status,
          `OR_API_ERROR_${response.status}`,
        );
      }

      if (Array.isArray(meta.results)) {
        return { kind: "ready", results: meta.results, batch: meta };
      }
      if (!OPENROUTER_FINAL_BATCH_STATUSES.has(meta.status)) {
        options.onPollStatus?.(meta);
        if (!wait) {
          return { kind: "in_progress", batch: meta };
        }
        if (Date.now() >= pollDeadline) {
          throw makeApiError(
            simpleTemplate(a.s.e.c.or.batchPollTimedOut, { BatchId: batchId }),
            409,
            "OR_BATCH_POLL_TIMEOUT",
          );
        }
        await interruptibleSleep(pollIntervalMs, options.signal);
        continue;
      }
      return { kind: "terminal_no_results", batch: meta };
    }

    // Retry-safe transient backoff preserving the exact same cursor.
    if (
      (response.status === 429 || response.status >= 500) &&
      transientRetries < maxTransientRetries
    ) {
      await cancelBodyQuietly(response);
      transientRetries += 1;
      const delayMs =
        retryAfter !== undefined && retryAfter > 0
          ? retryAfter * 1_000
          : response.status === 429
            ? rateLimitDelayMs
            : serverErrorDelayMs;
      await interruptibleSleep(delayMs, options.signal);
      continue;
    }

    if (!response.ok) {
      const detail = await readErrorDetail(response);
      const code =
        response.status === 402
          ? "OR_BATCH_PAYMENT_REQUIRED"
          : response.status === 404
            ? "OR_BATCH_NOT_FOUND"
            : response.status === 410
              ? "OR_BATCH_EXPIRED"
              : `OR_API_ERROR_${response.status}`;

      throw makeApiError(
        simpleTemplate(a.s.e.c.or.batchApiFailed, {
          Operation: "results",
          Status: String(response.status),
          Error: detail,
        }),
        response.status,
        code,
        retryAfter,
      );
    }

    transientRetries = 0;
    const page = (await response.json()) as Partial<OpenRouterBatchResultsPage>;
    const rows = Array.isArray(page.data) ? page.data : [];
    const hasMore = Boolean(page.has_more);
    const nextCursor =
      typeof page.next_cursor === "string" ? page.next_cursor : null;

    // Empty first page can mean failed, expired, or cancelled with no output.
    if (cursor === null && rows.length === 0 && !hasMore) {
      const meta = await getBatch(apiKey, batchId, options.signal);
      if (meta.status === "completed") {
        return { kind: "ready", results: [], batch: meta };
      }
      return { kind: "terminal_no_results", batch: meta };
    }

    allResults.push(...rows);
    options.onPageFetched?.(allResults.length, rows.length);

    if (!hasMore || nextCursor === null) {
      return { kind: "ready", results: allResults };
    }

    cursor = nextCursor;
  }
}

/**
 * Lists batches newest-first (`GET /api/v1/batches`). List items always return
 * metadata only with `results: null`.
 */
export async function listBatches(
  apiKey: string,
  options: ListBatchesOptions = {},
): Promise<OpenRouterBatchListResponse> {
  const { a } = x;
  const validStatusSet: ReadonlySet<string> = new Set(
    OPENROUTER_LIST_FILTER_STATUSES,
  );
  if (options.statuses) {
    for (const s of options.statuses) {
      if (!validStatusSet.has(s)) {
        throw createError(
          simpleTemplate(a.s.e.c.or.batchInvalidStatusFilter, {
            Status: s,
            Valid: OPENROUTER_LIST_FILTER_STATUSES.join(", "),
          }),
          { code: "OR_BATCH_INVALID_STATUS_FILTER" },
        );
      }
    }
  }

  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidLimit, { Limit: String(limit) }),
      { code: "OR_BATCH_INVALID_LIMIT" },
    );
  }

  const fetchOnePage = async (
    afterCursor?: string,
  ): Promise<OpenRouterBatchListResponse> => {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    if (afterCursor) params.set("after", afterCursor);
    if (options.createdAfter) params.set("created_after", options.createdAfter);
    if (options.createdBefore) {
      params.set("created_before", options.createdBefore);
    }
    if (options.statuses) {
      for (const status of options.statuses) {
        params.append("status", status);
      }
    }

    let response: Response;
    try {
      response = await llmFetch(
        `${OPENROUTER_API_BASE}/batches?${params.toString()}`,
        {
          method: "GET",
          headers: buildOpenRouterHeaders(apiKey),
          signal: options.signal,
        },
      );
    } catch (err) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchApiFailed, {
          Operation: "list",
          Status: "Error",
          Error: err instanceof Error ? err.message : String(err),
        }),
        { code: "OR_BATCH_LIST_FAILED", cause: err },
      );
    }

    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw makeApiError(
        simpleTemplate(a.s.e.c.or.batchApiFailed, {
          Operation: "list",
          Status: String(response.status),
          Error: detail,
        }),
        response.status,
        `OR_API_ERROR_${response.status}`,
        parseRetryAfterSeconds(response),
      );
    }

    const parsed =
      (await response.json()) as Partial<OpenRouterBatchListResponse>;
    return {
      object: parsed.object ?? "list",
      data: Array.isArray(parsed.data) ? parsed.data : [],
      first_id: parsed.first_id ?? null,
      last_id: parsed.last_id ?? null,
      has_more: Boolean(parsed.has_more),
    };
  };

  const firstPage = await fetchOnePage(options.after);
  if (!options.fetchAll || !firstPage.has_more || !firstPage.last_id) {
    return firstPage;
  }

  const combined = [...firstPage.data];
  let cursor: string | null = firstPage.last_id;
  let lastPage = firstPage;

  while (lastPage.has_more && cursor) {
    lastPage = await fetchOnePage(cursor);
    combined.push(...lastPage.data);
    cursor = lastPage.last_id ?? null;
  }

  return {
    object: "list",
    data: combined,
    first_id: combined[0]?.id ?? null,
    last_id: combined[combined.length - 1]?.id ?? null,
    has_more: false,
  };
}

/**
 * Requests cancellation of a running batch (`POST /api/v1/batches/{id}/cancel`).
 * Sends no request body per OpenRouter's API specification.
 */
export async function cancelBatch(
  apiKey: string,
  batchId: string,
  signal?: AbortSignal,
): Promise<OpenRouterBatchObject> {
  const { a } = x;
  let response: Response;
  try {
    response = await llmFetch(
      `${OPENROUTER_API_BASE}/batches/${encodeURIComponent(batchId)}/cancel`,
      {
        method: "POST",
        headers: buildOpenRouterHeaders(apiKey),
        signal,
      },
    );
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "cancel",
        Status: "Error",
        Error: err instanceof Error ? err.message : String(err),
      }),
      { code: "OR_BATCH_CANCEL_FAILED", cause: err },
    );
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response);
    throw makeApiError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "cancel",
        Status: String(response.status),
        Error: detail,
      }),
      response.status,
      `OR_API_ERROR_${response.status}`,
      parseRetryAfterSeconds(response),
    );
  }

  const batch = (await response.json()) as Partial<OpenRouterBatchObject>;
  if (!batch || typeof batch.id !== "string") {
    throw createError(a.s.e.c.or.batchInvalidApiResponse, {
      code: "OR_BATCH_INVALID_RESPONSE",
    });
  }
  return batch as OpenRouterBatchObject;
}

/**
 * Deletes a finished batch and its stored artifacts (`DELETE /api/v1/batches/{id}`).
 */
export async function deleteBatch(
  apiKey: string,
  batchId: string,
  signal?: AbortSignal,
): Promise<OpenRouterBatchDeleteResponse> {
  const { a } = x;
  let response: Response;
  try {
    response = await llmFetch(
      `${OPENROUTER_API_BASE}/batches/${encodeURIComponent(batchId)}`,
      {
        method: "DELETE",
        headers: buildOpenRouterHeaders(apiKey),
        signal,
      },
    );
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "delete",
        Status: "Error",
        Error: err instanceof Error ? err.message : String(err),
      }),
      { code: "OR_BATCH_DELETE_FAILED", cause: err },
    );
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response);
    throw makeApiError(
      simpleTemplate(a.s.e.c.or.batchApiFailed, {
        Operation: "delete",
        Status: String(response.status),
        Error: detail,
      }),
      response.status,
      `OR_API_ERROR_${response.status}`,
      parseRetryAfterSeconds(response),
    );
  }

  const result =
    (await response.json()) as Partial<OpenRouterBatchDeleteResponse>;
  if (!result || typeof result.id !== "string" || !result.deletion) {
    throw createError(a.s.e.c.or.batchInvalidApiResponse, {
      code: "OR_BATCH_INVALID_RESPONSE",
    });
  }
  return result as OpenRouterBatchDeleteResponse;
}
