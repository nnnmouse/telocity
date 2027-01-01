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
} from "../testutils.ts";

/**
 * `br` happy path, `-E` effort override (plain and `telocity`-embedded), and
 * `-s` status in pair versus results-only mode. `capturedBodies` indices pin
 * the order of runs, and `afterEach` re-arms the shared network fake.
 */
describe("RunJSONL Command", () => {
  let testEnv: TestEnvironment;
  let appState: ReturnType<typeof AppStateSingleton.getInstance>;
  let sourceJsonlPath: string;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
    appState = AppStateSingleton.getInstance();
    Object.defineProperty(appState, "DEBUG_MODE", {
      value: true,
      writable: true,
      configurable: true,
    });

    sourceJsonlPath = path.join(testEnv.tmpDir, "test_source.jsonl");
    const dummyRequest = JSON.stringify({
      custom_id: "req-debug-1",
      method: "POST",
      url: "/v1/chat/completions",
      body: {
        messages: [{ role: "user", content: "JSONL debug test payload" }],
      },
    });
    await fs.writeFile(sourceJsonlPath, dummyRequest + "\n");
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(async () => {
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
    await fs.rm(testEnv.targetFile, { force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  test("processes a JSONL file correctly", async () => {
    const args = ["batch", "run", sourceJsonlPath, testEnv.targetFile];

    const output = await withCapturedConsole(async () => {
      await main(args, false);
    });

    expect(output).toContain("[OK: req-debug-1]");

    const targetContent = await fs.readFile(testEnv.targetFile, "utf-8");
    expect(targetContent).toContain("req-debug-1");
    expect(targetContent).toContain("Mocked LLM Response");
    expect(targetContent).toContain("JSONL debug test payload");
  });

  test("supports --effort (-E) override, auto-switches to reasoning, and validates errors", async () => {
    const helpOutput = await withCapturedConsole(async () => {
      await main(["batch", "run", "--help"], false);
    });
    expect(helpOutput).toContain("--effort");
    expect(helpOutput).toContain("-E");

    const capturedBodies: Array<{
      chat_template_kwargs?: {
        enable_thinking?: boolean;
        reasoning_effort?: string;
      };
    }> = [];

    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
      const parsed = JSON.parse(options.body ?? "{}") as {
        model?: string;
        chat_template_kwargs?: {
          enable_thinking?: boolean;
          reasoning_effort?: string;
        };
      };
      capturedBodies.push(parsed);
      const mockJson = {
        id: "chatcmpl-br-effort",
        object: "chat.completion",
        created: 1700000000,
        model: parsed.model ?? "qwenmoe",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Batch OK" },
            finish_reason: "stop",
          },
        ],
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(mockJson)),
        json: () => Promise.resolve(mockJson),
      } as unknown as Response);
    });

    Object.defineProperty(appState, "DEBUG_MODE", {
      value: false,
      writable: true,
      configurable: true,
    });

    const effortSource1 = path.join(testEnv.tmpDir, "effort_source_1.jsonl");
    await fs.writeFile(
      effortSource1,
      JSON.stringify({
        custom_id: "req-effort-1",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          messages: [{ role: "user", content: "Effort override payload 1" }],
        },
      }) + "\n",
    );
    const effortSource2 = path.join(testEnv.tmpDir, "effort_source_2.jsonl");
    await fs.writeFile(
      effortSource2,
      JSON.stringify({
        custom_id: "req-effort-2",
        method: "POST",
        url: "/v1/chat/completions",
        body: {
          messages: [{ role: "user", content: "Effort override payload 2" }],
        },
      }) + "\n",
    );

    try {
      // Direct --effort override on standard JSONL
      await withCapturedConsole(async () => {
        const code = await main(
          [
            "batch",
            "run",
            effortSource1,
            testEnv.targetFile,
            "-p",
            "qwen",
            "-E",
            "low",
          ],
          false,
        );
        expect(code).toBe(0);
      });
      expect(capturedBodies[0]?.chat_template_kwargs).toEqual({
        enable_thinking: true,
        reasoning_effort: "low",
      });

      // Auto-switch from instruct (-r on qwen) back to reasoning
      await fs.rm(testEnv.targetFile, { force: true });
      await withCapturedConsole(async () => {
        const code = await main(
          [
            "batch",
            "run",
            effortSource2,
            testEnv.targetFile,
            "-p",
            "qwen",
            "-r",
            "--effort",
            "minimal",
          ],
          false,
        );
        expect(code).toBe(0);
      });
      expect(capturedBodies[1]?.chat_template_kwargs).toEqual({
        enable_thinking: true,
        reasoning_effort: "minimal",
      });

      // Local JSONL (with embedded telocity metadata) also respects --effort override
      const localEffortSource = path.join(
        testEnv.tmpDir,
        "effort_local_source.jsonl",
      );
      await fs.writeFile(
        localEffortSource,
        JSON.stringify({
          custom_id: "req-effort-local-1",
          method: "POST",
          url: "/v1/chat/completions",
          body: {
            model: "qwenmoe",
            messages: [{ role: "user", content: "Local effort payload" }],
            chat_template_kwargs: {
              enable_thinking: true,
              reasoning_effort: "high",
            },
          },
          telocity: {
            url: "http://localhost:8080/v1/chat/completions",
            endpoint: "chatcompletions",
            rpm: 1000,
            retryDelay: 1,
          },
        }) + "\n",
      );
      await fs.rm(testEnv.targetFile, { force: true });
      await withCapturedConsole(async () => {
        const code = await main(
          [
            "batch",
            "run",
            localEffortSource,
            testEnv.targetFile,
            "-p",
            "qwen",
            "-E",
            "none",
          ],
          false,
        );
        expect(code).toBe(0);
      });
      expect(capturedBodies[2]?.chat_template_kwargs).toEqual({
        enable_thinking: true,
        reasoning_effort: "none",
      });
    } finally {
      Object.defineProperty(appState, "DEBUG_MODE", {
        value: true,
        writable: true,
        configurable: true,
      });
    }

    // Invalid effort fails fast
    const badEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "run",
          sourceJsonlPath,
          testEnv.targetFile,
          "-p",
          "qwen",
          "-E",
          "ultra",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(badEffortOut).toContain("Invalid reasoning effort");

    // Unsupported preset fails fast
    const noEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "run",
          sourceJsonlPath,
          testEnv.targetFile,
          "-p",
          "miniqwen",
          "--effort",
          "low",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(noEffortOut).toContain("No compatible reasoning effort parameter");
  });

  test("supports -s/--status summary for request+results pairs and results-only JSONL", async () => {
    const reqPath = path.join(testEnv.tmpDir, "status_req.jsonl");
    const resPath = path.join(testEnv.tmpDir, "status_res.jsonl");

    await fs.writeFile(
      reqPath,
      [
        JSON.stringify({
          custom_id: "request-1",
          method: "POST",
          url: "/v1/chat/completions",
          body: { messages: [{ role: "user", content: "one" }] },
        }),
        JSON.stringify({
          custom_id: "request-2",
          method: "POST",
          url: "/v1/chat/completions",
          body: { messages: [{ role: "user", content: "two" }] },
        }),
        JSON.stringify({
          custom_id: "request-3",
          method: "POST",
          url: "/v1/chat/completions",
          body: { messages: [{ role: "user", content: "three" }] },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    await fs.writeFile(
      resPath,
      [
        JSON.stringify({
          custom_id: "request-1",
          response: {
            status_code: 200,
            body: {
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            },
          },
          error: null,
        }),
        JSON.stringify({
          custom_id: "request-2",
          response: null,
          error: { message: "Rate limit exceeded" },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    try {
      const pairOut = await withCapturedConsole(async () => {
        const code = await main(["batch", "status", reqPath, resPath], false);
        expect(code).toBe(0);
      });
      expect(pairOut).toContain("Batch Status: status_req.jsonl");
      expect(pairOut).toContain("Total Requests");
      expect(pairOut).toContain("3");
      expect(pairOut).toContain("Pending");
      expect(pairOut).toContain("request-2");
      expect(pairOut).toContain("Rate limit exceeded");

      // Results-only mode
      const resOnlyOut = await withCapturedConsole(async () => {
        const code = await main(["batch", "status", resPath], false);
        expect(code).toBe(0);
      });
      expect(resOnlyOut).toContain("Batch Status: status_res.jsonl");
      expect(resOnlyOut).toContain("request-2");
    } finally {
      await fs.rm(reqPath, { force: true });
      await fs.rm(resPath, { force: true });
    }
  });
});
