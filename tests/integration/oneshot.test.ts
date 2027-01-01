import fs from "node:fs/promises";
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

import * as llmNetwork from "../../src/libs/LLM/LLMNetwork.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupLlmFetchMock,
  setupTestEnvironment,
  SOURCE_FILE,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
} from "../testutils.ts";

/**
 * `os` one-shot requests: prompt plus `-i` context, the `os`-specific default
 * preset, `-E` variant auto-switch, and `-Y` system prompt. `-Y` goes through
 * `resolveFileContent`, so a value naming an existing file is read as a file.
 */
describe("OneShot Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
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

  test("handles default execution correctly (stdout)", async () => {
    const args = ["oneshot", "Please summarize the text", "-i", SOURCE_FILE];

    const output = await withCapturedConsole(async () => {
      await main(args, false);
    });

    expect(output).toContain("Mocked LLM Response");
    expect(output).toContain("Please summarize the text");
  });

  test("writes dummy output to outfile when specified", async () => {
    const args = [
      "oneshot",
      "Please summarize the text",
      "-i",
      SOURCE_FILE,
      "-o",
      testEnv.targetFile,
    ];

    await withCapturedConsole(async () => {
      await main(args, false);
    });

    const targetContent = await fs.readFile(testEnv.targetFile, "utf-8");
    expect(targetContent).toContain("Mocked LLM Response");
    expect(targetContent).toContain("Please summarize the text");
  });

  test("uses independent DEFAULT_MODEL_OS by default and displays it in help text", async () => {
    const helpOutput = await withCapturedConsole(async () => {
      await main(["oneshot", "--help"], false);
    });
    expect(helpOutput).toContain("(default: miniqwen)");

    const capturedModels: string[] = [];
    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
      const parsed = JSON.parse(options.body ?? "{}") as { model?: string };
      if (parsed.model) capturedModels.push(parsed.model);
      const mockJson = {
        id: "chatcmpl-os-default",
        object: "chat.completion",
        created: 1700000000,
        model: parsed.model ?? "mock-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          },
        ],
      };
      const encoder = new TextEncoder();
      const sseChunk = `data: ${JSON.stringify({
        choices: [{ delta: { role: "assistant", content: "OK" } }],
      })}\n\ndata: [DONE]\n\n`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk));
          controller.close();
        },
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(mockJson)),
        json: () => Promise.resolve(mockJson),
        body: stream,
      } as unknown as Response);
    });

    await withCapturedConsole(async () => {
      await main(["oneshot", "Hello default model", "-i", SOURCE_FILE], false);
    });
    expect(capturedModels[0]).toBe("default");

    await withCapturedConsole(async () => {
      await main(
        ["oneshot", "Hello override", "-i", SOURCE_FILE, "-p", "deepseek"],
        false,
      );
    });
    expect(capturedModels[1]).toBe("deepseek/deepseek-flash-latest");
  });

  test("supports --effort (-E) override, auto-switches to reasoning variant, and validates errors", async () => {
    const helpOutput = await withCapturedConsole(async () => {
      await main(["oneshot", "--help"], false);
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
        id: "chatcmpl-os-effort",
        object: "chat.completion",
        created: 1700000000,
        model: parsed.model ?? "qwenmoe",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          },
        ],
      };
      const encoder = new TextEncoder();
      const sseChunk = `data: ${JSON.stringify({
        choices: [{ delta: { role: "assistant", content: "OK" } }],
      })}\n\ndata: [DONE]\n\n`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk));
          controller.close();
        },
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(mockJson)),
        json: () => Promise.resolve(mockJson),
        body: stream,
      } as unknown as Response);
    });

    // Direct effort override on qwen (defaultReasoning: true)
    await withCapturedConsole(async () => {
      const code = await main(
        [
          "oneshot",
          "Check effort",
          "-i",
          SOURCE_FILE,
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

    // -r switches qwen to instruct, and --effort auto-switches back to reasoning
    await withCapturedConsole(async () => {
      const code = await main(
        [
          "oneshot",
          "Check effort auto-switch",
          "-i",
          SOURCE_FILE,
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

    // Invalid effort value fails fast
    const badEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "oneshot",
          "Check bad effort",
          "-i",
          SOURCE_FILE,
          "-p",
          "qwen",
          "--effort",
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
          "oneshot",
          "Check unsupported",
          "-i",
          SOURCE_FILE,
          "-p",
          "miniqwen",
          "-E",
          "low",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(noEffortOut).toContain("No compatible reasoning effort parameter");
  });

  test("supports -Y/--sysprompt override (inline text and file path)", async () => {
    const capturedMessages: Array<Array<{ role: string; content: string }>> =
      [];
    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
      const parsed = JSON.parse(options.body ?? "{}") as {
        messages?: Array<{ role: string; content: string }>;
      };
      if (parsed.messages) capturedMessages.push(parsed.messages);
      const mockJson = {
        id: "chatcmpl-os-sys",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          },
        ],
      };
      const encoder = new TextEncoder();
      const sseChunk = `data: ${JSON.stringify({
        choices: [{ delta: { role: "assistant", content: "OK" } }],
      })}\n\ndata: [DONE]\n\n`;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseChunk));
          controller.close();
        },
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(mockJson)),
        json: () => Promise.resolve(mockJson),
        body: stream,
      } as unknown as Response);
    });

    await withCapturedConsole(async () => {
      const code = await main(
        ["oneshot", "Hello", "-i", SOURCE_FILE, "-Y", "Return raw JSON only."],
        false,
      );
      expect(code).toBe(0);
    });

    expect(capturedMessages[0]?.[0]).toEqual({
      role: "system",
      content: "Return raw JSON only.",
    });

    const sysFile = `${testEnv.targetFile}.sys.txt`;
    await fs.writeFile(sysFile, "System from file", "utf-8");
    try {
      await withCapturedConsole(async () => {
        const code = await main(
          ["oneshot", "Hello again", "-i", SOURCE_FILE, "--sysprompt", sysFile],
          false,
        );
        expect(code).toBe(0);
      });
      expect(capturedMessages[1]?.[0]).toEqual({
        role: "system",
        content: "System from file",
      });
    } finally {
      await fs.rm(sysFile, { force: true });
    }
  });

  test("resolves apiKey as --apikey -> TELOCITYKEY -> preset apiKey, skipping empty config values", async () => {
    const savedEnv = process.env["TELOCITYKEY"];
    const capturedAuth: string[] = [];
    const baseImpl = vi.mocked(llmNetwork.llmFetch).getMockImplementation();
    expect(baseImpl).toBeDefined();
    vi.mocked(llmNetwork.llmFetch).mockImplementation((url, options) => {
      capturedAuth.push(options.headers?.["Authorization"] ?? "");
      return baseImpl!(url, options);
    });

    try {
      process.env["TELOCITYKEY"] = "env-key";

      // Explicit CLI overrides TELOCITYKEY and preset config.
      await withCapturedConsole(async () => {
        const code = await main(
          ["oneshot", "Hi", "-i", SOURCE_FILE, "-k", "cli-key"],
          false,
        );
        expect(code).toBe(0);
      });

      // Without -k, TELOCITYKEY is used even if preset apiKey is "".
      await withCapturedConsole(async () => {
        const code = await main(["oneshot", "Hi", "-i", SOURCE_FILE], false);
        expect(code).toBe(0);
      });

      expect(capturedAuth).toEqual(["Bearer cli-key", "Bearer env-key"]);
    } finally {
      if (savedEnv === undefined) {
        delete process.env["TELOCITYKEY"];
      } else {
        process.env["TELOCITYKEY"] = savedEnv;
      }
    }
  });
});
