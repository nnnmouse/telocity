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

import { TerminalAgentUI } from "../../src/libs/agent/interactive.ts";
import { loadChatLog } from "../../src/libs/chat/index.ts";
import { reloadConfig } from "../../src/libs/core/index.ts";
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
 * SSE fixture for one chat turn. `usage` rides the final chunk (where OpenAI
 * reports token counts) and `reasoning` the first delta as
 * `reasoning_content`; persisted stats and replay assertions depend on both.
 */
function buildChatSseResponse(content: string, reasoning?: string) {
  const delta: Record<string, unknown> = {
    role: "assistant",
    content,
  };
  if (reasoning !== undefined) {
    delta["reasoning_content"] = reasoning;
  }
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(chunks.join("")),
    body: stream,
  } as unknown as Response;
}

/**
 * Chat REPL lifecycle over the append-only chat log: new log, resume from
 * the persisted `telocity` snapshot, and `-e` export. `SNAPSHOT_MODEL_KEYS`
 * must keep mirroring the model fields or resume silently uses preset defaults.
 */
describe("Chat Command integration tests", () => {
  let testEnv: TestEnvironment;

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
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  test("displays help text, global help entry, and bash completions", async () => {
    const output = await withCapturedConsole(async () => {
      const code = await main(["chat", "--help"], false);
      expect(code).toBe(0);
    });
    expect(output).toContain("Usage: telocity chat");
    expect(output).toContain("--sysprompt");
    expect(output).toContain("--params");
    expect(output).toContain("--reason");
    expect(output).toContain("--effort");

    const helpOut = await withCapturedConsole(async () => {
      await main(["help"], false);
    });
    expect(helpOut).toContain("chat");

    const compOut = await withCapturedConsole(async () => {
      await main(["scripts", "completions"], false);
    });
    expect(compOut).toContain("chat)");
  });

  test("fails when positional chat log path is missing", async () => {
    const output = await withCapturedConsole(async () => {
      const code = await main(["chat"], false);
      expect(code).toBe(1);
    });
    expect(output).toContain("chat log JSONL file path is required");
  });

  test("creates a chat log with reasoning and telocity metadata, then resumes it", async () => {
    const logPath = path.join(testEnv.outDir, "e2e_chat.jsonl");
    await reloadConfig();
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");
    const originalRaw = await fs.readFile(cfgPath, "utf-8");
    const diskCfg = JSON.parse(originalRaw) as {
      PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
    };
    diskCfg.PARAM_CONFIGS["qwen"]!.metadata["preserveReasoning"] = true;
    await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
    await reloadConfig();

    try {
      const capturedBodies: Array<{
        messages?: Array<{
          role: string;
          content: string;
          reasoning_content?: string;
        }>;
      }> = [];

      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
        const body = JSON.parse(options.body ?? "{}") as {
          messages?: Array<{
            role: string;
            content: string;
            reasoning_content?: string;
          }>;
        };
        capturedBodies.push(body);
        if (capturedBodies.length === 1) {
          return Promise.resolve(
            buildChatSseResponse("First reply", "first reasoning"),
          );
        }
        return Promise.resolve(
          buildChatSseResponse("Second reply", "second reasoning"),
        );
      });

      vi.spyOn(TerminalAgentUI.prototype, "isInteractiveInput").mockReturnValue(
        true,
      );

      const firstInputs = ["/sp You are a pirate.", "Ahoy!", "/q"];
      const promptSpy = vi
        .spyOn(TerminalAgentUI.prototype, "prompt")
        .mockImplementation(() => Promise.resolve(firstInputs.shift() ?? null));

      const out1 = await withCapturedConsole(async () => {
        const code = await main(
          [
            "chat",
            logPath,
            "-p",
            "qwen",
            "-u",
            "http://127.0.0.1:9999/v1/chat/completions",
          ],
          false,
        );
        expect(code).toBe(0);
      });

      expect(out1).toContain("New chat started");
      expect(out1).toContain("/sp");

      const afterFirst = await loadChatLog(logPath);
      expect(afterFirst.data.telocity.paramsKey).toBe("qwen");
      expect(afterFirst.data.telocity.useReasoning).toBe(true);
      expect(afterFirst.data.telocity.preserveReasoning).toBe(true);
      expect(afterFirst.data.messages).toHaveLength(3);
      expect(afterFirst.data.messages[0]?.role).toBe("system");
      expect(afterFirst.data.messages[2]?.extra?.reasoning?.unencrypted).toBe(
        "first reasoning",
      );

      // Resume without -p/-u: the saved preset key and url are reused;
      // preserveReasoning here comes from the live preset metadata, not the snapshot.
      const secondInputs = ["Tell me more", "/q"];
      promptSpy.mockImplementation(() =>
        Promise.resolve(secondInputs.shift() ?? null),
      );

      const out2 = await withCapturedConsole(async () => {
        const code = await main(["chat", logPath], false);
        expect(code).toBe(0);
      });

      expect(out2).toContain("Resumed chat");
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[1]?.messages?.[0]).toEqual({
        role: "system",
        content: "You are a pirate.",
      });
      expect(capturedBodies[1]?.messages?.[2]?.reasoning_content).toBe(
        "first reasoning",
      );

      const afterSecond = await loadChatLog(logPath);
      expect(afterSecond.data.messages).toHaveLength(5);
      expect(afterSecond.data.stats.apiCalls).toBe(2);
      expect(afterSecond.data.stats.totalTokens).toBe(40);
      expect(afterSecond.data.messages[4]?.extra?.reasoning?.unencrypted).toBe(
        "second reasoning",
      );

      // Verify every physical JSONL line parses cleanly and carries telocity metadata
      const rawLines = (await fs.readFile(logPath, "utf-8")).trim().split("\n");
      expect(rawLines).toHaveLength(5);
      for (const line of rawLines) {
        const parsed = JSON.parse(line) as {
          telocity?: { paramsKey?: string };
        };
        expect(parsed.telocity?.paramsKey).toBe("qwen");
      }
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
    }
  });

  test("rejects invalid JSONL chat log", async () => {
    const badPath = path.join(testEnv.outDir, "corrupt_chat.jsonl");
    await fs.writeFile(badPath, "{invalid", "utf-8");

    vi.spyOn(TerminalAgentUI.prototype, "isInteractiveInput").mockReturnValue(
      true,
    );

    const out = await withCapturedConsole(async () => {
      const code = await main(["chat", badPath], false);
      expect(code).toBe(1);
    });
    expect(out).toContain("Invalid chat log JSONL");
  });

  test("exports chat JSONL log to Markdown non-interactively (stdout, file, and -r reasoning)", async () => {
    const logPath = path.join(testEnv.outDir, "export_chat.jsonl");
    const mdOutPath = path.join(testEnv.outDir, "export_chat.md");

    await fs.writeFile(
      logPath,
      [
        JSON.stringify({
          role: "user",
          content: "Explain closures briefly.",
          chat_format: "telocity-chat-jsonl-1.0",
          telocity: {
            version: 1,
            paramsKey: "qwen",
            useReasoning: true,
            preserveReasoning: false,
          },
        }),
        JSON.stringify({
          role: "assistant",
          content: "A closure captures its lexical scope.",
          extra: {
            reasoning: { unencrypted: "Think about lexical environments." },
            usage: { totalTokens: 42 },
            cost: 0.0012,
          },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    // Non-interactive stdout export (without reasoning by default)
    const stdoutMd = await withCapturedConsole(async () => {
      const code = await main(["chat", logPath, "-e"], false);
      expect(code).toBe(0);
    });
    expect(stdoutMd).toContain("# Chat Log");
    expect(stdoutMd).toContain("## User");
    expect(stdoutMd).toContain("Explain closures briefly.");
    expect(stdoutMd).toContain("## Assistant");
    expect(stdoutMd).toContain("A closure captures its lexical scope.");
    expect(stdoutMd).not.toContain("Think about lexical environments.");

    // File export with -r includes reasoning inside <details>
    await withCapturedConsole(async () => {
      const code = await main(
        ["chat", logPath, "-e", "-r", "-o", mdOutPath],
        false,
      );
      expect(code).toBe(0);
    });
    const fileMd = await fs.readFile(mdOutPath, "utf-8");
    expect(fileMd).toContain("<details>");
    expect(fileMd).toContain("Think about lexical environments.");
    expect(fileMd).toContain("A closure captures its lexical scope.");

    // Fails with TARGET_EXISTS if output file already exists
    const existsOut = await withCapturedConsole(async () => {
      const code = await main(["chat", logPath, "-e", mdOutPath], false);
      expect(code).toBe(1);
    });
    expect(existsOut).toContain("already exists");
  });
});
