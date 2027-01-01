import { beforeAll, describe, expect, test } from "vitest";

import {
  convertJsonlToOpenRouterBatch,
  validateCallbackUrl,
  validateOpenRouterBatchJson,
} from "../../src/libs/openrouter/index.ts";
import { initTest } from "../testutils.ts";

function makeJsonl(lines: unknown[]): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

describe("OpenRouter batch converter", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("serializes metadata keys strictly before requests for streaming submission", () => {
    const jsonl = makeJsonl([
      {
        custom_id: "request-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "anthropic/claude-haiku-5.5",
          stream: false,
          session_id: "tc_book_20270101",
          provider: { only: ["anthropic"], order: ["anthropic"], zdr: true },
          messages: [{ role: "user", content: "Hello" }],
        },
        telocity: { version: 1, endpoint: "openrouter-chat", rpm: 20 },
      },
      {
        custom_id: "request-2",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "anthropic/claude-haiku-5.5",
          stream: false,
          session_id: "tc_book_20270101",
          provider: { only: ["anthropic"], order: ["anthropic"], zdr: true },
          messages: [{ role: "user", content: "World" }],
        },
        telocity: { version: 1, endpoint: "openrouter-chat", rpm: 20 },
      },
    ]);

    const res = convertJsonlToOpenRouterBatch(jsonl, {
      callbackUrl: "https://example.com/webhooks/openrouter",
      allowFallbacks: false,
    });

    // Top-level key order: every metadata field MUST appear before `requests`.
    const parsed = JSON.parse(res.serialized) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    const reqIdx = keys.indexOf("requests");
    expect(reqIdx).toBe(keys.length - 1);
    expect(keys.indexOf("endpoint")).toBeLessThan(reqIdx);
    expect(keys.indexOf("model")).toBeLessThan(reqIdx);
    expect(keys.indexOf("provider")).toBeLessThan(reqIdx);
    expect(keys.indexOf("completion_window")).toBeLessThan(reqIdx);
    expect(keys.indexOf("callback_url")).toBeLessThan(reqIdx);

    expect(res.endpoint).toBe("/v1/chat/completions");
    expect(res.model).toBe("anthropic/claude-haiku-5.5");
    expect(res.provider).toEqual({
      only: ["anthropic"],
      allow_fallbacks: false,
    });
    expect(res.callbackUrl).toBe("https://example.com/webhooks/openrouter");
    expect(res.requestCount).toBe(2);

    // Sync-only provider keys dropped with a single deduplicated warning.
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("order");
    expect(res.warnings[0]).toContain("zdr");

    // Per-row bodies have model, provider, stream, and session_id stripped.
    for (const req of res.payload.requests) {
      expect("model" in req.body).toBe(false);
      expect("provider" in req.body).toBe(false);
      expect("stream" in req.body).toBe(false);
      expect("session_id" in req.body).toBe(false);
    }
  });

  test("maps max_tokens to max_output_tokens for /v1/responses batches", () => {
    const jsonl = makeJsonl([
      {
        custom_id: "r1",
        method: "POST",
        url: "/v1/responses",
        body: {
          model: "openai/gpt-5",
          input: "Summarize",
          max_tokens: 4096,
        },
      },
      {
        custom_id: "r2",
        method: "POST",
        url: "/v1/responses",
        body: {
          model: "openai/gpt-5",
          input: "Keep explicit",
          max_output_tokens: 2048,
        },
      },
    ]);

    const res = convertJsonlToOpenRouterBatch(jsonl);
    expect(res.endpoint).toBe("/v1/responses");
    expect(res.payload.requests[0]!.body["max_output_tokens"]).toBe(4096);
    expect("max_tokens" in res.payload.requests[0]!.body).toBe(false);
    expect(res.payload.requests[1]!.body["max_output_tokens"]).toBe(2048);
  });

  test("applies precedence CLI > preset metadata.orBatch > hoisted JSONL provider", () => {
    const jsonl = makeJsonl([
      {
        custom_id: "r1",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "deepseek/deepseek-v3",
          provider: { only: ["deepseek"] },
          messages: [{ role: "user", content: "Hi" }],
        },
      },
    ]);

    const withPreset = convertJsonlToOpenRouterBatch(jsonl, {
      presetBatchMeta: {
        provider: { only: ["fireworks"], allow_fallbacks: false },
        callback_url: "https://hooks.example.org/batch",
      },
    });
    expect(withPreset.provider).toEqual({
      only: ["fireworks"],
      allow_fallbacks: false,
    });
    expect(withPreset.callbackUrl).toBe("https://hooks.example.org/batch");

    const withCli = convertJsonlToOpenRouterBatch(jsonl, {
      providerOnly: ["together", "deepinfra"],
      presetBatchMeta: {
        provider: { only: ["fireworks"], allow_fallbacks: false },
      },
    });
    expect(withCli.provider).toEqual({
      only: ["together", "deepinfra"],
      allow_fallbacks: false,
    });
  });

  test("rejects duplicate custom_ids, mixed endpoints, mixed models, and response lines", () => {
    const dup = makeJsonl([
      {
        custom_id: "dup-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: { model: "openai/gpt-5", messages: [] },
      },
      {
        custom_id: "dup-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: { model: "openai/gpt-5", messages: [] },
      },
    ]);
    expect(() => convertJsonlToOpenRouterBatch(dup)).toThrow(/Duplicate/);

    const mixedEndpoints = makeJsonl([
      {
        custom_id: "a",
        method: "POST",
        url: "/v1/chat/completions",
        body: { model: "openai/gpt-5", messages: [] },
      },
      {
        custom_id: "b",
        method: "POST",
        url: "/v1/responses",
        body: { model: "openai/gpt-5", input: "x" },
      },
    ]);
    expect(() => convertJsonlToOpenRouterBatch(mixedEndpoints)).toThrow(
      /multiple endpoints/,
    );

    const mixedModels = makeJsonl([
      {
        custom_id: "a",
        method: "POST",
        url: "/v1/chat/completions",
        body: { model: "openai/gpt-5", messages: [] },
      },
      {
        custom_id: "b",
        method: "POST",
        url: "/v1/chat/completions",
        body: { model: "anthropic/claude-haiku-5.5", messages: [] },
      },
    ]);
    expect(() => convertJsonlToOpenRouterBatch(mixedModels)).toThrow(
      /multiple models/,
    );
    // Explicit --model override resolves mixed models cleanly.
    expect(
      convertJsonlToOpenRouterBatch(mixedModels, { model: "openai/gpt-5" })
        .model,
    ).toBe("openai/gpt-5");

    const responseLine = makeJsonl([
      {
        custom_id: "res-1",
        response: { status_code: 200, body: { choices: [] } },
      },
    ]);
    expect(() => convertJsonlToOpenRouterBatch(responseLine)).toThrow(
      /Invalid JSONL request/,
    );
  });

  test("rejects unsupported endpoints, forbidden model variants, and unsupported batch features", () => {
    const completionsLine = makeJsonl([
      {
        custom_id: "c1",
        method: "POST",
        url: "/v1/completions",
        body: { model: "openai/gpt-5", prompt: "hi" },
      },
    ]);
    expect(() => convertJsonlToOpenRouterBatch(completionsLine)).toThrow(
      /Unsupported OpenRouter batch endpoint/,
    );

    for (const badModel of [
      "openai/gpt-5:online",
      "google/gemini:free",
      "anthropic/claude:tee",
      "openai/gpt-5@preset/my-preset",
      "@router/default",
    ]) {
      const jsonl = makeJsonl([
        {
          custom_id: "m1",
          method: "POST",
          url: "/v1/chat/completions",
          body: { model: badModel, messages: [{ role: "user", content: "x" }] },
        },
      ]);
      expect(() => convertJsonlToOpenRouterBatch(jsonl), badModel).toThrow(
        /variant or preset\/router/,
      );
    }

    const forbiddenBodies: Array<[string, Record<string, unknown>]> = [
      ["stream: true", { stream: true }],
      ["preset", { preset: "my-preset" }],
      ["web_search_options", { web_search_options: {} }],
      ["web plugin", { plugins: [{ id: "web" }] }],
      ["deferred_tools", { deferred_tools: true }],
      ["speed", { speed: 1.5 }],
      ["service_tier flex", { service_tier: "flex" }],
      ["reasoning pro", { reasoning: { mode: "pro" } }],
      ["modalities", { modalities: ["text", "audio"] }],
      ["max_tokens < 1", { max_tokens: 0 }],
      ["openrouter tool", { tools: [{ type: "openrouter:web_search" }] }],
      [
        "input_audio",
        {
          messages: [
            {
              role: "user",
              content: [{ type: "input_audio", input_audio: { data: "abc" } }],
            },
          ],
        },
      ],
    ];

    for (const [label, extra] of forbiddenBodies) {
      const jsonl = makeJsonl([
        {
          custom_id: "bad-1",
          method: "POST",
          url: "/v1/chat/completions",
          body: {
            model: "openai/gpt-5",
            messages: [{ role: "user", content: "hi" }],
            ...extra,
          },
        },
      ]);
      expect(() => convertJsonlToOpenRouterBatch(jsonl), label).toThrow(
        /not supported by the OpenRouter Batch API/,
      );
    }
  });

  test("warns on inline base64 images and forbids provider on /v1/embeddings", () => {
    const imgJsonl = makeJsonl([
      {
        custom_id: "img-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "openai/gpt-5",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: "data:image/png;base64,iVBORw0=" },
                },
              ],
            },
          ],
        },
      },
    ]);
    const imgRes = convertJsonlToOpenRouterBatch(imgJsonl);
    expect(imgRes.warnings.some((w) => w.includes("base64"))).toBe(true);

    const embJsonl = makeJsonl([
      {
        custom_id: "emb-1",
        method: "POST",
        url: "/v1/embeddings",
        body: {
          model: "google/gemini-embedding-2",
          provider: { only: ["google-vertex"] },
          input: "hello",
        },
      },
    ]);
    // Explicit --provider fails on embeddings.
    expect(() =>
      convertJsonlToOpenRouterBatch(embJsonl, {
        providerOnly: ["google-vertex"],
      }),
    ).toThrow(/embeddings/);
    // Hoisted provider is dropped with warning.
    const embRes = convertJsonlToOpenRouterBatch(embJsonl);
    expect(embRes.provider).toBeUndefined();
    expect(embRes.warnings.some((w) => w.includes("/v1/embeddings"))).toBe(
      true,
    );
  });

  test("validates callback_url and rejects batch JSON with requests before metadata", () => {
    expect(validateCallbackUrl("https://hooks.example.com/or")).toBe(
      "https://hooks.example.com/or",
    );
    for (const bad of [
      "http://hooks.example.com/or",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://192.168.1.5/hook",
      "https://user:pass@example.com/hook",
      "not-a-url",
    ]) {
      expect(() => validateCallbackUrl(bad), bad).toThrow(/Invalid callback/);
    }

    const wrongOrder = JSON.stringify({
      requests: [{ custom_id: "r1", body: { input: "hi" } }],
      endpoint: "/v1/responses",
      model: "openai/gpt-5",
    });
    expect(() => validateOpenRouterBatchJson(wrongOrder)).toThrow(
      /must appear before 'requests'/,
    );
  });
});
