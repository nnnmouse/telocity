import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import * as llmNetwork from "../../src/libs/LLM/LLMNetwork.ts";
import {
  cancelBatch,
  deleteBatch,
  fetchAllBatchResults,
  listBatches,
  submitBatch,
} from "../../src/libs/openrouter/index.ts";
import { initTest, setupLlmFetchMock } from "../testutils.ts";

function makeResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const lowered = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lowered[name.toLowerCase()] ?? null,
    },
    text: () =>
      Promise.resolve(
        typeof payload === "string" ? payload : JSON.stringify(payload),
      ),
    json: () => Promise.resolve(payload),
    body: null,
  } as unknown as Response;
}

describe("OpenRouter Batch API client", () => {
  beforeAll(async () => {
    await initTest();
    setupLlmFetchMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  test("submitBatch sends POST /batches with disableTransparentRetry and expects 202", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    fetchSpy.mockResolvedValueOnce(
      makeResponse(
        {
          id: "batch-123",
          status: "validating",
          endpoint: "/v1/responses",
          model: "openai/gpt-5",
        },
        202,
      ),
    );

    const body =
      '{"endpoint":"/v1/responses","model":"openai/gpt-5","requests":[]}';
    const res = await submitBatch("sk-test", body);
    expect(res.id).toBe("batch-123");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/batches",
      expect.objectContaining({
        method: "POST",
        body,
        disableTransparentRetry: true,
      }),
    );

    fetchSpy.mockResolvedValueOnce(
      makeResponse({ error: { message: "Insufficient credits" } }, 402),
    );
    await expect(submitBatch("sk-test", body)).rejects.toMatchObject({
      code: "OR_BATCH_PAYMENT_REQUIRED",
      status: 402,
    });

    fetchSpy.mockResolvedValueOnce(
      makeResponse({ error: { message: "Too many requests in batch" } }, 413),
    );
    await expect(submitBatch("sk-test", body)).rejects.toMatchObject({
      code: "OR_BATCH_TOO_LARGE",
      status: 413,
    });
  });

  test("fetchAllBatchResults paginates while has_more is true even when data.length < limit", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    fetchSpy
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [
            {
              custom_id: "r1",
              response: { status_code: 200, body: {} },
              error: null,
            },
          ],
          has_more: true,
          next_cursor: "cur-1",
        }),
      )
      // Transient 429 on page 2 MUST retry with the exact same cursor.
      .mockResolvedValueOnce(
        makeResponse({ error: { message: "Rate limited" } }, 429),
      )
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [
            {
              custom_id: "r2",
              response: { status_code: 200, body: {} },
              error: null,
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );

    const outcome = await fetchAllBatchResults("sk-test", "batch-1", {
      pageLimit: 500,
      rateLimitDelayMs: 1,
    });

    expect(outcome.kind).toBe("ready");
    if (outcome.kind === "ready") {
      expect(outcome.results.map((r) => r.custom_id)).toEqual(["r1", "r2"]);
    }
    expect(fetchSpy.mock.calls[1]![0]).toContain("cursor=cur-1");
    expect(fetchSpy.mock.calls[2]![0]).toContain("cursor=cur-1");
  });

  test("fetchAllBatchResults handles 409 in-progress (one-shot and --wait polling)", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);

    // One-shot: 409 -> fetches GET /batches/{id} and returns in_progress.
    fetchSpy
      .mockResolvedValueOnce(
        makeResponse({ error: { message: "Not ready" } }, 409),
      )
      .mockResolvedValueOnce(
        makeResponse({
          id: "batch-run",
          status: "in_progress",
          request_counts: { total: 10, completed: 4, failed: 0 },
        }),
      );

    const oneShot = await fetchAllBatchResults("sk-test", "batch-run", {
      wait: false,
    });
    expect(oneShot.kind).toBe("in_progress");
    if (oneShot.kind === "in_progress") {
      expect(oneShot.batch.status).toBe("in_progress");
    }

    // Polling: 409 -> meta -> wait -> 200 ready.
    const seenStatuses: string[] = [];
    fetchSpy
      .mockResolvedValueOnce(makeResponse({}, 409))
      .mockResolvedValueOnce(
        makeResponse({ id: "batch-run", status: "finalizing" }),
      )
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [
            {
              custom_id: "r1",
              response: { status_code: 200, body: {} },
              error: null,
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );

    const waited = await fetchAllBatchResults("sk-test", "batch-run", {
      wait: true,
      pollIntervalMs: 1,
      onPollStatus: (b) => seenStatuses.push(b.status),
    });
    expect(waited.kind).toBe("ready");
    expect(seenStatuses).toEqual(["finalizing"]);
  });

  test("fetchAllBatchResults handles 503 Retry-After, empty first page, and 413/400 inline fallback", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);

    // 503 with Retry-After in non-wait mode returns validating immediately.
    fetchSpy.mockResolvedValueOnce(
      makeResponse({}, 503, { "Retry-After": "3" }),
    );
    const justAccepted = await fetchAllBatchResults("sk-test", "batch-new", {
      wait: false,
    });
    expect(justAccepted.kind).toBe("in_progress");

    // Empty first 200 page checks GET /batches/{id} and reports terminal failure.
    fetchSpy
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [],
          has_more: false,
          next_cursor: null,
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({
          id: "batch-fail",
          status: "failed",
          error: { message: "Validation failed for review-2" },
        }),
      );
    const failedOutcome = await fetchAllBatchResults("sk-test", "batch-fail");
    expect(failedOutcome.kind).toBe("terminal_no_results");
    if (failedOutcome.kind === "terminal_no_results") {
      expect(failedOutcome.batch.error?.message).toContain("review-2");
    }

    // 413 (oversized row > 4 MiB) falls back to inline GET /batches/{id}.
    fetchSpy
      .mockResolvedValueOnce(
        makeResponse({ error: { message: "Row > 4 MiB" } }, 413),
      )
      .mockResolvedValueOnce(
        makeResponse({
          id: "batch-big",
          status: "completed",
          results: [
            {
              custom_id: "huge-1",
              response: { status_code: 200, body: {} },
              error: null,
            },
          ],
        }),
      );
    const fallbackOutcome = await fetchAllBatchResults("sk-test", "batch-big");
    expect(fallbackOutcome.kind).toBe("ready");
    if (fallbackOutcome.kind === "ready") {
      expect(fallbackOutcome.results).toHaveLength(1);
      expect(fallbackOutcome.results[0]!.custom_id).toBe("huge-1");
    }

    // 410 Gone reports expired artifact cleanly.
    fetchSpy.mockResolvedValueOnce(
      makeResponse({ error: { message: "Artifact expired" } }, 410),
    );
    await expect(
      fetchAllBatchResults("sk-test", "batch-old"),
    ).rejects.toMatchObject({
      code: "OR_BATCH_EXPIRED",
      status: 410,
    });
  });

  test("listBatches paginates with after/last_id and rejects finalizing status filter", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    fetchSpy
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [{ id: "batch-2", status: "in_progress" }],
          first_id: "batch-2",
          last_id: "batch-2",
          has_more: true,
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({
          object: "list",
          data: [{ id: "batch-1", status: "validating" }],
          first_id: "batch-1",
          last_id: "batch-1",
          has_more: false,
        }),
      );

    const listed = await listBatches("sk-test", {
      statuses: ["validating", "in_progress"],
      limit: 1,
      fetchAll: true,
    });
    expect(listed.data.map((b) => b.id)).toEqual(["batch-2", "batch-1"]);
    expect(fetchSpy.mock.calls[0]![0]).toContain(
      "status=validating&status=in_progress",
    );
    expect(fetchSpy.mock.calls[1]![0]).toContain("after=batch-2");

    await expect(
      listBatches("sk-test", {
        statuses: ["finalizing" as unknown as "validating"],
      }),
    ).rejects.toMatchObject({ code: "OR_BATCH_INVALID_STATUS_FILTER" });
  });

  test("cancelBatch sends POST without body and deleteBatch sends DELETE", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    fetchSpy.mockResolvedValueOnce(
      makeResponse({ id: "batch-c", status: "in_progress" }),
    );

    const cancelled = await cancelBatch("sk-test", "batch-c");
    expect(cancelled.id).toBe("batch-c");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/batches/batch-c/cancel",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchSpy.mock.calls[0]![1].body).toBeUndefined();

    fetchSpy.mockResolvedValueOnce(
      makeResponse({
        id: "batch-c",
        object: "batch",
        deletion: {
          openrouter: "deleted",
          upstream: { provider: "Anthropic", status: "deleted" },
        },
      }),
    );
    const deleted = await deleteBatch("sk-test", "batch-c");
    expect(deleted.deletion.openrouter).toBe("deleted");
    expect(deleted.deletion.upstream?.status).toBe("deleted");
  });
});
