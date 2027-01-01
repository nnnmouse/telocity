import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import { AppStateSingleton } from "../../src/libs/core/index.ts";
import * as llmNetwork from "../../src/libs/LLM/LLMNetwork.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupLlmFetchMock,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
  withInteractiveState,
} from "../testutils.ts";

/**
 * Minimal fetch-shaped response for OpenRouter integration tests.
 */
function asResponse(
  payload: unknown,
  ok = true,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const lowered = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok,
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

const KEY_PAYLOAD = {
  data: {
    label: "test-key",
    limit: 10,
    limit_reset: "monthly",
    limit_remaining: 7.5,
    include_byok_in_limit: true,
    usage: 1.2345,
    usage_daily: 0.25,
    usage_weekly: 0.5,
    usage_monthly: 1,
    byok_usage: 0.75,
    byok_usage_daily: 0.1,
    byok_usage_weekly: 0.2,
    byok_usage_monthly: 0.3,
    is_free_tier: false,
  },
};

/**
 * OpenRouter multitool integration suite:
 * - Bare `or` key status & fallback chain (`-k` -> `TELOCITYKEY` -> preset -> `TEMPLATES.YOURKEY1`)
 * - Nested subcommand routing (`or bp`, `or br`, `or ls`, `or cancel`, `or rm`, `or stats`)
 * - End-to-end workflow from Telocity JSONL -> OpenRouter Batch JSON -> submit -> poll -> retrieve
 *   -> reorder + synthetic missing-ID error line -> compatible with `br -s`, `br -e`, and `or stats`
 * - Nested bash completion generation (`co`)
 */
describe("OpenRouter Multitool Command", () => {
  let testEnv: TestEnvironment;
  let savedKey: string | undefined;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(() => {
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
    savedKey = process.env["TELOCITYKEY"];
    delete process.env["TELOCITYKEY"];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setupLlmFetchMock();
    if (savedKey === undefined) {
      delete process.env["TELOCITYKEY"];
    } else {
      process.env["TELOCITYKEY"] = savedKey;
    }
  });

  test("displays root help with subcommands on bare `openrouter` and `openrouter --help` without calling the network", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);

    for (const args of [["openrouter"], ["openrouter", "--help"]]) {
      const output = await withCapturedConsole(async () => {
        const exitCode = await main(args, false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain(
        "Usage: telocity openrouter <subcommand> [options]",
      );
      expect(output).toContain("Subcommands:");
      expect(output).toContain("prep");
      expect(output).toContain("run");
      expect(output).toContain("cancel");
      expect(output).toContain("key");
      expect(output).toContain("list");
      expect(output).toContain("remove");
      expect(output).toContain("stats");
      expect(output).toContain("--help");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("rejects an unknown subcommand cleanly without touching disk or network", async () => {
    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "not-a-subcommand"], false);
    });

    expect(exitCode).toBe(1);
    expect(output).toContain(
      "Unknown openrouter subcommand 'not-a-subcommand'",
    );
    expect(vi.mocked(llmNetwork.llmFetch)).not.toHaveBeenCalled();
  });

  test("`or stats` summarizes batch stats across successful and failed OpenRouter responses", async () => {
    const filePath = path.join(testEnv.outDir, "batch.jsonl");

    const lines = [
      JSON.stringify({
        custom_id: "ok-1",
        response: {
          status_code: 200,
          body: {
            id: "gen-1",
            model: "qwen/qwen4",
            provider: "ExampleProvider",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "hello" },
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              cost: 0.0002,
              prompt_tokens_details: {
                cached_tokens: 30,
                cache_write_tokens: 5,
                audio_tokens: 2,
                video_tokens: 1,
              },
              completion_tokens_details: {
                reasoning_tokens: 10,
                image_tokens: 3,
                audio_tokens: 4,
              },
              cost_details: {
                upstream_inference_cost: 0.00015,
                upstream_inference_prompt_cost: 0.0001,
                upstream_inference_completions_cost: 0.00005,
              },
            },
          },
        },
      }),
      JSON.stringify({
        custom_id: "ok-2",
        response: {
          status_code: 200,
          body: {
            model: "index/translate",
            provider: "OtherProvider",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "hi" },
              },
            ],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 10,
              total_tokens: 60,
              cost: 0.0001,
            },
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-1",
        error: { code: 429, message: "rate limited" },
      }),
      JSON.stringify({
        custom_id: "err-batch-type",
        response: null,
        error: {
          type: "invalid_request_error",
          message: "max_tokens is greater than the model limit",
        },
      }),
      JSON.stringify({ custom_id: "err-2" }),
      JSON.stringify({
        custom_id: "err-3",
        response: {
          status_code: 500,
          body: { error: { message: "server exploded" } },
        },
      }),
      JSON.stringify({
        custom_id: "err-4",
        response: { status_code: 502 },
      }),
      JSON.stringify({
        custom_id: "err-5",
        response: {
          status_code: 200,
          body: { error: { message: "upstream body error" } },
        },
      }),
      JSON.stringify({
        custom_id: "err-6",
        response: {
          status_code: 200,
          body: {
            choices: [{ index: 0, finish_reason: "error" }],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-7",
        response: {
          status_code: 200,
          body: {
            choices: [{ index: 0, finish_reason: "length" }],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-8",
        response: {
          status_code: 200,
          body: {
            choices: [{ index: 0, finish_reason: "content_filter" }],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-9",
        response: {
          status_code: 200,
          body: {
            status: "incomplete",
            incomplete_details: { reason: "failed" },
            choices: [{ index: 0, finish_reason: "stop" }],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-10",
        response: {
          status_code: 200,
          body: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            choices: [{ index: 0, finish_reason: "stop" }],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-schema",
        response: {
          status_code: 200,
          body: {
            stop_reason: "schema_enforcement_failed",
          },
        },
      }),
      "{this is not valid json",
    ];

    await fs.writeFile(filePath, lines.join("\n"), "utf-8");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "stats", filePath], false);
    });

    expect(exitCode).toBe(0);
    expect(output).toContain("=== OpenRouter Batch Stats: batch.jsonl ===");

    expect(output).toMatch(/Total Requests\s*:\s*15/);
    expect(output).toMatch(/Successful\s*:\s*2/);
    expect(output).toMatch(/Failed\/Malformed\s*:\s*13/);

    expect(output).toMatch(/Total Prompt Tokens\s*:\s*150/);
    expect(output).toMatch(/Total Completion Tokens\s*:\s*30/);
    expect(output).toMatch(/Total Tokens\s*:\s*180/);
    expect(output).toMatch(/Cached\s*:\s*30/);
    expect(output).toMatch(/Cache Write\s*:\s*5/);
    expect(output).toMatch(/Audio \(Prompt\)\s*:\s*2/);
    expect(output).toMatch(/Video \(Prompt\)\s*:\s*1/);
    expect(output).toMatch(/Reasoning\s*:\s*10/);
    expect(output).toMatch(/Image \(Completion\)\s*:\s*3/);
    expect(output).toMatch(/Audio \(Completion\)\s*:\s*4/);

    expect(output).toMatch(/Total Cost\s*:\s*\$0\.000300/);
    expect(output).toMatch(/Upstream Inference Cost\s*:\s*\$0\.000150/);
    expect(output).toMatch(/Upstream Prompt Cost\s*:\s*\$0\.000100/);
    expect(output).toMatch(/Upstream Completion Cost\s*:\s*\$0\.000050/);

    expect(output).toContain("qwen/qwen4");
    expect(output).toContain("index/translate");
    expect(output).toContain("ExampleProvider");
    expect(output).toContain("OtherProvider");
    expect(output).toContain("1 request(s)");

    expect(output).toContain("err-1");
    expect(output).toContain("[Status: 429] rate limited");
    expect(output).toMatch(
      /\[Status: invalid_request_error\] max_tokens is greater than\s+the model limit/,
    );
    expect(output).toContain("The response field is missing or null.");
    expect(output).toContain("[Status: 500] server exploded");
    expect(output).toContain("Unknown Error");
    expect(output).toContain("upstream body error");
    expect(output).toContain("Stream terminated with finish_reason: error");
    expect(output).toMatch(
      /Maximum tokens limit reached \(finish_reason:\s+length\)/,
    );
    expect(output).toMatch(
      /Response blocked by content filter\s+\(finish_reason:\s+content_filter\)/,
    );
    expect(output).toMatch(
      /Response execution was failed \(status:\s+incomplete\)/,
    );
    expect(output).toContain("schema_enforcement_failed");
    expect(output).toContain("Failed to parse JSON line");
    expect(output).toContain("[Status: Malformed]");

    expect(vi.mocked(llmNetwork.llmFetch)).not.toHaveBeenCalled();
  });

  test("`or stats` omits empty sections and rejects missing files cleanly", async () => {
    const filePath = path.join(testEnv.outDir, "batch-minimal.jsonl");
    await fs.writeFile(
      filePath,
      JSON.stringify({
        custom_id: "only-success",
        response: {
          status_code: 200,
          body: {
            choices: [{ index: 0, finish_reason: "stop" }],
          },
        },
      }),
      "utf-8",
    );

    const output = await withCapturedConsole(async () => {
      await main(["openrouter", "stats", filePath], false);
    });

    expect(output).toMatch(/Total Requests\s*:\s*1/);
    expect(output).toMatch(/Successful\s*:\s*1/);
    expect(output).toMatch(/Failed\/Malformed\s*:\s*0/);
    expect(output).not.toContain("Estimated Costs");
    expect(output).not.toContain("Models");

    let exitCode = -1;
    const errOutput = await withCapturedConsole(async () => {
      exitCode = await main(
        [
          "openrouter",
          "stats",
          path.join(testEnv.outDir, "does-not-exist.jsonl"),
        ],
        false,
      );
    });
    expect(exitCode).toBe(1);
    expect(errOutput).toMatch(/File not found/i);
  });

  test("`or key` renders key info from explicit --apikey without leaking the key", async () => {
    let authHeader = "";
    vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
      authHeader = options.headers?.["Authorization"] ?? "";
      return Promise.resolve(asResponse(KEY_PAYLOAD));
    });

    const output = await withCapturedConsole(async () => {
      const exitCode = await main(
        ["openrouter", "key", "-k", "secret-key"],
        false,
      );
      expect(exitCode).toBe(0);
    });

    expect(authHeader).toBe("Bearer secret-key");
    expect(output).toContain("=== OpenRouter API Key Status & Limits ===");
    expect(output).toMatch(/Key Label\s*:\s*test-key/);
    expect(output).toMatch(/Free Tier Status\s*:\s*No/);
    expect(output).toMatch(/Credit Limit\s*:\s*\$10\.0000/);
    expect(output).toMatch(/Remaining Balance\s*:\s*\$7\.5000/);
    expect(output).toMatch(/Reset Period\s*:\s*monthly/);
    expect(output).toMatch(/BYOK Included in Limit\s*:\s*Yes/);
    expect(output).toMatch(/Usage \(All-Time\)\s*:\s*\$1\.2345/);
    expect(output).toMatch(/Usage \(Daily\)\s*:\s*\$0\.2500/);
    expect(output).toMatch(/BYOK Usage \(Monthly\)\s*:\s*\$0\.3000/);
    expect(output).not.toContain("secret-key");
  });

  test("prefers --apikey over TELOCITYKEY, and TELOCITYKEY over preset apiKey", async () => {
    const cfgPath = path.join(
      AppStateSingleton.getInstance().STATE_DIR,
      "config.json",
    );
    const rawCfg = await fs.readFile(cfgPath, "utf-8");
    const cfg = JSON.parse(rawCfg) as {
      PARAM_CONFIGS: Record<
        string,
        {
          metadata?: { defaultReasoning?: boolean };
          default?: { model?: { apiKey?: string } };
          instruct?: { model?: { apiKey?: string } };
          reasoning?: { model?: { apiKey?: string } };
        }
      >;
    };
    const preset = Object.entries(cfg.PARAM_CONFIGS).find(([, v]) => {
      const variant = v.metadata?.defaultReasoning
        ? v.reasoning
        : (v.instruct ?? v.default);
      return variant?.model !== undefined;
    });
    expect(preset).toBeDefined();
    const [presetKey, presetVal] = preset!;
    const targetVariant = presetVal.metadata?.defaultReasoning
      ? presetVal.reasoning!
      : (presetVal.instruct ?? presetVal.default)!;
    const prevPresetKey = targetVariant.model!.apiKey;
    targetVariant.model!.apiKey = "preset-key";
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");

    try {
      process.env["TELOCITYKEY"] = "env-key";

      let authHeader = "";
      vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
        authHeader = options.headers?.["Authorization"] ?? "";
        return Promise.resolve(asResponse(KEY_PAYLOAD));
      });
      await withCapturedConsole(async () => {
        await main(
          ["openrouter", "key", "-k", "cli-key", "-p", presetKey],
          false,
        );
      });
      expect(authHeader).toBe("Bearer cli-key");

      vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
        authHeader = options.headers?.["Authorization"] ?? "";
        return Promise.resolve(asResponse(KEY_PAYLOAD));
      });
      await withCapturedConsole(async () => {
        await main(["openrouter", "key", "-p", presetKey], false);
      });
      expect(authHeader).toBe("Bearer env-key");

      delete process.env["TELOCITYKEY"];
      vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
        authHeader = options.headers?.["Authorization"] ?? "";
        return Promise.resolve(asResponse(KEY_PAYLOAD));
      });
      await withCapturedConsole(async () => {
        await main(["openrouter", "key", "-p", presetKey], false);
      });
      expect(authHeader).toBe("Bearer preset-key");
    } finally {
      if (prevPresetKey === undefined) {
        delete targetVariant.model!.apiKey;
      } else {
        targetVariant.model!.apiKey = prevPresetKey;
      }
      await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");
    }
  });

  test("falls back through TELOCITYKEY and non-placeholder TEMPLATES.YOURKEY1, failing when absent", async () => {
    process.env["TELOCITYKEY"] = "env-key";
    let authHeader = "";
    vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
      authHeader = options.headers?.["Authorization"] ?? "";
      return Promise.resolve(asResponse(KEY_PAYLOAD));
    });
    await withCapturedConsole(async () => {
      await main(["openrouter", "key", "-p", "not-a-real-preset"], false);
    });
    expect(authHeader).toBe("Bearer env-key");
    delete process.env["TELOCITYKEY"];

    const cfgPath = path.join(
      AppStateSingleton.getInstance().STATE_DIR,
      "config.json",
    );
    const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8")) as {
      TEMPLATES?: Record<string, string>;
    };
    cfg.TEMPLATES ??= {};
    cfg.TEMPLATES["YOURKEY1"] = "template-key";
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");

    try {
      vi.mocked(llmNetwork.llmFetch).mockImplementationOnce((_url, options) => {
        authHeader = options.headers?.["Authorization"] ?? "";
        return Promise.resolve(asResponse(KEY_PAYLOAD));
      });
      await withCapturedConsole(async () => {
        await main(["openrouter", "key", "-p", "not-a-real-preset"], false);
      });
      expect(authHeader).toBe("Bearer template-key");
    } finally {
      cfg.TEMPLATES["YOURKEY1"] = "yourkey1";
      await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");
    }

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "key", "-p", "not-a-real-preset"],
        false,
      );
    });
    expect(exitCode).toBe(1);
    expect(output).toContain("An OpenRouter API key is required.");
  });

  test("reports key-info HTTP and transport errors cleanly", async () => {
    vi.mocked(llmNetwork.llmFetch).mockResolvedValueOnce(
      asResponse("Unauthorized", false, 401),
    );
    let exitCode = -1;
    let output = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "key", "-k", "bad-key"], false);
    });
    expect(exitCode).toBe(1);
    expect(output).toMatch(/Failed to fetch OpenRouter key info\. Status: 401/);

    vi.mocked(llmNetwork.llmFetch).mockRejectedValueOnce(
      new Error("socket hang up"),
    );
    output = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "key", "-k", "broken"], false);
    });
    expect(exitCode).toBe(1);
    expect(output).toContain("socket hang up");

    vi.mocked(llmNetwork.llmFetch).mockResolvedValueOnce(asResponse({}));
    output = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "key", "-k", "weird"], false);
    });
    expect(exitCode).toBe(1);
    expect(output).toContain("Failed to retrieve key status.");
  });

  test("end-to-end: `or bp` converts Telocity JSONL -> `or br` submits -> checks in-progress -> retrieves & reorders -> compatible with `br -s`, `br -e`, and `or stats`", async () => {
    const srcJsonl = path.join(testEnv.outDir, "novel.jsonl");
    const orBatchJson = path.join(testEnv.outDir, "novel_or.json");
    const resultsJsonl = path.join(testEnv.outDir, "novel_or_results.jsonl");
    const exportedTxt = path.join(testEnv.outDir, "novel_exported.txt");

    // 1. Create a realistic Telocity OpenRouter JSONL file (as produced by `bt`/`bp`).
    const telocityLines = [
      {
        custom_id: "request-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "deepseek/deepseek-flash-latest",
          stream: false,
          session_id: "tc_novel_20270101",
          provider: { only: ["deepseek"] },
          messages: [{ role: "user", content: "Translate chapter 1" }],
        },
        telocity: { version: 1, endpoint: "openrouter-chat", rpm: 20 },
      },
      {
        custom_id: "request-2",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "deepseek/deepseek-flash-latest",
          stream: false,
          session_id: "tc_novel_20270101",
          provider: { only: ["deepseek"] },
          messages: [{ role: "user", content: "Translate chapter 2" }],
        },
        telocity: { version: 1, endpoint: "openrouter-chat", rpm: 20 },
      },
      {
        custom_id: "request-3",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          model: "deepseek/deepseek-flash-latest",
          stream: false,
          session_id: "tc_novel_20270101",
          provider: { only: ["deepseek"] },
          messages: [{ role: "user", content: "Translate chapter 3" }],
        },
        telocity: { version: 1, endpoint: "openrouter-chat", rpm: 20 },
      },
    ];
    await fs.writeFile(
      srcJsonl,
      telocityLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf-8",
    );

    // 2. Convert with `telocity openrouter prep` (auto-deriving novel_or.json).
    let exitCode = -1;
    let out = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "prep", srcJsonl, "-n"], false);
    });
    expect(exitCode).toBe(0);
    expect(out).toContain("OpenRouter Batch File Ready");

    const convertedRaw = await fs.readFile(orBatchJson, "utf-8");
    const converted = JSON.parse(convertedRaw) as {
      endpoint: string;
      model: string;
      provider: { only: string[]; allow_fallbacks: boolean };
      requests: Array<{ custom_id: string; body: Record<string, unknown> }>;
    };
    expect(Object.keys(converted).at(-1)).toBe("requests");
    expect(converted.endpoint).toBe("/v1/chat/completions");
    expect(converted.model).toBe("deepseek/deepseek-flash-latest");
    expect(converted.provider).toEqual({
      only: ["deepseek"],
      allow_fallbacks: false,
    });
    expect(converted.requests).toHaveLength(3);

    // 3. First `telocity or br novel_or.json`: submits to POST /api/v1/batches.
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    fetchSpy.mockResolvedValueOnce(
      asResponse(
        {
          id: "batch-e2e-001",
          object: "batch",
          endpoint: "/v1/chat/completions",
          model: "deepseek/deepseek-flash-latest",
          status: "validating",
          provider: "DeepSeek",
          created_at: 1795000000,
          expires_at: 1795086400,
          request_counts: { total: 3, completed: 0, failed: 0 },
          usage: null,
          results: null,
          error: null,
        },
        true,
        202,
      ),
    );

    out = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "run", orBatchJson, "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(out).toContain("OpenRouter Batch Submitted");
    expect(out).toContain("batch-e2e-001");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/batches",
      expect.objectContaining({ method: "POST" }),
    );

    // 4. Second `telocity or br novel_or.json`: recognizes already-sent file, gets 409 -> prints in-progress status.
    fetchSpy
      .mockResolvedValueOnce(
        asResponse({ error: { message: "Running" } }, false, 409),
      )
      .mockResolvedValueOnce(
        asResponse({
          id: "batch-e2e-001",
          status: "in_progress",
          provider: "DeepSeek",
          request_counts: { total: 3, completed: 1, failed: 0 },
        }),
      );

    out = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "run", orBatchJson, "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(out).toContain("OpenRouter Batch Status");
    expect(out).toContain("in_progress");

    // 5. Third `telocity or br novel_or.json`: downloads 2 paginated pages out-of-order,
    // with request-2 omitted (simulating an expired/partial batch).
    fetchSpy
      .mockResolvedValueOnce(
        asResponse({
          object: "list",
          data: [
            {
              id: "br-3",
              custom_id: "request-3",
              response: {
                status_code: 200,
                request_id: "req-3",
                body: {
                  model: "deepseek/deepseek-flash-latest",
                  provider: "DeepSeek",
                  choices: [
                    {
                      index: 0,
                      finish_reason: "stop",
                      message: { role: "assistant", content: "Chapter Three" },
                    },
                  ],
                  usage: {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                    cost: 0.0001,
                  },
                },
              },
              error: null,
            },
          ],
          has_more: true,
          next_cursor: "page-2",
        }),
      )
      .mockResolvedValueOnce(
        asResponse({
          object: "list",
          data: [
            {
              id: "br-1",
              custom_id: "request-1",
              response: {
                status_code: 200,
                request_id: "req-1",
                body: {
                  model: "deepseek/deepseek-flash-latest",
                  provider: "DeepSeek",
                  choices: [
                    {
                      index: 0,
                      finish_reason: "stop",
                      message: { role: "assistant", content: "Chapter One" },
                    },
                  ],
                  usage: {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                    cost: 0.0001,
                  },
                },
              },
              error: null,
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );

    out = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "run", orBatchJson, "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(out).toContain("OpenRouter Batch Results Retrieved");
    expect(out).toContain("1 submitted request(s) had no result entry");

    // Verify results JSONL is reordered (request-1, synthetic request-2 error, request-3).
    const savedLines = (await fs.readFile(resultsJsonl, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { custom_id: string; error: unknown });
    expect(savedLines.map((l) => l.custom_id)).toEqual([
      "request-1",
      "request-2",
      "request-3",
    ]);
    expect(savedLines[1]!.error).toBeTruthy();

    // 6. Downstream compatibility: `telocity br -s` sees 2 succeeded + 1 failed (ready for `br -R`).
    const statusOut = await withCapturedConsole(async () => {
      exitCode = await main(["batch", "status", srcJsonl, resultsJsonl], false);
    });
    expect(exitCode).toBe(0);
    expect(statusOut).toMatch(/Succeeded\s*:\s*2/);
    expect(statusOut).toMatch(/Failed\s*:\s*1/);

    // 7. Downstream compatibility: `telocity br -e` exports in exact Chapter One -> Chapter Three order!
    await withCapturedConsole(async () => {
      exitCode = await main(
        ["batch", "export", resultsJsonl, exportedTxt],
        false,
      );
    });
    expect(exitCode).toBe(0);
    const exported = await fs.readFile(exportedTxt, "utf-8");
    expect(exported).toBe("Chapter One\n\nChapter Three");

    // 8. `telocity or ls` correlates batch-e2e-001 with local filename novel_or.json.
    fetchSpy.mockResolvedValueOnce(
      asResponse({
        object: "list",
        data: [
          {
            id: "batch-e2e-001",
            status: "completed",
            model: "deepseek/deepseek-flash-latest",
            provider: "DeepSeek",
            created_at: 1795000000,
            request_counts: { total: 3, completed: 2, failed: 1 },
          },
        ],
        first_id: "batch-e2e-001",
        last_id: "batch-e2e-001",
        has_more: false,
      }),
    );
    const lsOut = await withCapturedConsole(async () => {
      exitCode = await main(["openrouter", "list", "-k", "sk-e2e"], false);
    });
    expect(exitCode).toBe(0);
    expect(lsOut).toContain("batch-e2e-001");
    expect(lsOut).toContain("file=novel_or.json");

    // 9. `telocity or cancel` resolves batch ID from tracked file.
    fetchSpy.mockResolvedValueOnce(
      asResponse({
        id: "batch-e2e-001",
        status: "in_progress",
        provider: "DeepSeek",
      }),
    );
    const cancelOut = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "cancel", orBatchJson, "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(cancelOut).toContain("OpenRouter Batch Cancellation Requested");

    // 10. `telocity or rm` refuses non-interactive without -f, succeeds with -f and cleans up local state.
    const rmRefused = await withInteractiveState(false, async () => {
      return await withCapturedConsole(async () => {
        exitCode = await main(
          ["openrouter", "remove", orBatchJson, "-k", "sk-e2e"],
          false,
        );
      });
    });
    expect(exitCode).toBe(1);
    expect(rmRefused).toMatch(/interactive/i);

    fetchSpy.mockResolvedValueOnce(
      asResponse({
        id: "batch-e2e-001",
        object: "batch",
        deletion: {
          openrouter: "deleted",
          upstream: { provider: "DeepSeek", status: "unsupported" },
        },
      }),
    );
    const rmOut = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "remove", orBatchJson, "-f", "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(rmOut).toContain("OpenRouter Batch Deleted");
    expect(rmOut).toContain("DeepSeek (unsupported)");

    // After rm cleans local state, cancel on the same file reports not submitted.
    const afterRm = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "cancel", orBatchJson, "-k", "sk-e2e"],
        false,
      );
    });
    expect(exitCode).toBe(1);
    expect(afterRm).toContain("No recorded OpenRouter batch submission");
  });

  test("`or br` supports --wait polling, raw batch IDs, TARGET_EXISTS protection, and failed batches", async () => {
    const fetchSpy = vi.mocked(llmNetwork.llmFetch);
    const rawTarget = path.join(testEnv.outDir, "direct_results.jsonl");

    // Raw batch ID + --wait polls through 409 -> 200.
    fetchSpy
      .mockResolvedValueOnce(asResponse({}, false, 409))
      .mockResolvedValueOnce(
        asResponse({
          id: "batch_direct_42",
          status: "in_progress",
          request_counts: { total: 1, completed: 0, failed: 0 },
        }),
      )
      .mockResolvedValueOnce(
        asResponse({
          object: "list",
          data: [
            {
              custom_id: "item-1",
              response: {
                status_code: 200,
                body: {
                  choices: [
                    {
                      index: 0,
                      finish_reason: "stop",
                      message: { content: "done" },
                    },
                  ],
                },
              },
              error: null,
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );

    let exitCode = -1;
    let out = await withCapturedConsole(async () => {
      exitCode = await main(
        [
          "openrouter",
          "run",
          "batch_direct_42",
          rawTarget,
          "-w",
          "-i",
          "0.01",
          "-k",
          "sk-test",
        ],
        false,
      );
    });
    expect(exitCode).toBe(0);
    expect(out).toContain("in_progress");
    expect(out).toContain("OpenRouter Batch Results Retrieved");

    // Re-running without -F fails early with TARGET_EXISTS before making any HTTP call.
    fetchSpy.mockClear();
    out = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "run", "batch_direct_42", rawTarget, "-k", "sk-test"],
        false,
      );
    });
    expect(exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Terminal failed batch with empty results returns exit code 1.
    const failTarget = path.join(testEnv.outDir, "failed_results.jsonl");
    fetchSpy
      .mockResolvedValueOnce(
        asResponse({
          object: "list",
          data: [],
          has_more: false,
          next_cursor: null,
        }),
      )
      .mockResolvedValueOnce(
        asResponse({
          id: "batch_failed_99",
          status: "failed",
          error: { message: "Request 'r1' contains prohibited content." },
        }),
      );
    out = await withCapturedConsole(async () => {
      exitCode = await main(
        ["openrouter", "run", "batch_failed_99", failTarget, "-k", "sk-test"],
        false,
      );
    });
    expect(exitCode).toBe(1);
    expect(out).toContain("OpenRouter Batch Ended Without Results");
    expect(out).toContain("prohibited content");
  });

  test("`telocity scripts completions` generates nested bash completions for `openrouter` subcommands", async () => {
    let exitCode = -1;
    const script = await withCapturedConsole(async () => {
      exitCode = await main(["scripts", "completions"], false);
    });
    expect(exitCode).toBe(0);
    expect(script).toContain("cancel key list prep remove run stats");
    expect(script).toContain("--nofallbacks");
    expect(script).toContain("--resubmit");
    expect(script).toContain("--callback");
  });
});
