/**
 * Chat-session unit coverage: log recovery (`loadChatLog`), the slash-command
 * turn loop, terminal streaming parity with `oneshot`, OpenRouter session-id
 * reuse across resume, and `/img` staging/rollback.
 *
 * Logs and test files live under the temp tree from `setupTestEnvironment`,
 * which redirects `STATE_DIR`; `configInit` loads config before that
 * redirect, and every controller keeps `reloadFromDisk: false`. Tests edit
 * `PARAM_CONFIGS.qwen` metadata in place and restore it in `finally`.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import type { AgentUI } from "../../src/libs/agent/index.ts";
import type { ChatTelocityMeta } from "../../src/libs/chat/index.ts";

import {
  CHAT_LOG_FORMAT,
  ChatPresetController,
  ChatTerminalUI,
  InteractiveChat,
  loadChatLog,
  saveChatLog,
} from "../../src/libs/chat/index.ts";
import {
  config as appConfig,
  configInit,
  createError,
  x,
} from "../../src/libs/core/index.ts";
import * as llmNetwork from "../../src/libs/LLM/LLMNetwork.ts";
import { TerminalStreamer } from "../../src/libs/LLM/LLMOutputStreamer.ts";
import { llmRuntimeFlags } from "../../src/libs/LLM/runtimeFlags.ts";
import {
  initTest,
  setupLlmFetchMock,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * Canned `AgentUI` for driving `InteractiveChat` without a TTY. It always
 * reports interactive input and ignores prompt text. `answers` feeds every
 * `prompt` call, including the nested `/sp` value prompt, so the scripted
 * order includes those; `multilineAnswers` feeds `promptMultiline`. Each
 * queue shifts one entry per call and returns `null` when exhausted; at the
 * turn prompt `null` means end of input. `rawWrites` is recorded but never
 * asserted.
 */
class MockChatUI implements AgentUI {
  public readonly printed: string[] = [];
  public readonly rawWrites: string[] = [];
  private readonly answers: Array<string | null>;
  private readonly multilineAnswers: Array<string | null>;

  public constructor(
    answers: Array<string | null> = [],
    options: { multilineAnswers?: Array<string | null> } = {},
  ) {
    this.answers = [...answers];
    this.multilineAnswers = [...(options.multilineAnswers ?? [])];
  }

  public isInteractiveInput(): boolean {
    return true;
  }

  public print(text: string): void {
    this.printed.push(text);
  }

  public async writeRaw(text: string): Promise<void> {
    this.rawWrites.push(text);
    await Promise.resolve();
  }

  public async prompt(_promptText: string): Promise<string | null> {
    await Promise.resolve();
    if (this.answers.length === 0) return null;
    return this.answers.shift() ?? null;
  }

  public async promptMultiline(_promptText: string): Promise<string | null> {
    await Promise.resolve();
    if (this.multilineAnswers.length === 0) return null;
    return this.multilineAnswers.shift() ?? null;
  }
}

/**
 * Minimal chat-completions SSE body: one content delta, a terminal
 * `finish_reason` chunk with optional `usage`, then `[DONE]`. The
 * `reasoningDetails` option is wired in but no caller here supplies it.
 */
function buildSseResponse(options: {
  content: string;
  reasoning?: string;
  reasoningDetails?: Array<Record<string, unknown>>;
  usage?: Record<string, unknown>;
}) {
  const delta: Record<string, unknown> = {
    role: "assistant",
    content: options.content,
  };
  if (options.reasoning !== undefined) {
    delta["reasoning_content"] = options.reasoning;
  }
  if (options.reasoningDetails !== undefined) {
    delta["reasoning_details"] = options.reasoningDetails;
  }

  const chunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(options.usage ? { usage: options.usage } : {}),
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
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

describe("Chat subsystem unit tests", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    await configInit(false);
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  afterEach(() => {
    // `restoreAllMocks` drops the `llmFetch` spy installed by `initTest` in
    // `beforeAll`, so re-arm the fake afterwards; the opposite order would
    // uninstall the fresh spy.
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  test("loadChatLog handles missing, empty, valid, directory, and invalid files", async () => {
    const missingPath = path.join(testEnv.outDir, "missing_chat.jsonl");
    const missing = await loadChatLog(missingPath);
    expect(missing.existed).toBe(false);
    expect(missing.wasEmpty).toBe(true);
    expect(missing.data.chat_format).toBe(CHAT_LOG_FORMAT);
    expect(missing.data.messages).toEqual([]);

    const emptyPath = path.join(testEnv.outDir, "empty_chat.jsonl");
    await fs.writeFile(emptyPath, "   \n", "utf-8");
    const empty = await loadChatLog(emptyPath);
    expect(empty.existed).toBe(true);
    expect(empty.wasEmpty).toBe(true);
    expect(empty.data.messages).toEqual([]);

    const invalidPath = path.join(testEnv.outDir, "bad_chat.jsonl");
    await fs.writeFile(invalidPath, "{not json", "utf-8");
    await expect(loadChatLog(invalidPath)).rejects.toThrow();

    await expect(loadChatLog(testEnv.outDir)).rejects.toThrow();

    const validPath = path.join(testEnv.outDir, "valid_chat.jsonl");
    await saveChatLog(validPath, {
      chat_format: CHAT_LOG_FORMAT,
      telocity: {
        version: 1,
        paramsKey: "qwen",
        useReasoning: true,
        preserveReasoning: true,
        url: "http://127.0.0.1:9999/v1/chat/completions",
        endpoint: "chatcompletions",
      },
      stats: { apiCalls: 1, totalTokens: 42, cost: 0.01 },
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "hello",
          extra: {
            reasoning: { unencrypted: "thinking..." },
            reasoningPreserved: true,
            usage: { totalTokens: 42 },
            cost: 0.01,
          },
        },
      ],
    });

    const loaded = await loadChatLog(validPath);
    expect(loaded.existed).toBe(true);
    expect(loaded.wasEmpty).toBe(false);
    expect(loaded.data.messages).toHaveLength(2);
    expect(loaded.data.messages[1]?.extra?.reasoning?.unencrypted).toBe(
      "thinking...",
    );
    expect(loaded.data.telocity.paramsKey).toBe("qwen");
    expect(loaded.data.stats.totalTokens).toBe(42);
    expect(loaded.data.stats.apiCalls).toBe(1);
    expect(loaded.data.stats.cost).toBeCloseTo(0.01);

    // Append a newer meta record WITHOUT trailing newline to verify:
    // 1) last line's telocity wins on restore
    // 2) needsNewlinePrefix is true when EOF lacks '\n'
    await fs.appendFile(
      validPath,
      JSON.stringify({
        type: "meta",
        chat_format: CHAT_LOG_FORMAT,
        telocity: {
          version: 1,
          paramsKey: "qwen",
          useReasoning: false,
          preserveReasoning: false,
          effort: "low",
        },
      }),
      "utf-8",
    );
    const reloaded = await loadChatLog(validPath);
    expect(reloaded.needsNewlinePrefix).toBe(true);
    expect(reloaded.data.telocity.useReasoning).toBe(false);
    expect(reloaded.data.telocity.effort).toBe("low");
  });

  test("new chat prompts commands, handles /sp inline, multiline, file, clear, and /m input", async () => {
    const logPath = path.join(testEnv.outDir, "interactive_sp.json");
    const sysFile = path.join(testEnv.outDir, "sys.txt");
    await fs.writeFile(sysFile, "System from file", "utf-8");

    const capturedBodies: Array<{
      messages?: Array<{ role: string; content: string }>;
    }> = [];
    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, opts) => {
      capturedBodies.push(
        JSON.parse(opts.body ?? "{}") as {
          messages?: Array<{ role: string; content: string }>;
        },
      );
      return Promise.resolve(
        buildSseResponse({
          content: "Sure!",
          reasoning: "internal thought",
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        }),
      );
    });

    const controller = new ChatPresetController({
      paramsKey: "qwen",
      reloadFromDisk: false,
      cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
    });

    try {
      const ui = new MockChatUI(
        [
          "/h",
          "/sp",
          "/m",
          `/sp ${sysFile}`,
          "/sp clear",
          "/sp Be concise and direct.",
          "/m",
          "/status",
          "/history",
          "/q",
        ],
        {
          multilineAnswers: [
            "Line 1 system\nLine 2 system",
            "Hello\nmultiline user",
          ],
        },
      );

      const chat = new InteractiveChat({
        logPath,
        controller,
        ui,
        isNewChat: true,
        enableSignalHandling: false,
      });

      const result = await chat.run();
      expect(result.turns).toBe(1);
      expect(ui.printed.some((p) => p.includes("/sp"))).toBe(true);
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.messages).toEqual([
        { role: "system", content: "Be concise and direct." },
        { role: "user", content: "Hello\nmultiline user" },
      ]);

      const saved = await loadChatLog(logPath);
      expect(saved.data.messages).toHaveLength(3);
      expect(saved.data.messages[0]?.role).toBe("system");
      expect(saved.data.messages[0]?.content).toBe("Be concise and direct.");
      expect(saved.data.messages[2]?.role).toBe("assistant");
      expect(saved.data.messages[2]?.extra?.reasoning?.unencrypted).toBe(
        "internal thought",
      );
      expect(
        (saved.data.telocity as unknown as Record<string, unknown>)["apiKey"],
      ).toBeUndefined();
    } finally {
      await controller.shutdown();
    }
  });

  test("honors preset metadata.preserveReasoning strictly when sending history", async () => {
    const preset = appConfig.PARAM_CONFIGS["qwen"];
    expect(preset).toBeDefined();
    const origPreserve = preset!.metadata.preserveReasoning;
    const origDefaultReasoning = preset!.metadata.defaultReasoning;

    try {
      // Enable reasoning by default and set preserveReasoning = true
      preset!.metadata.defaultReasoning = true;
      preset!.metadata.preserveReasoning = true;

      const capturedTrue: Array<{
        messages?: Array<{ role: string; reasoning_content?: string }>;
      }> = [];
      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, opts) => {
        capturedTrue.push(
          JSON.parse(opts.body ?? "{}") as {
            messages?: Array<{ role: string; reasoning_content?: string }>;
          },
        );
        return Promise.resolve(
          buildSseResponse({ content: "reply", reasoning: "chain-1" }),
        );
      });

      const history = [
        { role: "user" as const, content: "q1" },
        {
          role: "assistant" as const,
          content: "a1",
          extra: {
            reasoning: { unencrypted: "saved-thought-1" },
            reasoningPreserved: true,
          },
        },
      ];

      const ctrlTrue = new ChatPresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
      });
      try {
        const chatTrue = new InteractiveChat({
          logPath: path.join(testEnv.outDir, "preserve_true.json"),
          controller: ctrlTrue,
          ui: new MockChatUI([]),
          initialMessages: history,
          enableSignalHandling: false,
        });
        await chatTrue.sendTurn("q2");
      } finally {
        await ctrlTrue.shutdown();
      }

      expect(capturedTrue[0]?.messages?.[1]?.reasoning_content).toBe(
        "saved-thought-1",
      );

      // Now set preserveReasoning = false: reasoning is still saved in log, NOT re-sent
      preset!.metadata.preserveReasoning = false;
      const capturedFalse: Array<{
        messages?: Array<{ role: string; reasoning_content?: string }>;
      }> = [];
      vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, opts) => {
        capturedFalse.push(
          JSON.parse(opts.body ?? "{}") as {
            messages?: Array<{ role: string; reasoning_content?: string }>;
          },
        );
        return Promise.resolve(
          buildSseResponse({ content: "reply2", reasoning: "chain-2" }),
        );
      });

      const logFalse = path.join(testEnv.outDir, "preserve_false.json");
      const ctrlFalse = new ChatPresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
      });
      try {
        const chatFalse = new InteractiveChat({
          logPath: logFalse,
          controller: ctrlFalse,
          ui: new MockChatUI([]),
          initialMessages: history,
          enableSignalHandling: false,
        });
        await chatFalse.sendTurn("q2");
      } finally {
        await ctrlFalse.shutdown();
      }

      expect(
        capturedFalse[0]?.messages?.[1]?.reasoning_content,
      ).toBeUndefined();
      const savedFalse = await loadChatLog(logFalse);
      expect(savedFalse.data.telocity.preserveReasoning).toBe(false);
      // Append-only mode writes only the new turn [q2, a2] to a fresh log file
      expect(savedFalse.data.messages).toHaveLength(2);
      expect(savedFalse.data.messages[1]?.extra?.reasoning?.unencrypted).toBe(
        "chain-2",
      );
      expect(savedFalse.data.messages[1]?.extra?.reasoningPreserved).toBe(
        false,
      );
    } finally {
      preset!.metadata.preserveReasoning = origPreserve;
      preset!.metadata.defaultReasoning = origDefaultReasoning;
    }
  });

  test("resumes from stored telocity snapshot when saved preset no longer exists", async () => {
    const logPath = path.join(testEnv.outDir, "snapshot_resume.json");
    await saveChatLog(logPath, {
      chat_format: CHAT_LOG_FORMAT,
      telocity: {
        version: 1,
        paramsKey: "deleted_preset_name",
        useReasoning: false,
        preserveReasoning: false,
        url: "http://127.0.0.1:8888/v1/chat/completions",
        endpoint: "chatcompletions",
        model: [true, "snapshot-model-1"],
        temperature: [true, 0.3],
      },
      stats: { apiCalls: 1, totalTokens: 10, cost: 0 },
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hey" },
      ],
    });

    const loaded = await loadChatLog(logPath);
    let capturedUrl = "";
    let capturedBody: { model?: string; temperature?: number } = {};
    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((url, opts) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(opts.body ?? "{}") as {
        model?: string;
        temperature?: number;
      };
      return Promise.resolve(buildSseResponse({ content: "still works" }));
    });

    const ctrl = new ChatPresetController({
      paramsKey: loaded.data.telocity.paramsKey!,
      explicitParams: false,
      savedMeta: loaded.data.telocity,
      reloadFromDisk: false,
    });
    try {
      expect(ctrl.getStatus().usingSnapshotFallback).toBe(true);
      const chat = new InteractiveChat({
        logPath,
        controller: ctrl,
        ui: new MockChatUI(["/q"]),
        initialMessages: loaded.data.messages,
        initialStats: loaded.data.stats,
        enableSignalHandling: false,
      });
      await chat.sendTurn("next");
      expect(capturedUrl).toBe("http://127.0.0.1:8888/v1/chat/completions");
      expect(capturedBody.model).toBe("snapshot-model-1");
      expect(capturedBody.temperature).toBe(0.3);
    } finally {
      await ctrl.shutdown();
    }
  });

  test("handles /r, /e, and ABORT_ERR gracefully without leaving orphan user message", async () => {
    const logPath = path.join(testEnv.outDir, "controls.json");
    const ctrl = new ChatPresetController({
      paramsKey: "qwen",
      reloadFromDisk: false,
      cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
    });

    try {
      const ui = new MockChatUI(["/r on", "/e low", "/q"]);
      const chat = new InteractiveChat({
        logPath,
        controller: ctrl,
        ui,
        isNewChat: true,
        enableSignalHandling: false,
      });

      await chat.run();
      const saved = await loadChatLog(logPath);
      expect(saved.data.telocity.useReasoning).toBe(true);
      expect(saved.data.telocity.effort).toBe("low");

      vi.spyOn(ctrl, "complete").mockImplementationOnce(() => {
        chat.cancel("test abort");
        return Promise.reject(createError("aborted", { code: "ABORT_ERR" }));
      });
      const abortedResult = await chat.sendTurn("should be rolled back");
      expect(abortedResult).toBeNull();
      expect(chat.messages).toHaveLength(0);
    } finally {
      await controllerShutdownSafe(ctrl);
    }
  });

  test("ChatTerminalUI matches oneshot streaming (fixed TERMINAL_WIDTH, formatting flags, un-dimmed reasoning)", async () => {
    const origIsTTY = process.stdout.isTTY;
    const origColumns = process.stdout.columns;
    const origReasoningEnv = process.env["REASONING_CONTENT"];
    const origNoStream = llmRuntimeFlags.NO_STREAM;

    const processedChunks: string[] = [];
    const processSpy = vi
      .spyOn(TerminalStreamer.prototype, "process")
      .mockImplementation(function (chunk: string) {
        processedChunks.push(chunk);
        return Promise.resolve();
      });
    const flushSpy = vi
      .spyOn(TerminalStreamer.prototype, "flush")
      .mockResolvedValue(undefined);

    try {
      Object.defineProperty(process.stdout, "isTTY", {
        value: true,
        configurable: true,
      });
      // Decoy: the streamer wraps at app state's `TERMINAL_WIDTH`, not at the
      // 160 columns faked here.
      Object.defineProperty(process.stdout, "columns", {
        value: 160,
        configurable: true,
      });
      process.env["REASONING_CONTENT"] = "1";
      llmRuntimeFlags.NO_STREAM = false;

      const ui = new ChatTerminalUI({
        getFormatting: () => ({ stripEmpty: true, markdownBrainRot: false }),
      });
      const streamer = ui.createAssistantStreamer();
      await streamer.process("thought chunk", true);
      await streamer.process("answer chunk", false);
      await streamer.flush();

      // Reasoning chunk must be passed through un-dimmed (no ANSI codes)
      expect(processedChunks).toEqual(["thought chunk", "answer chunk"]);
      expect(flushSpy).toHaveBeenCalledTimes(1);

      // Verify internal TerminalStreamer configuration matches oneshot
      const instance = processSpy.mock.instances[0] as unknown as {
        maxWidth: number;
        stripEmpty: boolean;
        markdownBrainRot: boolean;
      };
      expect(instance.maxWidth).toBe(x.a.TERMINAL_WIDTH);
      expect(instance.stripEmpty).toBe(true);
      expect(instance.markdownBrainRot).toBe(false);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", {
        value: origIsTTY,
        configurable: true,
      });
      Object.defineProperty(process.stdout, "columns", {
        value: origColumns,
        configurable: true,
      });
      if (origReasoningEnv === undefined) {
        delete process.env["REASONING_CONTENT"];
      } else {
        process.env["REASONING_CONTENT"] = origReasoningEnv;
      }
      llmRuntimeFlags.NO_STREAM = origNoStream;
    }
  });

  test("/history replays messages via a single static TerminalStreamer respecting oneshot options", async () => {
    const origIsTTY = process.stdout.isTTY;
    const origReasoningEnv = process.env["REASONING_CONTENT"];
    const origNoStream = llmRuntimeFlags.NO_STREAM;

    const processedChunks: string[] = [];
    const processSpy = vi
      .spyOn(TerminalStreamer.prototype, "process")
      .mockImplementation(function (chunk: string) {
        processedChunks.push(chunk);
        return Promise.resolve();
      });
    const flushSpy = vi
      .spyOn(TerminalStreamer.prototype, "flush")
      .mockResolvedValue(undefined);

    const ctrl = new ChatPresetController({
      paramsKey: "qwen",
      reloadFromDisk: false,
      cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
    });

    try {
      Object.defineProperty(process.stdout, "isTTY", {
        value: true,
        configurable: true,
      });
      process.env["REASONING_CONTENT"] = "1";
      llmRuntimeFlags.NO_STREAM = false;

      const ui = new ChatTerminalUI({
        getFormatting: () => {
          const st = ctrl.getStatus();
          return {
            stripEmpty: st.stripEmpty,
            markdownBrainRot: st.markdownBrainRot,
          };
        },
      });
      const answers = ["/history", "/q"];
      vi.spyOn(ui, "prompt").mockImplementation(() =>
        Promise.resolve(answers.shift() ?? null),
      );
      vi.spyOn(ui, "print").mockImplementation(() => {});

      const chat = new InteractiveChat({
        logPath: path.join(testEnv.outDir, "history_static.jsonl"),
        controller: ctrl,
        ui,
        initialMessages: [
          { role: "system", content: "Sys prompt" },
          { role: "user", content: "**bold** question" },
          {
            role: "assistant",
            content: "Formatted reply",
            extra: { reasoning: { unencrypted: "saved thought" } },
          },
        ],
        enableSignalHandling: false,
      });

      await chat.run();

      // One shared TerminalStreamer instance across all messages (system, user, reasoning, assistant)
      expect(processedChunks).toEqual([
        "Sys prompt",
        "**bold** question",
        "saved thought",
        "Formatted reply",
      ]);
      expect(flushSpy).toHaveBeenCalledTimes(4);
      const uniqueInstances = new Set(processSpy.mock.instances);
      expect(uniqueInstances.size).toBe(1);

      const streamerInstance = processSpy.mock.instances[0] as unknown as {
        maxWidth: number;
        streaming: boolean;
        stripEmpty: boolean;
        markdownBrainRot: boolean;
      };
      const st = ctrl.getStatus();
      expect(streamerInstance.maxWidth).toBe(x.a.TERMINAL_WIDTH);
      expect(streamerInstance.streaming).toBe(false);
      expect(streamerInstance.stripEmpty).toBe(Boolean(st.stripEmpty));
      // qwen has both stripEmpty: true and markdownBrainRot: true -> TerminalStreamer asymmetry suppresses markdownBrainRot
      expect(streamerInstance.markdownBrainRot).toBe(
        st.stripEmpty && st.markdownBrainRot
          ? false
          : Boolean(st.markdownBrainRot),
      );
    } finally {
      Object.defineProperty(process.stdout, "isTTY", {
        value: origIsTTY,
        configurable: true,
      });
      if (origReasoningEnv === undefined) {
        delete process.env["REASONING_CONTENT"];
      } else {
        process.env["REASONING_CONTENT"] = origReasoningEnv;
      }
      llmRuntimeFlags.NO_STREAM = origNoStream;
      await controllerShutdownSafe(ctrl);
    }
  });

  test("keeps one stable per-chat OpenRouter session id and reuses it on resume", async () => {
    const preset = appConfig.PARAM_CONFIGS["qwen"];
    expect(preset).toBeDefined();
    const origInject = preset!.metadata.injectORSessionId;

    try {
      preset!.metadata.injectORSessionId = true;

      const ctrl = new ChatPresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
      });
      const firstMeta: ChatTelocityMeta = ctrl.getTelocityMeta();
      let savedMeta: ChatTelocityMeta = firstMeta;
      try {
        // Session ids persist as `[enabled, id]` ConfigParam tuples; the
        // `chat_` prefix comes from the interactive id builder.
        expect(firstMeta.session_id).toEqual([
          true,
          expect.stringMatching(/^chat_\d{4}_\d{2}_[0-9a-f]{16}$/),
        ]);

        // Rebuilding runtime state must not change the chat's session id.
        await ctrl.setReasoning();
        savedMeta = ctrl.getTelocityMeta();
        expect(savedMeta.session_id).toEqual(firstMeta.session_id);
      } finally {
        await ctrl.shutdown();
      }

      const resumed = new ChatPresetController({
        paramsKey: "qwen",
        explicitParams: false,
        savedMeta,
        reloadFromDisk: false,
      });
      try {
        expect(resumed.getTelocityMeta().session_id).toEqual(
          firstMeta.session_id,
        );
      } finally {
        await resumed.shutdown();
      }

      const fresh = new ChatPresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
      });
      try {
        expect(fresh.getTelocityMeta().session_id).not.toEqual(
          firstMeta.session_id,
        );
      } finally {
        await fresh.shutdown();
      }
    } finally {
      if (origInject === undefined) {
        delete preset!.metadata.injectORSessionId;
      } else {
        preset!.metadata.injectORSessionId = origInject;
      }
    }
  });

  test("restores stored session ids on resume and refreshes disabled or empty ones", async () => {
    const preset = appConfig.PARAM_CONFIGS["qwen"];
    expect(preset).toBeDefined();
    const origInject = preset!.metadata.injectORSessionId;

    const baseMeta = (
      sessionId: ChatTelocityMeta["session_id"],
      inject: boolean,
    ): ChatTelocityMeta => ({
      version: 1,
      paramsKey: "qwen",
      useReasoning: false,
      preserveReasoning: false,
      url: "http://127.0.0.1:9999/v1/chat/completions",
      endpoint: "openrouter-chat",
      injectORSessionId: inject,
      session_id: sessionId,
    });

    const controllers: ChatPresetController[] = [];
    const create = (
      savedMeta: ChatTelocityMeta,
      explicitParams = false,
    ): ChatPresetController => {
      const ctrl = new ChatPresetController({
        paramsKey: "qwen",
        explicitParams,
        savedMeta,
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
      });
      controllers.push(ctrl);
      return ctrl;
    };

    try {
      // Snapshot-stored explicit ids survive resume even when injection is off.
      preset!.metadata.injectORSessionId = false;
      const manual = create(baseMeta([true, "manual_custom"], false));
      expect(manual.getTelocityMeta().session_id).toEqual([
        true,
        "manual_custom",
      ]);

      // Explicit -p preset switches keep the chat log's stored id.
      preset!.metadata.injectORSessionId = true;
      const sticky = create(baseMeta([true, "sticky_chat_id"], false), true);
      expect(sticky.getTelocityMeta().session_id).toEqual([
        true,
        "sticky_chat_id",
      ]);

      // Legacy raw string ids still seed the session id.
      const legacy = create(
        baseMeta(
          "legacy_manual" as unknown as ChatTelocityMeta["session_id"],
          false,
        ),
      );
      expect(legacy.getTelocityMeta().session_id).toEqual([
        true,
        "legacy_manual",
      ]);

      // Disabled or empty stored tuples are ignored in favor of a fresh id.
      for (const stored of [
        [false, "disabled"],
        [true, ""],
      ] as const) {
        const fresh = create(baseMeta(stored, false));
        expect(fresh.getTelocityMeta().session_id).toEqual([
          true,
          expect.stringMatching(/^chat_\d{4}_\d{2}_[0-9a-f]{16}$/),
        ]);
      }
    } finally {
      await Promise.all(controllers.map((ctrl) => ctrl.shutdown()));
      if (origInject === undefined) {
        delete preset!.metadata.injectORSessionId;
      } else {
        preset!.metadata.injectORSessionId = origInject;
      }
    }
  });

  test("supports interactive /img loading from local paths and URLs, staging, rollback, history tags, and resume persistence", async () => {
    const imgDir = await fs.mkdtemp(path.join(testEnv.tmpDir, "chat-img-"));
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const spacedPath = path.join(imgDir, "my chart.png");
    await fs.writeFile(spacedPath, pngBytes);
    const logPath = path.join(imgDir, "img-chat.jsonl");

    const preset = appConfig.PARAM_CONFIGS["qwen"];
    const origImgSupport = preset?.metadata.imageSupport;

    const printed: string[] = [];
    const queuedInputs: Array<string | null> = [
      `/img "${spacedPath}"`,
      "/img https://example.com/remote.webp",
      "/img list",
      "/img clear",
      `/img "${spacedPath}"`,
      "Describe this image",
      "/status",
      "/history",
      "/q",
    ];
    const promptsSeen: string[] = [];
    const fakeUi: AgentUI = {
      print: (text) => printed.push(text),
      writeRaw: () => Promise.resolve(),
      prompt: (p) => {
        promptsSeen.push(p);
        return Promise.resolve(queuedInputs.shift() ?? null);
      },
      promptMultiline: () => Promise.resolve(null),
      isInteractiveInput: () => true,
    };

    const capturedBodies: Array<{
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
    vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
      capturedBodies.push(JSON.parse(options.body ?? "{}"));
      return Promise.resolve(
        new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "I see a chart." } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
    });

    const fakeFetch = ((url: string | URL | Request) => {
      // Local `/img` paths never fetch; only this remote URL should arrive.
      expect(String(url)).toBe("https://example.com/remote.webp");
      return Promise.resolve(
        new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/webp" },
        }),
      );
    }) as typeof fetch;

    if (preset) {
      preset.metadata.imageSupport = false;
    }
    const controller = new ChatPresetController({
      paramsKey: "qwen",
      reloadFromDisk: false,
      cliUrl: "http://127.0.0.1:9999/v1/chat/completions",
    });
    try {
      const chat = new InteractiveChat({
        logPath,
        controller,
        ui: fakeUi,
        enableSignalHandling: false,
        fetchImpl: fakeFetch,
      });
      await chat.run();

      // Prompt badge reflects queued count
      expect(promptsSeen.some((p) => p.includes("[2 img]"))).toBe(true);
      expect(promptsSeen.some((p) => p.includes("[1 img]"))).toBe(true);
      // List & clear output + dim hint when metadata.imageSupport is unset/false
      expect(printed.some((p) => p.includes("remote.webp"))).toBe(true);
      expect(printed.some((p) => p.includes("Cleared 2 queued"))).toBe(true);
      expect(
        printed.some((p) => p.includes("metadata.imageSupport=true")),
      ).toBe(true);
      // /status shows Images: off
      expect(printed.some((p) => p.includes("Images: off"))).toBe(true);
      // /history shows image count tag instead of base64
      expect(printed.some((p) => p.includes("[images: 1]"))).toBe(true);

      // API payload carries multipart image_url
      const sentUser = capturedBodies[0]?.messages?.find(
        (m) => m.role === "user",
      );
      expect(Array.isArray(sentUser?.content)).toBe(true);
      if (Array.isArray(sentUser?.content)) {
        expect(sentUser.content[0]).toEqual({
          type: "text",
          text: "Describe this image",
        });
        expect(sentUser.content[1]).toEqual({
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${pngBytes.toString("base64")}`,
          },
        });
      }

      // Reload from disk preserves image attachment
      const reloaded = await loadChatLog(logPath);
      const userMsg = reloaded.data.messages.find((m) => m.role === "user");
      expect(userMsg?.extra?.images).toHaveLength(1);
      expect(userMsg?.extra?.images?.[0]?.mimeType).toBe("image/png");

      // Rollback restores pendingImages on turn failure
      const failingChat = new InteractiveChat({
        logPath: path.join(imgDir, "fail-chat.jsonl"),
        controller,
        ui: {
          print: () => {},
          writeRaw: () => Promise.resolve(),
          prompt: () => Promise.resolve(`/img "${spacedPath}"`),
          promptMultiline: () => Promise.resolve(null),
          isInteractiveInput: () => true,
        },
        enableSignalHandling: false,
      });
      vi.spyOn(llmNetwork, "llmFetch").mockRejectedValueOnce(
        createError("boom", { code: "API_ERROR" }),
      );
      // `handleImageCommand` is private: bracket access is the intentional
      // escape hatch to stage an image without driving the prompt queue.
      await failingChat["handleImageCommand"](`"${spacedPath}"`);
      expect(failingChat.getPendingImages()).toHaveLength(1);
      await expect(failingChat.sendTurn("will fail")).rejects.toThrow("boom");
      expect(failingChat.getPendingImages()).toHaveLength(1);

      // Legacy completions endpoint rejects /img
      const compPrinted: string[] = [];
      const compCtrl = new ChatPresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
        cliUrl: "http://127.0.0.1:9999/v1/completions",
        savedMeta: {
          version: 1,
          paramsKey: "qwen",
          useReasoning: false,
          preserveReasoning: false,
          url: "http://127.0.0.1:9999/v1/completions",
          endpoint: "completions",
        },
      });
      try {
        const compChat = new InteractiveChat({
          logPath: path.join(imgDir, "comp-chat.jsonl"),
          controller: compCtrl,
          ui: {
            print: (t) => compPrinted.push(t),
            writeRaw: () => Promise.resolve(),
            prompt: () => Promise.resolve(null),
            promptMultiline: () => Promise.resolve(null),
            isInteractiveInput: () => true,
          },
          enableSignalHandling: false,
        });
        await compChat["handleImageCommand"](`"${spacedPath}"`);
        expect(compChat.getPendingImages()).toHaveLength(0);
        expect(compPrinted.some((p) => p.includes("completions"))).toBe(true);
      } finally {
        await compCtrl.shutdown();
      }
    } finally {
      await controllerShutdownSafe(controller);
      if (preset) {
        if (origImgSupport === undefined) {
          delete preset.metadata.imageSupport;
        } else {
          preset.metadata.imageSupport = origImgSupport;
        }
      }
      await fs.rm(imgDir, { recursive: true, force: true });
    }
  });
});

async function controllerShutdownSafe(ctrl: ChatPresetController) {
  await ctrl.shutdown();
}
