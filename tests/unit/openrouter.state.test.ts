import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { OpenRouterJSONLStrategy } from "../../src/libs/LLM/index.ts";
import {
  findBatchStateById,
  hashBatchContent,
  isBatchIdCandidate,
  listLocalBatchStates,
  loadBatchStateByHash,
  orderBatchResults,
  removeBatchState,
  saveBatchState,
  serializeBatchResultsJsonl,
} from "../../src/libs/openrouter/index.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

describe("OpenRouter batch state & result ordering", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("reorders out-of-order rows into input custom_id order and fills missing IDs with retryable error lines", () => {
    const returned = [
      {
        custom_id: "request-3",
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { role: "assistant", content: "three" } }],
          },
        },
        error: null,
      },
      {
        custom_id: "request-1",
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { role: "assistant", content: "one" } }],
          },
        },
        error: null,
      },
      {
        custom_id: "extra-99",
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { role: "assistant", content: "extra" } }],
          },
        },
        error: null,
      },
    ];

    const ordered = orderBatchResults(
      returned,
      ["request-1", "request-2", "request-3"],
      "expired",
    );

    expect(ordered.rows.map((r) => r.custom_id)).toEqual([
      "request-1",
      "request-2",
      "request-3",
      "extra-99",
    ]);
    expect(ordered.missingIds).toEqual(["request-2"]);
    expect(ordered.extraIds).toEqual(["extra-99"]);

    // Verify the serialized synthetic missing row is classified as an error by
    // OpenRouterJSONLStrategy so `telocity br -R` picks it up for retry.
    const jsonl = serializeBatchResultsJsonl(ordered.rows);
    const lines = jsonl.trim().split("\n");
    const strat = new OpenRouterJSONLStrategy();
    const parsedMissing = strat.parseLine(lines[1]!);
    expect(parsedMissing.customId).toBe("request-2");
    expect(parsedMissing.isError).toBe(true);
    expect(parsedMissing.text).toContain("expired");
  });

  test("persists, looks up by hash or batchId, lists, and removes local batch state", async () => {
    const fileHash = hashBatchContent(
      '{"endpoint":"/v1/responses","model":"m","requests":[]}',
    );
    const record = {
      version: 1,
      batchId: "batch-1795000000-abc123",
      fileHash,
      sourcePath: "/tmp/book_or.json",
      endpoint: "/v1/responses",
      model: "anthropic/claude-haiku-5.5",
      provider: "Anthropic",
      status: "validating",
      createdAt: 1795000000,
      expiresAt: 1795086400,
      submittedAt: "2027-01-01T10:00:00.000Z",
      requestCount: 5,
    };

    await saveBatchState(record);

    expect(await loadBatchStateByHash(fileHash)).toEqual(record);
    expect(await findBatchStateById(record.batchId)).toEqual(record);
    expect(
      (await listLocalBatchStates()).some((r) => r.batchId === record.batchId),
    ).toBe(true);

    expect(await removeBatchState(fileHash)).toBe(true);
    expect(await loadBatchStateByHash(fileHash)).toBeNull();
    expect(await removeBatchState(fileHash)).toBe(false);
  });

  test("recognizes OpenRouter batch IDs vs local paths", () => {
    expect(isBatchIdCandidate("batch_123")).toBe(true);
    expect(isBatchIdCandidate("batch-1795431079-JjWdxihZPp2Q")).toBe(true);
    expect(isBatchIdCandidate("book_or.json")).toBe(false);
    expect(isBatchIdCandidate("./batch_123")).toBe(false);
    expect(isBatchIdCandidate("dir\\batch_123")).toBe(false);
  });
});
