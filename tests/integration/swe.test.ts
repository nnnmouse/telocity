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

import type { TrajectoryData } from "../../src/libs/agent/index.ts";

import { LocalEnvironment } from "../../src/libs/agent/index.ts";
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

interface MockToolCallSpec {
  id: string;
  name: string;
  arguments: string;
}

/**
 * SSE fixture for one agent turn: text/reasoning/tool calls on the first
 * delta, `usage` on the closing one, and `finish_reason` defaulting to
 * `tool_calls` when calls are present. The `json` body mirrors the stream.
 */
function buildChatSseResponse(options: {
  text?: string;
  reasoning?: string;
  toolCalls?: MockToolCallSpec[];
  usage?: Record<string, unknown>;
  finishReason?: string;
}) {
  const text = options.text ?? "";
  const toolCalls = options.toolCalls;
  const finishReason =
    options.finishReason ??
    (toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop");

  const delta: Record<string, unknown> = { role: "assistant" };
  if (options.reasoning) {
    delta["reasoning_content"] = options.reasoning;
  }
  if (text) {
    delta["content"] = text;
  }
  if (toolCalls && toolCalls.length > 0) {
    delta["tool_calls"] = toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }

  const chunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      ...(options.usage ? { usage: options.usage } : {}),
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

  const jsonBody = {
    id: "chatcmpl-swe-mock",
    object: "chat.completion",
    created: 1700000000,
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(options.reasoning
            ? { reasoning_content: options.reasoning }
            : {}),
          ...(toolCalls && toolCalls.length > 0
            ? {
                tool_calls: toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              }
            : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(options.usage ? { usage: options.usage } : {}),
  };

  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(chunks.join("")),
    json: () => Promise.resolve(jsonBody),
    body: stream,
  } as unknown as Response;
}

/**
 * SWE agent end-to-end: CLI validation, config defaults, and scripted tool
 * loops. `bash` is stubbed at `LocalEnvironment.prototype.execute`; a
 * `LimitsExceeded` run returns 0 from `main`; the trajectory status is real.
 */
describe("SWE Agent Command", () => {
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
    // `restoreAllMocks` drops the network fake, so re-arm it before the next
    // `main` call or the test reaches the real network.
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  test("displays help text with options, human default mode, and presets", async () => {
    const output = await withCapturedConsole(async () => {
      const code = await main(["swe", "--help"], false);
      expect(code).toBe(0);
    });

    expect(output).toContain("Usage: telocity swe");
    expect(output).toMatch(/\(default:\s+qwenswe\)/);
    expect(output).toMatch(/\(default:\s+human\)/);
    expect(output).toContain("--yolo");
    expect(output).toContain("--steplimit");
    expect(output).toContain("--costlimit");
    expect(output).toContain("--context");
    expect(output).toContain("fetch");
    expect(output).not.toContain("--whitelist");
  });

  test("is listed in global help and bash completions", async () => {
    const helpOut = await withCapturedConsole(async () => {
      await main(["help"], false);
    });
    expect(helpOut).toContain("swe");

    const compOut = await withCapturedConsole(async () => {
      await main(["scripts", "completions"], false);
    });
    expect(compOut).toContain("swe)");
    expect(compOut).toContain("human confirm yolo");
    expect(compOut).toContain("full truncate compact");
    expect(compOut).toContain("none minimal low medium high xhigh max");
    expect(compOut).not.toContain("--whitelist");
  });

  test("validates CLI options cleanly and rejects legacy completions endpoint", async () => {
    const badModeOut = await withCapturedConsole(async () => {
      const code = await main(["swe", "Fix bug", "--mode", "bogus"], false);
      expect(code).toBe(1);
    });
    expect(badModeOut).toContain("Invalid agent mode");

    const conflictOut = await withCapturedConsole(async () => {
      const code = await main(
        ["swe", "Fix bug", "--yolo", "--mode", "confirm"],
        false,
      );
      expect(code).toBe(1);
    });
    expect(conflictOut).toContain("Cannot combine --yolo");

    const ctxReqOut = await withCapturedConsole(async () => {
      const code = await main(
        ["swe", "Fix bug", "--yolo", "--context", "compact"],
        false,
      );
      expect(code).toBe(1);
    });
    expect(ctxReqOut).toContain("--contextwindow");

    // Default mode is "human", which requires interactive confirmation
    const nonInteractiveOut = await withCapturedConsole(async () => {
      const code = await main(["swe", "Fix bug"], false);
      expect(code).toBe(1);
    });
    expect(nonInteractiveOut).toContain("Interactive confirmation");

    const badEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        ["swe", "Fix bug", "--yolo", "--effort", "ultra"],
        false,
      );
      expect(code).toBe(1);
    });
    expect(badEffortOut).toContain("Invalid reasoning effort");

    const noEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        ["swe", "Fix bug", "--yolo", "-p", "miniqwen", "--effort", "low"],
        false,
      );
      expect(code).toBe(1);
    });
    expect(noEffortOut).toContain("No compatible reasoning effort parameter");

    // Reject legacy "completions" endpoint up front
    await reloadConfig();
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");
    const originalRaw = await fs.readFile(cfgPath, "utf-8");
    try {
      const diskCfg = JSON.parse(originalRaw) as {
        PARAM_CONFIGS: Record<
          string,
          { default?: { model: Record<string, unknown> } }
        >;
      };
      diskCfg.PARAM_CONFIGS["index"]!.default!.model["endpoint"] =
        "completions";
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
      await reloadConfig();

      const completionsOut = await withCapturedConsole(async () => {
        const code = await main(
          ["swe", "Fix bug", "--yolo", "-p", "index"],
          false,
        );
        expect(code).toBe(1);
      });
      expect(completionsOut).toContain("native tool calling");
      expect(completionsOut).toContain("completions");
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
    }
  });

  test("runs end-to-end unattended yolo loop with native tools + plain-text completion and writes trajectory JSON", async () => {
    const trajPath = path.join(testEnv.outDir, "swe_e2e.traj.json");
    const turns = [
      buildChatSseResponse({
        toolCalls: [
          {
            id: "call_hello",
            name: "bash",
            arguments: JSON.stringify({ command: "echo hello_from_agent" }),
          },
        ],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 20,
          total_tokens: 70,
          cost: 0.001,
        },
      }),
      buildChatSseResponse({
        text: "All done!",
        usage: {
          prompt_tokens: 50,
          completion_tokens: 20,
          total_tokens: 70,
          cost: 0.001,
        },
      }),
    ];
    let turnIdx = 0;

    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
      const parsed = JSON.parse(options.body ?? "{}") as {
        tools?: Array<{ function?: { name: string } }>;
        messages?: Array<{
          role: string;
          content: string;
          tool_call_id?: string;
        }>;
      };
      expect(parsed.tools?.map((t) => t.function?.name)).toEqual([
        "bash",
        "read",
        "edit",
        "write",
        "fetch",
      ]);
      if (turnIdx === 1) {
        const lastMsg = parsed.messages?.[parsed.messages.length - 1];
        expect(lastMsg?.role).toBe("tool");
        expect(lastMsg?.tool_call_id).toBe("call_hello");
        expect(lastMsg?.content).toContain("hello_from_agent");
      }
      return Promise.resolve(turns[turnIdx++] ?? turns[turns.length - 1]!);
    });

    const execSpy = vi
      .spyOn(LocalEnvironment.prototype, "execute")
      .mockResolvedValue({
        output: "hello_from_agent\n",
        returncode: 0,
        exceptionInfo: "",
      });

    const output = await withCapturedConsole(async () => {
      const code = await main(
        [
          "swe",
          "Say hello and finish",
          "--yolo",
          "--exitimmediately",
          "-o",
          trajPath,
        ],
        false,
      );
      expect(code).toBe(0);
    });

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(output).toContain("Submitted");
    expect(output).toContain("Saved trajectory");

    const traj = JSON.parse(
      await fs.readFile(trajPath, "utf-8"),
    ) as TrajectoryData;
    expect(traj.trajectory_format).toBe("mini-swe-agent-1.1");
    expect(traj.info.exit_status).toBe("Submitted");
    expect(traj.info.submission).toBe("All done!");
    expect(traj.info.config.model?.["params_key"]).toBe("qwenswe");
    expect(traj.info.config.model?.["model_name"]).toBe("qwenmoe");
    expect(traj.info.model_stats.api_calls).toBe(2);
    expect(traj.info.model_stats.total_tokens).toBe(140);
    expect(traj.info.model_stats.instance_cost).toBeCloseTo(0.002);
  });

  test("stops with LimitsExceeded when steplimit is reached", async () => {
    const trajPath = path.join(testEnv.outDir, "swe_limit.traj.json");

    vi.spyOn(llmNetwork, "llmFetch").mockImplementation(() =>
      Promise.resolve(
        buildChatSseResponse({
          toolCalls: [
            {
              id: "call_loop",
              name: "bash",
              arguments: JSON.stringify({ command: "echo step" }),
            },
          ],
        }),
      ),
    );

    vi.spyOn(LocalEnvironment.prototype, "execute").mockResolvedValue({
      output: "step\n",
      returncode: 0,
      exceptionInfo: "",
    });

    const output = await withCapturedConsole(async () => {
      const code = await main(
        ["swe", "Infinite task", "--yolo", "--steplimit", "1", "-o", trajPath],
        false,
      );
      // `swe` marks LimitsExceeded as a failed run via `exitOne()`; once
      // `main` propagates command failures, the returned code is 1 too.
      expect(code).toBe(1);
    });

    expect(output).toContain("LimitsExceeded");
    const traj = JSON.parse(
      await fs.readFile(trajPath, "utf-8"),
    ) as TrajectoryData;
    expect(traj.info.exit_status).toBe("LimitsExceeded");
    expect(traj.info.model_stats.api_calls).toBe(1);
  });

  test("reads metadata.contextWindow and top-level SWE defaults from config.json and applies --effort heuristic", async () => {
    const trajPath = path.join(testEnv.outDir, "swe_cfg_defaults.traj.json");
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");

    await reloadConfig();
    const originalRaw = await fs.readFile(cfgPath, "utf-8");
    try {
      const parsedCfg = JSON.parse(originalRaw) as {
        SWE?: Record<string, unknown>;
        PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
      };
      parsedCfg.PARAM_CONFIGS["qwen"]!.metadata["contextWindow"] = 32768;
      parsedCfg.SWE = {
        mode: "yolo",
        stepLimit: 5,
        costLimit: 0,
        contextMode: "compact",
        confirmExit: false,
        outputPath: trajPath,
        extraInstructions: "Global extra note for local model.",
        platformInstructions: {
          win32: "Windows-specific note using {{ .TempDir }}.",
          linux: "Linux-specific note.",
          darwin: "macOS-specific note.",
        },
      };
      await fs.writeFile(cfgPath, JSON.stringify(parsedCfg, null, 2), "utf-8");

      let capturedChatTemplateKwargs: unknown;
      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
        const body = JSON.parse(options.body ?? "{}") as {
          chat_template_kwargs?: unknown;
        };
        capturedChatTemplateKwargs = body.chat_template_kwargs;
        return Promise.resolve(
          buildChatSseResponse({ text: "Configured via JSON!" }),
        );
      });

      // Notice: NO --yolo, NO --context, NO --contextwindow, NO -o, NO --exitimmediately passed on CLI!
      await withCapturedConsole(async () => {
        const code = await main(
          [
            "swe",
            "Run using personal JSON defaults",
            "-p",
            "qwen",
            "-E",
            "low",
          ],
          false,
        );
        expect(code).toBe(0);
      });

      expect(capturedChatTemplateKwargs).toEqual({
        enable_thinking: true,
        reasoning_effort: "low",
      });

      const traj = JSON.parse(
        await fs.readFile(trajPath, "utf-8"),
      ) as TrajectoryData;
      expect(traj.info.exit_status).toBe("Submitted");
      expect(traj.info.submission).toBe("Configured via JSON!");
      expect(traj.info.config.agent["mode"]).toBe("yolo");
      expect(traj.info.config.agent["context_mode"]).toBe("compact");
      expect(traj.info.config.model?.["context_window"]).toBe(32768);
      const initialPrompt = traj.messages[1]?.content ?? "";
      expect(initialPrompt).toContain("## Additional Instructions");
      expect(initialPrompt).toContain("Global extra note for local model.");
      if (process.platform === "win32") {
        expect(initialPrompt).toContain("Windows-specific note using ");
        expect(initialPrompt).not.toContain("{{ .TempDir }}");
      }
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
    }
  });

  test("preserves reasoning across turns alongside native 5-tool calling only when metadata.preserveReasoning is true", async () => {
    await reloadConfig();
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");
    const originalRaw = await fs.readFile(cfgPath, "utf-8");

    const runWithPreserve = async (preserveReasoning: boolean) => {
      const diskCfg = JSON.parse(originalRaw) as {
        PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
      };
      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["preserveReasoning"] =
        preserveReasoning;
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
      await reloadConfig();

      const capturedBodies: Array<{
        tools?: Array<{ type: string; function?: { name: string } }>;
        messages?: Array<{
          role: string;
          reasoning_content?: string;
          tool_call_id?: string;
          tool_calls?: Array<{ id: string; function: { name: string } }>;
        }>;
      }> = [];
      let callIdx = 0;
      const scripted = [
        buildChatSseResponse({
          reasoning: "first turn reasoning",
          toolCalls: [
            {
              id: "call_step1",
              name: "bash",
              arguments: JSON.stringify({ command: "echo step1" }),
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 30,
            total_tokens: 130,
          },
        }),
        buildChatSseResponse({
          reasoning: "second turn reasoning",
          text: "All verified and done.",
          usage: {
            prompt_tokens: 120,
            completion_tokens: 20,
            total_tokens: 140,
          },
        }),
      ];

      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
        capturedBodies.push(JSON.parse(options.body ?? "{}"));
        return Promise.resolve(scripted[callIdx++]!);
      });

      vi.spyOn(LocalEnvironment.prototype, "execute").mockResolvedValue({
        output: "step1\n",
        returncode: 0,
        exceptionInfo: "",
      });

      await withCapturedConsole(async () => {
        const code = await main(
          ["swe", "Two-turn reasoning check", "-p", "qwen", "-y", "-e"],
          false,
        );
        expect(code).toBe(0);
      });

      return capturedBodies;
    };

    try {
      const disabledBodies = await runWithPreserve(false);
      expect(disabledBodies[0]?.tools?.map((t) => t.function?.name)).toEqual([
        "bash",
        "read",
        "edit",
        "write",
        "fetch",
      ]);
      const turn2Disabled = disabledBodies[1]?.messages?.find(
        (m) => m.role === "assistant",
      );
      expect(turn2Disabled?.reasoning_content).toBeUndefined();
      expect(turn2Disabled?.tool_calls?.[0]?.id).toBe("call_step1");

      vi.restoreAllMocks();
      setupLlmFetchMock();

      const enabledBodies = await runWithPreserve(true);
      const turn2Messages = enabledBodies[1]?.messages ?? [];
      const assistantMsg = turn2Messages.find((m) => m.role === "assistant");
      const toolMsg = turn2Messages.find((m) => m.role === "tool");
      expect(assistantMsg?.reasoning_content).toBe("first turn reasoning");
      expect(assistantMsg?.tool_calls?.[0]?.id).toBe("call_step1");
      expect(toolMsg?.tool_call_id).toBe("call_step1");
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
    }
  });

  test("enables image support via --image flag or metadata.imageSupport and adapts prompt + tool payloads", async () => {
    await reloadConfig();
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");
    const originalRaw = await fs.readFile(cfgPath, "utf-8");
    const imgDir = await fs.mkdtemp(path.join(testEnv.tmpDir, "swe-img-"));
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const pngPath = path.join(imgDir, "ui.png");
    await fs.writeFile(pngPath, pngBytes);

    const runSwe = async (args: string[]) => {
      const bodies: Array<{
        messages?: Array<{
          role: string;
          content:
            | string
            | Array<{
                type: string;
                text?: string;
                image_url?: { url: string };
              }>;
        }>;
      }> = [];
      let callIdx = 0;
      const scripted = [
        buildChatSseResponse({
          toolCalls: [
            {
              id: "call_read_img",
              name: "read",
              arguments: JSON.stringify({ path: "ui.png" }),
            },
          ],
        }),
        buildChatSseResponse({ text: "Inspected image." }),
      ];
      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
        bodies.push(JSON.parse(options.body ?? "{}"));
        return Promise.resolve(scripted[callIdx++]!);
      });
      await withCapturedConsole(async () => {
        const code = await main(
          [
            "swe",
            "Inspect ui.png",
            "-p",
            "qwen",
            "--cwd",
            imgDir,
            "-y",
            "-e",
            ...args,
          ],
          false,
        );
        expect(code).toBe(0);
      });
      return bodies;
    };

    try {
      // Default (metadata unset): disabled
      const unsetDiskCfg = JSON.parse(originalRaw) as {
        PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
      };
      delete unsetDiskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"];
      await fs.writeFile(
        cfgPath,
        JSON.stringify(unsetDiskCfg, null, 2),
        "utf-8",
      );
      await reloadConfig();

      const offBodies = await runSwe([]);
      expect(offBodies[0]?.messages?.[0]?.content).toContain(
        "Image support is disabled",
      );
      expect(offBodies[0]?.messages?.[1]?.content).toContain(
        "Image support: disabled",
      );
      expect(
        offBodies[1]?.messages?.some((m) => Array.isArray(m.content)),
      ).toBe(false);

      vi.restoreAllMocks();
      setupLlmFetchMock();

      // CLI flag --image: enabled
      const cliBodies = await runSwe(["--image"]);
      expect(cliBodies[0]?.messages?.[0]?.content).toContain(
        "visually inspect a supported local image file",
      );
      expect(cliBodies[0]?.messages?.[1]?.content).toContain(
        "Image support: enabled",
      );
      const imgUserMsg = cliBodies[1]?.messages?.find(
        (m) => m.role === "user" && Array.isArray(m.content),
      );
      expect(imgUserMsg).toBeDefined();
      if (imgUserMsg && Array.isArray(imgUserMsg.content)) {
        expect(imgUserMsg.content[1]).toEqual({
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${pngBytes.toString("base64")}`,
          },
        });
      }

      vi.restoreAllMocks();
      setupLlmFetchMock();

      // metadata.imageSupport: true (without CLI flag)
      const diskCfg = JSON.parse(originalRaw) as {
        PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
      };
      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"] = true;
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
      await reloadConfig();

      const metaBodies = await runSwe([]);
      expect(metaBodies[0]?.messages?.[0]?.content).toContain(
        "visually inspect a supported local image file",
      );
      expect(
        metaBodies[1]?.messages?.some(
          (m) => m.role === "user" && Array.isArray(m.content),
        ),
      ).toBe(true);
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
      await fs.rm(imgDir, { recursive: true, force: true });
    }
  });
});
