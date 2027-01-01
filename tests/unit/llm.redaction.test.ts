import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { configInit } from "../../src/libs/core/index.ts";
import { LLM } from "../../src/libs/LLM/LLM.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

const API_KEY = "sk-super-secret-key-value";
const IMAGE_URI = "data:image/png;base64,AAAA";

function makeLlm(overrides: Record<string, unknown> = {}): LLM {
  return new LLM(
    {
      endpoint: "chatcompletions",
      url: "http://127.0.0.1:9/v1/chat/completions",
      chunkSize: 1,
      batchSize: 1,
      parallel: 1,
      ...overrides,
    },
    {
      // oxlint-disable-next-line require-await
      llmcall: async () => "ok",
    },
  );
}

/** Serialized state, as produced by the redacting `toString()`. */
function serialize(llm: LLM): Record<string, unknown> {
  return JSON.parse(llm.toString()) as Record<string, unknown>;
}

/**
 * `LLM.toString` is the log-safe projection: the api key is redacted, media
 * payloads are reduced to length placeholders, and the effective configuration
 * remains serialized.
 */
describe("LLM logging redaction", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    // LLM reads timeout/batch defaults from config.json, so load it from the
    // temp state directory rather than the user's real one.
    testEnv = await setupTestEnvironment();
    await configInit(false);
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("never serializes the api key", () => {
    const llm = makeLlm({ apiKey: API_KEY });
    const serialized = serialize(llm);

    expect(serialized["apiKey"]).toBe("[REDACTED]");
    expect(llm.toString()).not.toContain(API_KEY);
  });

  test("replaces image payloads with their size while keeping the entry", () => {
    const serialized = serialize(makeLlm({ images: [IMAGE_URI] }));

    expect(serialized["images"]).toEqual([
      `[Base64 Image Data - Length: ${IMAGE_URI.length} chars]`,
    ]);
  });

  test("describes audio by format and payload size", () => {
    const serialized = serialize(
      makeLlm({ audio: { data: "BBBB", format: "wav" } }),
    );

    expect(serialized["audio"]).toEqual({
      format: "wav",
      data: "[Base64 Audio Data - Length: 4 chars]",
    });
  });

  test("drops internal bookkeeping instead of dumping request state", () => {
    const serialized = serialize(makeLlm({ apiKey: API_KEY }));

    // The denylist is manual: a new internal collaborator or buffer must be
    // filtered in `LLM.toString` and mirrored here, or it reaches the logs.
    for (const internal of [
      "chunks",
      "text",
      "processedBatch",
      "appState",
      "controller",
      "strategy",
      "networkContext",
    ]) {
      expect(serialized, internal).not.toHaveProperty(internal);
    }
  });

  test("still reports the effective configuration", () => {
    const serialized = serialize(makeLlm());

    expect(serialized["url"]).toBe("http://127.0.0.1:9/v1/chat/completions");
    expect(serialized["chunkSize"]).toBe(1);
    expect(serialized["batchSize"]).toBe(1);
    expect(serialized["parallel"]).toBe(1);
  });
});
