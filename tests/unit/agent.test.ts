/**
 * End-to-end coverage of the SWE agent layer: prompt templates, workspace
 * policy, native tools, context managers, the run loop, interactive gating,
 * and image support. The doubles are hand-rolled and scripted by position:
 * each `query`, `queryText`, or `prompt` call consumes the next queued entry,
 * so changing a test's step count means recounting every later answer.
 * `mockCallCounter` is module-scoped and never reset.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type {
  AgentAction,
  AgentEnvironment,
  AgentExecuteOptions,
  AgentMessage,
  AgentModel,
  AgentQueryOptions,
  AgentRuntimeController,
  AgentUI,
  ExecutionOutput,
  RuntimeStatusInfo,
  ShellCommand,
  TrajectoryData,
} from "../../src/libs/agent/index.ts";

import {
  buildDefaultInstanceTemplate,
  buildDefaultSystemTemplate,
  buildToolDefinitions,
  buildWindowsEnvironmentRules,
  collapseCarriageReturns,
  CompactContextManager,
  detectWindowsExecutionHint,
  ensureWindowsPosixShellOnPath,
  ESTIMATED_IMAGE_TOKENS,
  estimateContextTokens,
  estimateMessageTokens,
  evaluateActionPermission,
  evaluateActionsPermissions,
  evaluateWorkspacePath,
  executeFetchTool,
  executeFileTool,
  extractReasoningDetails,
  extractResponseMeta,
  extractTextFromHtml,
  extractToolCalls,
  findTruncationStart,
  formatActionPreview,
  FormatError,
  formatFormatErrorMessage,
  formatObservationMessage,
  formatScriptContent,
  FullContextManager,
  groupMembers,
  InteractiveSweAgent,
  isBackgroundJob,
  isPathInsideRoot,
  loadImageFromUrl,
  LocalEnvironment,
  normalizeToolAction,
  normalizeWindowsMsysPath,
  normalizeWindowsPosixTempEnv,
  prepareApiMessages,
  renderAgentTemplate,
  resolveShellSpec,
  resolveWindowsPosixShell,
  SweAgent,
  SwePresetController,
  TelocityAgentModel,
  TruncateContextManager,
  truncateMiddle,
} from "../../src/libs/agent/index.ts";
import {
  config as appConfig,
  configInit,
  createError,
  reloadConfig,
} from "../../src/libs/core/index.ts";
import {
  applyReasoningEffortOverride,
  ChatCompletionsStrategy,
  detectReasoningEffortTargets,
  isValidReasoningEffort,
  LLM,
  ReasoningTracker,
  ResponsesStrategy,
} from "../../src/libs/LLM/index.ts";
import { DeepSeekStrategy } from "../../src/libs/LLMAPI/deepseek/DeepSeekStrategy.ts";
import { OpenRouterChatCompletionsStrategy } from "../../src/libs/LLMAPI/openrouter/OpenRouterStrategy.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * One scripted model turn, popped in order by `MockAgentModel.query`. An
 * `actions` entry is a tool-call response and may omit its content; a `final`
 * entry is a plain-text submission with no actions; `error` throws, which is
 * how the format-error recovery cases are scripted. `cost` defaults to 0 and
 * `usage` is attached only when `totalTokens` is set.
 */
type ScriptedResponse =
  | {
      type: "actions";
      content?: string;
      actions: AgentAction[];
      cost?: number;
      totalTokens?: number;
      streamed?: boolean;
    }
  | {
      type: "final";
      content: string;
      cost?: number;
      totalTokens?: number;
      streamed?: boolean;
    }
  | { type: "error"; error: Error };

// Feeds `toolCallId` on every builder-made action. It is never reset, so ids
// grow with builder calls across the file; they only need to stay unique
// (observations pair by position), so do not assert a specific value.
let mockCallCounter = 0;

function bashAction(command: string, timeoutSec?: number): AgentAction {
  return {
    toolName: "bash",
    toolCallId: `call_bash_${++mockCallCounter}`,
    command,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };
}

function readAction(
  filePath: string,
  offset?: number,
  limit?: number,
): AgentAction {
  return {
    toolName: "read",
    toolCallId: `call_read_${++mockCallCounter}`,
    path: filePath,
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
    summary: `read ${filePath}`,
  };
}

function editAction(
  filePath: string,
  edits: Array<{ oldText: string; newText: string }>,
): AgentAction {
  return {
    toolName: "edit",
    toolCallId: `call_edit_${++mockCallCounter}`,
    path: filePath,
    edits,
    summary: `edit ${filePath} (${edits.length} replacement${edits.length === 1 ? "" : "s"})`,
  };
}

function writeAction(filePath: string, content: string): AgentAction {
  return {
    toolName: "write",
    toolCallId: `call_write_${++mockCallCounter}`,
    path: filePath,
    content,
    summary: `write ${filePath}`,
  };
}

function fetchAction(
  url: string,
  options: { raw?: boolean; timeoutSec?: number } = {},
): AgentAction {
  return {
    toolName: "fetch",
    toolCallId: `call_fetch_${++mockCallCounter}`,
    url,
    ...(options.raw !== undefined ? { raw: options.raw } : {}),
    ...(options.timeoutSec !== undefined
      ? { timeoutSec: options.timeoutSec }
      : {}),
    summary: `fetch ${url}`,
  };
}

/**
 * Scripted `AgentModel` double. `query` pops the next `ScriptedResponse` and
 * throws once that queue is exhausted; `queryText` pops `textResponses`,
 * always stamps the fixed 0.01 cost / 50-token usage, and falls back to
 * "Summary of work." when dry, so compaction tests need only script what
 * they assert. `formatObservationMessages` pairs each output with
 * `extra.actions[i]` by index, as the real model does.
 */
class MockAgentModel implements AgentModel {
  public readonly contextWindow: number | undefined;
  public readonly recordedQueries: AgentMessage[][] = [];
  public readonly recordedTextQueries: AgentMessage[][] = [];
  private readonly responses: ScriptedResponse[];
  private readonly textResponses: string[];
  private cursor = 0;
  private textCursor = 0;

  public constructor(
    responses: ScriptedResponse[],
    options: { contextWindow?: number; textResponses?: string[] } = {},
  ) {
    this.responses = responses;
    this.contextWindow = options.contextWindow;
    this.textResponses = options.textResponses ?? [];
  }

  public async query(
    messages: AgentMessage[],
    options: AgentQueryOptions = {},
  ): Promise<AgentMessage> {
    if (options.signal?.aborted) {
      throw createError("Processing aborted.", {
        code: "ABORT_ERR",
        immediateExitCode: false,
      });
    }
    this.recordedQueries.push(structuredClone(messages));
    const item = this.responses[this.cursor++];
    if (!item) {
      throw new Error("MockAgentModel ran out of scripted responses");
    }
    if (item.type === "error") {
      throw item.error;
    }

    const content = item.content ?? "";
    if (item.streamed && content) {
      options.onStreamStart?.();
      await options.onChunk?.(content, false);
      await options.onStreamEnd?.();
    }

    const actions = item.type === "actions" ? item.actions : [];
    return {
      role: "assistant",
      content,
      extra: {
        actions,
        cost: item.cost ?? 0,
        streamed: item.streamed ?? false,
        usage:
          item.totalTokens !== undefined
            ? { totalTokens: item.totalTokens, cost: item.cost }
            : undefined,
      },
    };
  }

  // oxlint-disable-next-line require-await
  public async queryText(messages: AgentMessage[]): Promise<AgentMessage> {
    this.recordedTextQueries.push(structuredClone(messages));
    const summary = this.textResponses[this.textCursor++] ?? "Summary of work.";
    return {
      role: "assistant",
      content: summary,
      extra: {
        cost: 0.01,
        usage: { totalTokens: 50 },
      },
    };
  }

  public formatObservationMessages(
    message: AgentMessage,
    outputs: ExecutionOutput[],
  ): AgentMessage[] {
    const actions = message.extra?.actions ?? [];
    return outputs.map((o, i) =>
      formatObservationMessage(o, undefined, {
        toolCallId: actions[i]?.toolCallId,
      }),
    );
  }

  public serialize(): Record<string, unknown> {
    return { model_type: "MockAgentModel" };
  }
}

/**
 * Canned `AgentEnvironment`: no process is launched, `getTemplateVars`
 * reports Linux/bash, and (when no `cwd` is passed) the agent's workspace
 * root falls back to that template's `/workspace`. `execute` records every
 * command in `executedCommands` before delegating to the handler (default:
 * echo `ran: <command>` success), so only `bash` shows up there: the native
 * read/edit/write/fetch tools run in-process and never call the environment.
 */
class MockEnvironment implements AgentEnvironment {
  public readonly shellKind = "posix" as const;
  public readonly cwd?: string;
  public readonly executedCommands: string[] = [];
  private readonly handler: (
    command: string,
    options?: AgentExecuteOptions,
  ) => ExecutionOutput | Promise<ExecutionOutput>;

  public constructor(
    handler?: (
      command: string,
      options?: AgentExecuteOptions,
    ) => ExecutionOutput | Promise<ExecutionOutput>,
    cwd?: string,
  ) {
    this.cwd = cwd;
    this.handler =
      handler ??
      ((command) => ({
        output: `ran: ${command}\n`,
        returncode: 0,
        exceptionInfo: "",
      }));
  }

  public async execute(
    action: ShellCommand,
    options?: AgentExecuteOptions,
  ): Promise<ExecutionOutput> {
    this.executedCommands.push(action.command);
    return await this.handler(action.command, options);
  }

  public getTemplateVars(): Record<string, string> {
    const displayCwd = this.cwd ?? "/workspace";
    return {
      System: "Linux",
      Release: "6.0",
      Version: "test",
      Machine: "x86_64",
      Cwd: displayCwd,
      Shell: "bash",
      system: "Linux",
      release: "6.0",
      version: "test",
      machine: "x86_64",
      cwd: displayCwd,
      shell: "bash",
    };
  }

  public serialize(): Record<string, unknown> {
    return {
      environment_type: "MockEnvironment",
      cwd: this.cwd ?? "/workspace",
    };
  }
}

/**
 * Scripted `AgentUI` with separate prompt and multiline queues. An exhausted
 * queue returns null, which the interactive loop treats as user exit or
 * cancel, so an under-scripted answer usually ends the run instead of
 * failing loudly. `interactive` (default true) drives the fail-closed
 * confirmation guard; `printed` records print/raw/prompt text and
 * `promptsSeen` every prompt, including those answered null.
 */
class MockUI implements AgentUI {
  public readonly printed: string[] = [];
  public readonly promptsSeen: string[] = [];
  private readonly answers: Array<string | null>;
  private readonly multilineAnswers: Array<string | null>;
  private readonly interactive: boolean;

  public constructor(
    answers: Array<string | null> = [],
    options: {
      interactive?: boolean;
      multilineAnswers?: Array<string | null>;
    } = {},
  ) {
    this.answers = [...answers];
    this.multilineAnswers = [...(options.multilineAnswers ?? [])];
    this.interactive = options.interactive ?? true;
  }

  public print(text: string): void {
    this.printed.push(text);
  }

  // oxlint-disable-next-line require-await
  public async writeRaw(text: string): Promise<void> {
    this.printed.push(text);
  }

  // oxlint-disable-next-line require-await
  public async prompt(promptText: string): Promise<string | null> {
    this.promptsSeen.push(promptText);
    this.printed.push(promptText);
    if (this.answers.length === 0) return null;
    return this.answers.shift() ?? null;
  }

  // oxlint-disable-next-line require-await
  public async promptMultiline(promptText: string): Promise<string | null> {
    this.promptsSeen.push(promptText);
    this.printed.push(promptText);
    if (this.multilineAnswers.length === 0) return null;
    return this.multilineAnswers.shift() ?? null;
  }

  public isInteractiveInput(): boolean {
    return this.interactive;
  }
}

describe("Agent observations & templates", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("formatObservationMessage formats short and elided long outputs", () => {
    const shortMsg = formatObservationMessage({
      output: "hello\n",
      returncode: 0,
      exceptionInfo: "",
    });
    expect(shortMsg.content).toBe(
      "<returncode>0</returncode>\n<output>\nhello\n</output>",
    );

    const errMsg = formatObservationMessage({
      output: "partial",
      returncode: -1,
      exceptionInfo: "Command timed out after 30s.",
      timedOut: true,
    });
    expect(errMsg.content).toContain(
      "<exception>Command timed out after 30s.</exception>",
    );
    expect(errMsg.content).toContain("<returncode>-1</returncode>");
    expect(errMsg.content).toContain("<hint>");
    expect(errMsg.content).toContain("timeout");

    const longOut = "A".repeat(6000) + "B".repeat(6000);
    const elidedMsg = formatObservationMessage(
      { output: longOut, returncode: 0, exceptionInfo: "" },
      10000,
    );
    expect(elidedMsg.content).toContain("<warning>");
    expect(elidedMsg.content).toContain("2000 characters elided");
    // 1/3 head (3333) + 2/3 tail (6667)
    expect(elidedMsg.content).toContain("<output_head>\n" + "A".repeat(3333));
    expect(elidedMsg.content).toContain(
      "A".repeat(667) + "B".repeat(6000) + "\n</output_tail>",
    );
    expect(typeof elidedMsg.extra?.["fullOutputPath"]).toBe("string");
    expect(elidedMsg.content).toContain("Full output");
  });

  test("formatFormatErrorMessage handles length truncation and native tool guidance", () => {
    const lengthErr = formatFormatErrorMessage({
      error: "truncated",
      finishReason: "length",
    });
    expect(lengthErr).toContain("finish_reason=length");
    expect(lengthErr).toContain("Respond more concisely");

    const toolErr = formatFormatErrorMessage({
      error: "bad args",
    });
    expect(toolErr).toContain("bad args");
    expect(toolErr).toContain("`bash`, `read`, `edit`, `write`, `fetch`");
    expect(toolErr).not.toContain("mswea_bash_command");
  });

  test("collapseCarriageReturns and truncateMiddle shape progress bars and line boundaries", async () => {
    expect(collapseCarriageReturns("10%\r50%\r100%\ndone\r\n")).toBe(
      "100%\ndone\n",
    );

    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n");
    const res = truncateMiddle(lines, 180);
    expect(res.truncated).toBe(true);
    expect(res.head.endsWith("\n")).toBe(true);
    expect(res.tail.length).toBeGreaterThan(res.head.length);
    expect(res.totalLines).toBe(100);
    expect(res.firstOmittedLine).toBeGreaterThan(1);

    const msg = formatObservationMessage(
      { output: lines, returncode: 0, exceptionInfo: "" },
      180,
    );
    const savedPath = msg.extra?.["fullOutputPath"] as string;
    expect(savedPath).toBeTruthy();
    const savedContent = await fs.readFile(savedPath, "utf-8");
    expect(savedContent).toBe(lines);
    await fs.rm(savedPath, { force: true });
  });

  test("renderAgentTemplate supports both dot-prefixed and bare placeholders", () => {
    const rendered = renderAgentTemplate(
      "Task: {{ .Task }} | Lower: {{ task }} | OS: {{ .System }} / {{ shell }}",
      { Task: "Fix bug", System: "Linux", Shell: "bash" },
    );
    expect(rendered).toBe("Task: Fix bug | Lower: Fix bug | OS: Linux / bash");
  });

  test("buildDefaultInstanceTemplate adapts to posix, darwin, powershell, and cmd without legacy fences", () => {
    const darwinTpl = buildDefaultInstanceTemplate("posix", "darwin");
    expect(darwinTpl).toContain("`bash`, `read`, `edit`, `write`, `fetch`");
    expect(darwinTpl).not.toContain("mswea_bash_command");
    expect(darwinTpl).not.toContain("<environment_rules>");
    expect(darwinTpl).toContain("Temp directory: {{ .TempDir }}");

    const gitBashTpl = buildDefaultInstanceTemplate("posix", "win32");
    expect(gitBashTpl).toContain("Git Bash / MSYS2");
    expect(gitBashTpl).toContain("MSYS_NO_PATHCONV=1");
    expect(gitBashTpl).toContain("<environment_rules>");
    expect(gitBashTpl).toContain("{{ .TempDir }}");

    const psTpl = buildDefaultInstanceTemplate("powershell", "win32");
    expect(psTpl).toContain("Set-Location");
    expect(psTpl).toContain("<environment_rules>");

    const cmdTpl = buildDefaultInstanceTemplate("cmd", "win32");
    expect(cmdTpl).toContain("cd /d");
    expect(cmdTpl).toContain("<environment_rules>");

    expect(buildWindowsEnvironmentRules("posix", "linux")).toBe("");
  });

  test("detectWindowsExecutionHint and formatObservationMessage append hints only on Windows failures", () => {
    const tmpHint = detectWindowsExecutionHint(
      "Error: ENOENT: no such file or directory, open 'C:\\tmp\\foo.js'",
      1,
      "C:\\Users\\kevin\\AppData\\Local\\Temp",
      "posix",
      "win32",
    );
    expect(tmpHint).toContain("C:/Users/kevin/AppData/Local/Temp");
    expect(tmpHint).toContain("/tmp");

    const pyHint = detectWindowsExecutionHint(
      "Python was not found; run without arguments to install from the Microsoft Store",
      9009,
      "C:\\Temp",
      "posix",
      "win32",
    );
    expect(pyHint).toContain("python3");

    const msysHint = detectWindowsExecutionHint(
      "ERROR: Invalid argument/option - 'C:/Program Files/Git/PID'.",
      1,
      "C:\\Temp",
      "posix",
      "win32",
    );
    expect(msysHint).toContain("MSYS_NO_PATHCONV=1");

    expect(
      detectWindowsExecutionHint(
        "ENOENT /tmp/foo.js",
        0,
        "C:\\Temp",
        "posix",
        "win32",
      ),
    ).toBeUndefined();
    expect(
      detectWindowsExecutionHint(
        "ENOENT /tmp/foo.js",
        1,
        "/tmp",
        "posix",
        "linux",
      ),
    ).toBeUndefined();

    const obsWithHint = formatObservationMessage({
      output: "ENOENT /tmp/foo.js\n",
      returncode: 1,
      exceptionInfo: "",
      hint: tmpHint,
    });
    expect(obsWithHint.content).toContain("<hint>");
    expect(obsWithHint.content).toContain("C:/Users/kevin/AppData/Local/Temp");
  });

  test("normalizeWindowsPosixTempEnv normalizes TMPDIR/TMP/TEMP on Windows POSIX shells only", () => {
    const winPosixEnv = normalizeWindowsPosixTempEnv(
      { PATH: "C:\\bin" },
      "posix",
      "win32",
      "C:\\Users\\kevin\\AppData\\Local\\Temp",
    );
    expect(winPosixEnv["TMPDIR"]).toBe("C:/Users/kevin/AppData/Local/Temp");
    expect(winPosixEnv["TMP"]).toBe("C:/Users/kevin/AppData/Local/Temp");
    expect(winPosixEnv["TEMP"]).toBe("C:/Users/kevin/AppData/Local/Temp");

    const linuxEnv = normalizeWindowsPosixTempEnv(
      { PATH: "/usr/bin" },
      "posix",
      "linux",
      "/tmp",
    );
    expect(linuxEnv["TMPDIR"]).toBeUndefined();
  });

  test("SweAgent appends rendered extraInstructions without replacing instanceTemplate", async () => {
    const model = new MockAgentModel([{ type: "final", content: "Done." }]);
    const env = new MockEnvironment();
    const agent = new SweAgent(model, env, {
      extraInstructions: "Always write scratch files inside {{ .Cwd }}.",
    });
    const res = await agent.run("Test extra instructions");
    expect(res.exitStatus).toBe("Submitted");
    expect(res.submission).toBe("Done.");
    const initialUserMsg = agent.messages[1]?.content ?? "";
    expect(initialUserMsg).toContain("## Additional Instructions");
    expect(initialUserMsg).toContain(
      "Always write scratch files inside /workspace.",
    );
    expect(initialUserMsg).toContain("<system_information>");
  });
});

describe("Workspace boundary & tool permission policy", () => {
  test("isPathInsideRoot handles POSIX, Windows casing/drives, prefix collisions, and ..foo filenames", () => {
    expect(isPathInsideRoot("/ws/proj", "/ws/proj", "linux")).toBe(true);
    expect(isPathInsideRoot("/ws/proj", "/ws/proj/src/a.ts", "linux")).toBe(
      true,
    );
    // Valid filename starting with ".." inside workspace must NOT be treated as traversal
    expect(isPathInsideRoot("/ws/proj", "/ws/proj/..notes.txt", "linux")).toBe(
      true,
    );
    // Prefix collision must NOT match
    expect(isPathInsideRoot("/ws/proj", "/ws/proj-other/a.ts", "linux")).toBe(
      false,
    );
    expect(isPathInsideRoot("/ws/proj", "/ws/other.ts", "linux")).toBe(false);

    // Windows case-insensitivity and cross-drive rejection
    expect(
      isPathInsideRoot(
        "C:\\Users\\Kevin\\Repo",
        "c:\\users\\kevin\\repo\\src\\index.ts",
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathInsideRoot(
        "C:\\Users\\Kevin\\Repo",
        "C:\\Users\\Kevin\\Repo2\\index.ts",
        "win32",
      ),
    ).toBe(false);
    expect(
      isPathInsideRoot(
        "C:\\Users\\Kevin\\Repo",
        "D:\\Users\\Kevin\\Repo\\index.ts",
        "win32",
      ),
    ).toBe(false);
  });

  test("evaluateWorkspacePath detects in-workspace, traversal, prefix collision, and symlink escapes", async () => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-policy-test-"),
    );
    const workspace = path.join(parent, "ws");
    const sibling = path.join(parent, "ws-sibling");
    try {
      await fs.mkdir(path.join(workspace, "sub"), { recursive: true });
      await fs.mkdir(sibling, { recursive: true });
      await fs.writeFile(path.join(workspace, "sub", "inside.txt"), "ok");
      await fs.writeFile(path.join(sibling, "secret.txt"), "secret");

      // 1. Inside existing file and not-yet-created nested file
      expect(
        (await evaluateWorkspacePath(workspace, "sub/inside.txt")).inWorkspace,
      ).toBe(true);
      expect(
        (await evaluateWorkspacePath(workspace, "newdir/deep/file.ts"))
          .inWorkspace,
      ).toBe(true);
      expect((await evaluateWorkspacePath(workspace, ".")).inWorkspace).toBe(
        true,
      );

      // 2. Traversal and sibling prefix collision
      expect(
        (await evaluateWorkspacePath(workspace, "../ws-sibling/secret.txt"))
          .inWorkspace,
      ).toBe(false);
      expect(
        (
          await evaluateWorkspacePath(
            workspace,
            path.join(sibling, "secret.txt"),
          )
        ).inWorkspace,
      ).toBe(false);

      // 3. Symlink tests (best-effort on Windows if developer symlink privileges are unavailable)
      let symlinksSupported = true;
      try {
        await fs.symlink(
          path.join(sibling, "secret.txt"),
          path.join(workspace, "escape-file.txt"),
        );
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "EPERM" || code === "EACCES") {
          symlinksSupported = false;
        } else {
          throw err;
        }
      }

      if (symlinksSupported) {
        // Symlink to outside file -> OUTSIDE
        expect(
          (await evaluateWorkspacePath(workspace, "escape-file.txt"))
            .inWorkspace,
        ).toBe(false);

        // Symlinked directory pointing outside + non-existent child -> OUTSIDE
        await fs.symlink(
          sibling,
          path.join(workspace, "escape-dir"),
          process.platform === "win32" ? "junction" : "dir",
        );
        expect(
          (await evaluateWorkspacePath(workspace, "escape-dir/new/pwn.txt"))
            .inWorkspace,
        ).toBe(false);

        // Dangling symlink pointing to non-existent outside file -> OUTSIDE
        await fs.symlink(
          path.join(sibling, "future-file.txt"),
          path.join(workspace, "dangling-escape.txt"),
        );
        expect(
          (await evaluateWorkspacePath(workspace, "dangling-escape.txt"))
            .inWorkspace,
        ).toBe(false);

        // Symlink pointing to another file INSIDE workspace -> INSIDE
        await fs.symlink(
          path.join(workspace, "sub", "inside.txt"),
          path.join(workspace, "safe-link.txt"),
        );
        expect(
          (await evaluateWorkspacePath(workspace, "safe-link.txt")).inWorkspace,
        ).toBe(true);
      }
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  test("evaluateActionPermission enforces the exact mode × tool permission matrix", async () => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-matrix-test-"),
    );
    const workspace = path.join(parent, "ws");
    const outside = path.join(parent, "outside.txt");
    try {
      await fs.mkdir(workspace, { recursive: true });
      const actions = {
        readIn: readAction("src/a.ts"),
        readOut: readAction(outside),
        editIn: editAction("src/a.ts", [{ oldText: "a", newText: "b" }]),
        editOut: editAction(outside, [{ oldText: "a", newText: "b" }]),
        writeIn: writeAction("new/b.ts", "hello"),
        writeOut: writeAction(outside, "hello"),
        bash: bashAction("echo hi"),
        fetch: fetchAction("https://example.com"),
      };

      // HUMAN mode: in-workspace read/edit/write & fetch allowed; out-of-workspace file ops & bash prompt
      expect(
        (await evaluateActionPermission(actions.readIn, "human", workspace))
          .requiresConfirmation,
      ).toBe(false);
      expect(
        (await evaluateActionPermission(actions.editIn, "human", workspace))
          .requiresConfirmation,
      ).toBe(false);
      expect(
        (await evaluateActionPermission(actions.writeIn, "human", workspace))
          .requiresConfirmation,
      ).toBe(false);
      expect(
        (await evaluateActionPermission(actions.fetch, "human", workspace))
          .requiresConfirmation,
      ).toBe(false);

      for (const act of [actions.readOut, actions.editOut, actions.writeOut]) {
        const d = await evaluateActionPermission(act, "human", workspace);
        expect(d.requiresConfirmation).toBe(true);
        expect(d.reason).toBe("outside_workspace");
        expect(d.inWorkspace).toBe(false);
      }

      const humanBash = await evaluateActionPermission(
        actions.bash,
        "human",
        workspace,
      );
      expect(humanBash.requiresConfirmation).toBe(true);
      expect(humanBash.reason).toBe("bash_requires_confirmation");

      // CONFIRM mode: EVERY tool prompts (including in-workspace read and fetch)
      const confirmDecisions = await evaluateActionsPermissions(
        Object.values(actions),
        "confirm",
        workspace,
      );
      expect(confirmDecisions.every((d) => d.requiresConfirmation)).toBe(true);
      // Out-of-workspace actions still carry inWorkspace=false in confirm mode
      const confirmWriteOut = await evaluateActionPermission(
        actions.writeOut,
        "confirm",
        workspace,
      );
      expect(confirmWriteOut.inWorkspace).toBe(false);
      expect(confirmWriteOut.reason).toBe("outside_workspace");

      // YOLO mode: NEVER prompts on anything
      const yoloDecisions = await evaluateActionsPermissions(
        Object.values(actions),
        "yolo",
        workspace,
      );
      expect(yoloDecisions.every((d) => !d.requiresConfirmation)).toBe(true);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("Model helpers, native 5-tool suite & TelocityAgentModel", () => {
  beforeAll(async () => {
    await initTest();
    await configInit(false);
  });

  test("extractResponseMeta parses ChatCompletions, OpenRouter cost, and Responses usage", () => {
    const chatMeta = extractResponseMeta({
      choices: [{ finish_reason: "stop" }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 25,
        total_tokens: 125,
        cost: 0.0042,
      },
    });
    expect(chatMeta).toEqual({
      usage: {
        promptTokens: 100,
        completionTokens: 25,
        totalTokens: 125,
        cost: 0.0042,
      },
      cost: 0.0042,
      finishReason: "stop",
    });

    const respMeta = extractResponseMeta({
      response: {
        usage: { input_tokens: 80, output_tokens: 20 },
        incomplete_details: { reason: "max_output_tokens" },
      },
    });
    expect(respMeta).toEqual({
      usage: {
        promptTokens: 80,
        completionTokens: 20,
        totalTokens: 100,
        cost: undefined,
      },
      cost: 0,
      finishReason: "max_output_tokens",
    });
  });

  test("prepareApiMessages filters exit messages and coalesces adjacent user turns", () => {
    const prepared = prepareApiMessages([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "user", content: "follow-up" },
      { role: "assistant", content: "reply", extra: { cost: 0.1 } },
      { role: "exit", content: "done", extra: { exitStatus: "Submitted" } },
    ]);

    expect(prepared).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "task\n\nfollow-up" },
      { role: "assistant", content: "reply" },
    ]);
  });

  test("prepareApiMessages preserves reasoning fields only when preserveReasoning is enabled", () => {
    const details = [
      { type: "reasoning.text", index: 0, text: "step-by-step" },
      { type: "reasoning.encrypted", index: 1, data: "enc-blob" },
    ];
    const messages: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "reply 1",
        extra: {
          reasoning: {
            unencrypted: "thinking 1",
            encrypted: "cipher-1",
            summary: "summary 1",
          },
          response: {
            choices: [{ message: { reasoning_details: details } }],
          },
        },
      },
      { role: "user", content: "obs 1" },
    ];

    expect(prepareApiMessages(messages)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "obs 1" },
    ]);

    expect(prepareApiMessages(messages, { preserveReasoning: true })).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "reply 1",
        reasoning_content: "thinking 1",
        encrypted_reasoning: "cipher-1",
        reasoning_summary: "summary 1",
        reasoning_details: details,
      },
      { role: "user", content: "obs 1" },
    ]);
  });

  test("strategies normalize historical assistant reasoning to each endpoint wire format", () => {
    const baseCtx = {
      commonParams: { model: "test-model" },
      reasoningTracker: new ReasoningTracker(),
    };
    const details = [
      { type: "reasoning.text", index: 0, text: "openrouter thought" },
    ];
    const richHistory = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "cmd",
        reasoning_content: "plain thought",
        encrypted_reasoning: "enc-1",
        reasoning_summary: "brief summary",
        reasoning_details: details,
      },
      { role: "user", content: "obs" },
    ];

    const chatPayload = new ChatCompletionsStrategy().buildPayload(
      richHistory,
      baseCtx,
      false,
    );
    expect(chatPayload.messages[2]).toEqual({
      role: "assistant",
      content: "cmd",
      reasoning_content: "plain thought",
      encrypted_reasoning: "enc-1",
    });

    const deepSeekPayload = new DeepSeekStrategy().buildPayload(
      richHistory,
      baseCtx,
      false,
    );
    expect(deepSeekPayload.messages[2]).toEqual({
      role: "assistant",
      content: "cmd",
      reasoning_content: "plain thought",
      encrypted_reasoning: "enc-1",
    });

    const orPayload = new OpenRouterChatCompletionsStrategy().buildPayload(
      richHistory,
      baseCtx,
      false,
    );
    expect(orPayload.messages[2]).toEqual({
      role: "assistant",
      content: "cmd",
      reasoning_details: details,
    });

    const orFallbackPayload =
      new OpenRouterChatCompletionsStrategy().buildPayload(
        [
          {
            role: "assistant",
            content: "cmd",
            reasoning_content: "fallback thought",
          },
        ],
        baseCtx,
        false,
      );
    expect(orFallbackPayload.messages[0]).toEqual({
      role: "assistant",
      content: "cmd",
      reasoning: "fallback thought",
    });

    const respPayload = new ResponsesStrategy().buildPayload(
      [
        ...richHistory,
        {
          role: "assistant",
          content: "",
          encrypted_reasoning: "enc-only",
        },
      ],
      baseCtx,
      false,
    );
    expect(respPayload.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "task" }],
      },
      {
        type: "reasoning",
        encrypted_content: "enc-1",
        content: [{ type: "reasoning_text", text: "plain thought" }],
        summary: [{ type: "summary_text", text: "brief summary" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "cmd" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "obs" }],
      },
      {
        type: "reasoning",
        encrypted_content: "enc-only",
        summary: [],
      },
    ]);
  });

  test("TelocityAgentModel extracts reasoning_details, sends reasoning when enabled, and stops immediately when disabled", async () => {
    const seenMessages: Array<Array<Record<string, unknown>>> = [];
    const orDetails = [{ type: "reasoning.text", index: 0, text: "deep plan" }];

    const llm = new LLM(
      {
        endpoint: "openrouter-chat",
        url: "http://localhost:8081/v1/chat/completions",
        chunkSize: 1,
        batchSize: 1,
        parallel: 1,
      },
      {
        // oxlint-disable-next-line require-await
        llmcall: async (messages, opts) => {
          seenMessages.push(
            structuredClone(messages) as unknown as Array<
              Record<string, unknown>
            >,
          );
          opts?.tracker?.appendUnencrypted("deep plan");
          opts?.endpointOptions?.onRawResponse?.({
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Final answer",
                  reasoning_details: orDetails,
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
            },
          });
          return "Final answer";
        },
      },
    );

    const model = new TelocityAgentModel({
      llm,
      endpoint: "openrouter-chat",
      streaming: false,
      preserveReasoning: true,
    });

    const turn1 = await model.query([{ role: "user", content: "start" }]);
    expect(turn1.extra?.reasoningPreserved).toBe(true);
    expect(turn1.extra?.reasoning?.details).toEqual(orDetails);
    expect(turn1.extra?.actions).toEqual([]);
    expect(extractReasoningDetails(turn1.extra?.response)).toEqual(orDetails);

    // Turn 2 with preserveReasoning=true forwards reasoning fields
    await model.query([
      { role: "user", content: "start" },
      turn1,
      { role: "user", content: "follow-up" },
    ]);
    expect(seenMessages[1]?.[1]?.["reasoning_content"]).toBe("deep plan");
    expect(seenMessages[1]?.[1]?.["reasoning_details"]).toEqual(orDetails);

    // Simulate /r off: preserveReasoning becomes false, historical trajectory stays intact
    model.updateRuntime({ llm, preserveReasoning: false });
    const turn3 = await model.query([
      { role: "user", content: "start" },
      turn1,
      { role: "user", content: "follow-up" },
    ]);
    expect(turn3.extra?.reasoningPreserved).toBeUndefined();
    expect(seenMessages[2]?.[1]).toEqual({
      role: "assistant",
      content: "Final answer",
    });
    expect(turn1.extra?.reasoning?.unencrypted).toBe("deep plan");
    expect(turn1.extra?.reasoning?.details).toEqual(orDetails);
  });

  /**
   * Native tool path end to end, in pipeline order: chunked streaming deltas
   * accumulate into one `tool_calls` entry, the Responses strategy maps calls
   * to `function_call`/`function_call_output`, `prepareApiMessages` repairs a
   * rejected call with a synthetic observation (or flattens calls when
   * `includeTools` is false), and `TelocityAgentModel` sends the five-tool
   * schema on `query` but turns an empty reply into a `FormatError`.
   */
  test("native tools: streaming accumulation, Responses API mapping, history repair, and TelocityAgentModel execution", async () => {
    // 1. ChatCompletionsStrategy accumulates chunked delta.tool_calls
    const chatStrat = new ChatCompletionsStrategy();
    const chatCtx = {
      commonParams: { model: "m" },
      reasoningTracker: new ReasoningTracker(),
    };
    const acc = chatStrat.createAccumulator([], chatCtx);
    chatStrat.accumulateChunk(
      acc,
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "bash", arguments: '{"com' },
                },
              ],
            },
          },
        ],
      },
      chatCtx,
    );
    chatStrat.accumulateChunk(
      acc,
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: 'mand":"echo hi"}' },
                },
              ],
            },
          },
        ],
      },
      chatCtx,
    );
    const finalized = chatStrat.finalizeAccumulator(acc, "", chatCtx);
    const extracted = extractToolCalls(finalized);
    expect(extracted).toEqual([
      {
        id: "call_abc",
        type: "function",
        function: { name: "bash", arguments: '{"command":"echo hi"}' },
      },
    ]);

    // 2. ResponsesStrategy maps tool_calls and role: "tool" to function_call / function_call_output
    const respStrat = new ResponsesStrategy();
    const respPayload = respStrat.buildPayload(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "task" },
        {
          role: "assistant",
          content: "",
          tool_calls: extracted,
        },
        {
          role: "tool",
          tool_call_id: "call_abc",
          content: "<returncode>0</returncode>\n<output>hi\n</output>",
        },
      ],
      chatCtx,
      false,
    );
    expect(respPayload.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "task" }],
      },
      {
        type: "function_call",
        call_id: "call_abc",
        name: "bash",
        arguments: '{"command":"echo hi"}',
      },
      {
        type: "function_call_output",
        call_id: "call_abc",
        output: "<returncode>0</returncode>\n<output>hi\n</output>",
      },
    ]);

    // 3. prepareApiMessages pairs tool_call_id, repairs skipped calls, and flattens when includeTools=false
    const history: AgentMessage[] = [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "",
        extra: { toolCalls: extracted },
      },
      {
        role: "user",
        content: "User rejected command.",
        extra: { interruptType: "UserRejection" },
      },
    ];
    const repaired = prepareApiMessages(history, { includeTools: true });
    expect(repaired[2]?.role).toBe("tool");
    expect(repaired[2]?.tool_call_id).toBe("call_abc");
    expect(repaired[3]).toEqual({
      role: "user",
      content: "User rejected command.",
    });

    const flattened = prepareApiMessages(history, { includeTools: false });
    expect(flattened[1]?.role).toBe("assistant");
    expect(flattened[1]?.tool_calls).toBeUndefined();
    expect(String(flattened[1]?.content)).toContain("[tool_call bash:");

    // 4. TelocityAgentModel always sends 5 tools on query(), omits tools on queryText(), and rejects empty responses
    const seenOverrides: Array<unknown> = [];
    let callNum = 0;
    const llm = new LLM(
      {
        endpoint: "chatcompletions",
        url: "http://localhost:8081/v1/chat/completions",
        chunkSize: 1,
        batchSize: 1,
        parallel: 1,
      },
      {
        // oxlint-disable-next-line require-await
        llmcall: async (_messages, opts) => {
          seenOverrides.push(opts?.overrides);
          callNum += 1;
          if (callNum === 1) {
            opts?.endpointOptions?.onRawResponse?.({
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "bash", arguments: '{"cmd":"ls"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            });
            return "";
          }
          if (callNum === 2) {
            opts?.endpointOptions?.onRawResponse?.({
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "summary" },
                  finish_reason: "stop",
                },
              ],
            });
            return "summary";
          }
          // Call 3: empty response with no tool calls -> FormatError
          opts?.endpointOptions?.onRawResponse?.({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "   " },
                finish_reason: "stop",
              },
            ],
          });
          return "   ";
        },
      },
    );
    const model = new TelocityAgentModel({
      llm,
      endpoint: "chatcompletions",
      streaming: false,
    });
    const reply = await model.query([{ role: "user", content: "go" }]);
    expect(reply.extra?.actions).toEqual([
      { command: "ls", toolCallId: "call_1", toolName: "bash" },
    ]);
    const obs = model.formatObservationMessages(reply, [
      { output: "file.txt\n", returncode: 0, exceptionInfo: "" },
    ]);
    expect(obs[0]?.extra?.toolCallId).toBe("call_1");
    expect(
      (seenOverrides[0] as { tools?: unknown[] } | undefined)?.tools,
    ).toHaveLength(5);

    await model.queryText([{ role: "user", content: "summarize" }]);
    expect(seenOverrides[1]).toBeUndefined();

    await expect(
      model.query([{ role: "user", content: "empty?" }]),
    ).rejects.toThrow(FormatError);
  });

  test("native 5-tool suite: definitions, parameter aliasing, verbose errors, and atomic file tools with diffs", async () => {
    const chatDefs = buildToolDefinitions("chatcompletions", {
      defaultTimeoutSec: 120,
    });
    expect(chatDefs).toHaveLength(5);
    expect(
      chatDefs.map((d) => ("function" in d ? d.function.name : d.name)),
    ).toEqual(["bash", "read", "edit", "write", "fetch"]);

    const respDefs = buildToolDefinitions("responses");
    expect(respDefs).toHaveLength(5);
    expect(respDefs.every((d) => !("function" in d))).toBe(true);

    const bashRes = normalizeToolAction(
      "bash",
      { cmd: "npm test", timeout_seconds: "180" },
      "c1",
    );
    expect(bashRes.action).toEqual({
      command: "npm test",
      toolCallId: "c1",
      toolName: "bash",
      timeoutSec: 180,
    });

    // Legacy mswea_bash_command name is no longer accepted
    expect(
      normalizeToolAction("mswea_bash_command", { command: "ls" }, "c_old")
        .error,
    ).toContain("Unknown tool");

    const badRead = normalizeToolAction("read", { bogus: 123 }, "c2");
    expect(badRead.error).toContain('missing required argument "path"');
    expect(badRead.error).toContain('Unknown argument "bogus"');
    expect(badRead.error).toContain("offset");
    expect(badRead.error).toContain("limit");

    const readRes = normalizeToolAction(
      "read",
      { file_path: "a.ts", start_line: 2, max_lines: 5 },
      "c3",
    );
    expect(readRes.action).toEqual({
      toolName: "read",
      toolCallId: "c3",
      path: "a.ts",
      offset: 2,
      limit: 5,
      summary: "read a.ts (offset=2, limit=5)",
    });

    const editSingle = normalizeToolAction(
      "edit",
      { file: "a.ts", old_string: "foo", new_string: "bar" },
      "c4",
    );
    expect(editSingle.action).toEqual({
      toolName: "edit",
      toolCallId: "c4",
      path: "a.ts",
      edits: [{ oldText: "foo", newText: "bar" }],
      summary: "edit a.ts (1 replacement)",
    });

    const fetchNormalized = normalizeToolAction(
      "fetch",
      { uri: "https://example.com/docs", raw: true, timeout_seconds: 15 },
      "c_fetch",
    );
    expect(fetchNormalized.action).toEqual({
      toolName: "fetch",
      toolCallId: "c_fetch",
      url: "https://example.com/docs",
      raw: true,
      timeoutSec: 15,
      summary: "fetch https://example.com/docs (raw, timeout=15s)",
    });

    expect(
      normalizeToolAction(
        "fetch",
        { url: "file:///etc/passwd" },
        "c_bad_scheme",
      ).error,
    ).toContain("Only http:// and https:// are allowed");
    expect(
      normalizeToolAction("fetch", { url: "not a url" }, "c_bad_url").error,
    ).toContain("invalid URL");
    expect(
      normalizeToolAction(
        "fetch",
        { url: "https://example.com", raw: "maybe" },
        "c_bad_raw",
      ).error,
    ).toContain('parameter "raw" must be a boolean');

    const badTool = normalizeToolAction("apply_patch", {}, "c5");
    expect(badTool.error).toContain("bash, read, edit, write, fetch");

    // Real filesystem execution: write, read, image notice, multi-edit with diff, overlap rejection, CRLF preservation
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-tools-test-"),
    );
    try {
      const writeRes = normalizeToolAction(
        "write",
        {
          filename: "sub/sample.ts",
          contents: "line1\nconst a = 1;\nconst b = 2;\nconst c = 3;\n",
        },
        "w1",
      );
      if (writeRes.action?.toolName !== "write") {
        throw new Error("Expected write action");
      }
      const writeOut = await executeFileTool(writeRes.action, tmpDir);
      expect(writeOut.returncode).toBe(0);
      expect(writeOut.output).toContain("Wrote sub/sample.ts (4 lines,");

      const rAction = normalizeToolAction(
        "read",
        { path: "sub/sample.ts", offset: 2, limit: 2 },
        "r1",
      );
      if (rAction.action?.toolName !== "read") {
        throw new Error("Expected read action");
      }
      const readOut = await executeFileTool(rAction.action, tmpDir);
      expect(readOut.returncode).toBe(0);
      expect(readOut.output).toContain("2: const a = 1;");
      expect(readOut.output).toContain("3: const b = 2;");
      expect(readOut.output).toContain("offset=4");

      await fs.writeFile(
        path.join(tmpDir, "chart.png"),
        Buffer.from([137, 80, 78, 71]),
      );
      const imgRes = normalizeToolAction(
        "read",
        { path: "chart.png" },
        "r_img",
      );
      if (imgRes.action?.toolName !== "read") {
        throw new Error("Expected read action");
      }
      const imgOut = await executeFileTool(imgRes.action, tmpDir);
      expect(imgOut.returncode).toBe(0);
      expect(imgOut.output).toContain("Image chart.png [image/png]");

      const eAction = normalizeToolAction(
        "edit",
        {
          path: "sub/sample.ts",
          edits: [
            { old_string: "const a = 1;", new_string: "const a = 10;" },
            { old_string: "const c = 3;", new_string: "const c = 30;" },
          ],
        },
        "e1",
      );
      if (eAction.action?.toolName !== "edit") {
        throw new Error("Expected edit action");
      }
      const editOut = await executeFileTool(eAction.action, tmpDir);
      expect(editOut.returncode).toBe(0);
      expect(editOut.output).toContain("Edited sub/sample.ts (2 replacements)");
      expect(editOut.output).toContain("- 2: const a = 1;");
      expect(editOut.output).toContain("+ 2: const a = 10;");
      expect(editOut.output).toContain("- 4: const c = 3;");
      expect(editOut.output).toContain("+ 4: const c = 30;");

      // Unequal per-hunk deltas: the after-context of hunk 2 must include the
      // cumulative shift of hunk 1, not just hunk 2's own delta.
      const diffWrite = normalizeToolAction(
        "write",
        {
          filename: "sub/diff.ts",
          contents: "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\n",
        },
        "w_diff",
      );
      if (diffWrite.action?.toolName !== "write") {
        throw new Error("Expected write action");
      }
      await executeFileTool(diffWrite.action, tmpDir);

      const diffEdit = normalizeToolAction(
        "edit",
        {
          path: "sub/diff.ts",
          edits: [
            { old_string: "beta", new_string: "BETA\nBETA2" },
            { old_string: "zeta", new_string: "ZETA-A\nZETA-B\nZETA-C" },
          ],
        },
        "e_diff",
      );
      if (diffEdit.action?.toolName !== "edit") {
        throw new Error("Expected edit action");
      }
      const diffOut = await executeFileTool(diffEdit.action, tmpDir);
      expect(diffOut.returncode).toBe(0);
      expect(diffOut.output).toContain("+ 7: ZETA-A");
      expect(diffOut.output).toContain("+ 9: ZETA-C");
      expect(diffOut.output).toContain("  10: eta");
      expect(diffOut.output).not.toContain("  9: eta");

      const overlapAction = normalizeToolAction(
        "edit",
        {
          path: "sub/sample.ts",
          edits: [
            { oldText: "const a = 10;\nconst b = 2;", newText: "x" },
            { oldText: "const b = 2;\nconst c = 30;", newText: "y" },
          ],
        },
        "e2",
      );
      if (overlapAction.action?.toolName !== "edit") {
        throw new Error("Expected edit action");
      }
      const overlapOut = await executeFileTool(overlapAction.action, tmpDir);
      expect(overlapOut.returncode).toBe(1);
      expect(overlapOut.exceptionInfo).toContain("overlap");

      const crlfPath = path.join(tmpDir, "win.txt");
      await fs.writeFile(crlfPath, "alpha\r\nbeta\r\ngamma\r\n", "utf-8");
      const crlfEdit = normalizeToolAction(
        "edit",
        { path: "win.txt", oldText: "alpha\nbeta", newText: "ALPHA\nBETA" },
        "e3",
      );
      if (crlfEdit.action?.toolName !== "edit") {
        throw new Error("Expected edit action");
      }
      const crlfOut = await executeFileTool(crlfEdit.action, tmpDir);
      expect(crlfOut.returncode).toBe(0);
      expect(await fs.readFile(crlfPath, "utf-8")).toBe(
        "ALPHA\r\nBETA\r\ngamma\r\n",
      );

      expect(Array.isArray(groupMembers(process.pid))).toBe(true);
      expect(typeof isBackgroundJob(process.pid)).toBe("boolean");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  /**
   * `executeFetchTool` against an injected `fetchImpl` (the network boundary):
   * HTML reduction plus redirect reporting, raw mode, non-2xx bodies, binary
   * notices, download caps, and the two abort paths — a fetch timeout resolves
   * `timedOut`, while an already-aborted caller signal rejects `ABORT_ERR`.
   */
  test("fetch tool extracts HTML text, supports raw mode, handles HTTP errors, binary, truncation, timeout, and abort", async () => {
    const sampleHtml = `<!doctype html>
<html>
  <head>
    <title>Docs &amp; Guide</title>
    <style>body { color: red; }</style>
    <script>console.log("hidden");</script>
  </head>
  <body>
    <h1>Welcome</h1>
    <p>Read &lt;carefully&gt; &#x27;now&#39;.</p>
    <ul><li>Item 1</li><li>Item 2</li></ul>
  </body>
</html>`;

    const extracted = extractTextFromHtml(sampleHtml);
    expect(extracted.title).toBe("Docs & Guide");
    expect(extracted.text).toContain("# Welcome");
    expect(extracted.text).toContain("Read <carefully> 'now'.");
    expect(extracted.text).toContain("- Item 1");
    expect(extracted.text).not.toContain("hidden");
    expect(extracted.text).not.toContain("color: red");

    // 1. HTML default extraction + redirect header
    const htmlRes = await executeFetchTool(
      fetchAction("https://example.com/start") as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        fetchImpl: () => {
          const res = new Response(sampleHtml, {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html; charset=utf-8" },
          });
          Object.defineProperty(res, "url", {
            value: "https://example.com/final",
          });
          return Promise.resolve(res);
        },
      },
    );
    expect(htmlRes.returncode).toBe(0);
    expect(htmlRes.output).toContain(
      "URL: https://example.com/final (redirected from https://example.com/start)",
    );
    expect(htmlRes.output).toContain("Title: Docs & Guide");
    expect(htmlRes.output).toContain("# Welcome");
    expect(htmlRes.output).not.toContain("<script>");

    // 2. raw=true returns verbatim HTML
    const rawRes = await executeFetchTool(
      fetchAction("https://example.com/raw", { raw: true }) as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        fetchImpl: () =>
          Promise.resolve(
            new Response(sampleHtml, {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
          ),
      },
    );
    expect(rawRes.returncode).toBe(0);
    expect(rawRes.output).toContain("<h1>Welcome</h1>");

    // 3. HTTP 404 returns returncode 1 + error body
    const notFound = await executeFetchTool(
      fetchAction("https://example.com/missing") as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        fetchImpl: () =>
          Promise.resolve(
            new Response('{"error":"not found"}', {
              status: 404,
              statusText: "Not Found",
              headers: { "content-type": "application/json" },
            }),
          ),
      },
    );
    expect(notFound.returncode).toBe(1);
    expect(notFound.exceptionInfo).toContain("404");
    expect(notFound.output).toContain('{"error":"not found"}');

    // 4. Binary response notice
    const binaryRes = await executeFetchTool(
      fetchAction("https://example.com/logo.png") as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        fetchImpl: () =>
          Promise.resolve(
            new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]), {
              status: 200,
              headers: { "content-type": "image/png" },
            }),
          ),
      },
    );
    expect(binaryRes.returncode).toBe(0);
    expect(binaryRes.output).toContain("Binary response");

    // 5. Streaming download cap truncation
    const cappedRes = await executeFetchTool(
      fetchAction("https://example.com/big") as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        maxDownloadBytes: 64,
        fetchImpl: () =>
          Promise.resolve(
            new Response("X".repeat(200), {
              status: 200,
              headers: { "content-type": "text/plain" },
            }),
          ),
      },
    );
    expect(cappedRes.returncode).toBe(0);
    expect(cappedRes.output).toContain("download stopped");

    // 6. Timeout handling
    const timedOut = await executeFetchTool(
      fetchAction("https://example.com/slow", { timeoutSec: 0.05 }) as Extract<
        AgentAction,
        { toolName: "fetch" }
      >,
      {
        fetchImpl: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Timeout");
              err.name = "TimeoutError";
              reject(err);
            });
          }),
      },
    );
    expect(timedOut.returncode).toBe(1);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exceptionInfo).toContain("timed out");

    // 7. Caller AbortSignal throws ABORT_ERR
    const ac = new AbortController();
    ac.abort("SIGINT");
    await expect(
      executeFetchTool(
        fetchAction("https://example.com/aborted") as Extract<
          AgentAction,
          { toolName: "fetch" }
        >,
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ code: "ABORT_ERR" });
  });

  test("TelocityAgentModel converts MAX_TOKENS_REACHED into FormatError with length finishReason", async () => {
    const llm = new LLM(
      {
        endpoint: "chatcompletions",
        url: "http://localhost:8081/v1/chat/completions",
        chunkSize: 1,
        batchSize: 1,
        parallel: 1,
      },
      {
        // oxlint-disable-next-line require-await
        llmcall: async () => {
          throw createError("Max tokens reached", {
            code: "MAX_TOKENS_REACHED",
            immediateExitCode: false,
          });
        },
      },
    );

    const model = new TelocityAgentModel({ llm, streaming: false });
    try {
      await model.query([{ role: "user", content: "go" }]);
      throw new Error("Expected FormatError");
    } catch (err) {
      expect(err).toBeInstanceOf(FormatError);
      const fe = err as FormatError;
      expect(fe.messages[0]?.content).toContain("finish_reason=length");
    }
  });
});

describe("Context managers", () => {
  test("FullContextManager returns all messages", async () => {
    const mgr = new FullContextManager();
    const model = new MockAgentModel([]);
    const agent = new SweAgent(model, new MockEnvironment());
    agent.messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "o1" },
    ];
    const selected = await mgr.selectMessages(agent);
    expect(selected).toHaveLength(4);
  });

  test("TruncateContextManager preserves system+task and drops oldest turns", async () => {
    const mgr = new TruncateContextManager({
      contextWindow: 100,
      threshold: 0.8,
      keepRatio: 0.5,
    });
    const model = new MockAgentModel([]);
    const agent = new SweAgent(model, new MockEnvironment());
    agent.messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "a1 " + "x".repeat(120) },
      { role: "user", content: "o1 " + "y".repeat(120) },
      {
        role: "assistant",
        content: "a2 short",
        extra: { usage: { totalTokens: 95 } },
      },
      { role: "user", content: "o2 short" },
    ];

    const selected = await mgr.selectMessages(agent);
    expect(selected[0]?.content).toBe("sys");
    expect(selected[1]?.content).toBe("task");
    expect(selected[2]?.content).toBe("a2 short");
    expect(selected[3]?.content).toBe("o2 short");
    expect(mgr.serialize()["n_truncations"]).toBe(1);
  });

  test("token estimation and truncation handle preserveReasoning, toolCalls, openrouter deduplication, and /r transitions", async () => {
    const bigThought = "t".repeat(400);
    const assistantMsg: AgentMessage = {
      role: "assistant",
      content: "short cmd",
      extra: {
        reasoningPreserved: true,
        reasoning: {
          unencrypted: bigThought,
          details: [{ type: "reasoning.text", index: 0, text: bigThought }],
        },
        usage: {
          promptTokens: 500,
          completionTokens: 110,
          totalTokens: 610,
        },
      },
    };

    const plainEst = estimateMessageTokens(assistantMsg, {
      preserveReasoning: false,
    });
    const chatEst = estimateMessageTokens(assistantMsg, {
      preserveReasoning: true,
      endpoint: "chatcompletions",
    });
    const orEst = estimateMessageTokens(assistantMsg, {
      preserveReasoning: true,
      endpoint: "openrouter-chat",
    });

    expect(plainEst).toBeLessThan(20);
    expect(chatEst).toBeGreaterThan(100);
    expect(orEst).toBeGreaterThan(100);
    expect(orEst).toBeLessThan(chatEst + 30);

    // Native toolCalls are always counted in token estimation
    const toolCallMsg: AgentMessage = {
      role: "assistant",
      content: "",
      extra: {
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({
                path: "a.ts",
                content: "z".repeat(400),
              }),
            },
          },
        ],
      },
    };
    expect(estimateMessageTokens(toolCallMsg)).toBeGreaterThan(100);

    const msgs: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      assistantMsg,
      { role: "user", content: "obs" },
    ];

    expect(
      estimateContextTokens(msgs, {
        preserveReasoning: true,
        endpoint: "chatcompletions",
      }),
    ).toBe(610 + estimateMessageTokens(msgs[3]!));

    const afterOff = estimateContextTokens(msgs, {
      preserveReasoning: false,
      endpoint: "chatcompletions",
    });
    expect(afterOff).toBeLessThan(60);

    const nonPreservedMsgs: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "short cmd",
        extra: {
          reasoning: { unencrypted: bigThought },
          usage: {
            promptTokens: 50,
            completionTokens: 500,
            totalTokens: 550,
          },
        },
      },
      { role: "user", content: "obs" },
    ];
    expect(
      estimateContextTokens(nonPreservedMsgs, {
        preserveReasoning: false,
      }),
    ).toBe(
      50 +
        estimateMessageTokens(nonPreservedMsgs[2]!, {
          preserveReasoning: false,
        }) +
        estimateMessageTokens(nonPreservedMsgs[3]!),
    );

    const afterOn = estimateContextTokens(nonPreservedMsgs, {
      preserveReasoning: true,
      endpoint: "chatcompletions",
    });
    expect(afterOn).toBeGreaterThan(100);

    const multiTurn: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "a1",
        extra: {
          reasoningPreserved: true,
          reasoning: { unencrypted: "r".repeat(400) },
        },
      },
      { role: "user", content: "o1" },
      {
        role: "assistant",
        content: "a2",
        extra: {
          reasoningPreserved: true,
          usage: { promptTokens: 150, totalTokens: 160 },
        },
      },
      { role: "user", content: "o2" },
    ];

    expect(
      findTruncationStart(multiTurn, 2, 80, {
        preserveReasoning: false,
        endpoint: "chatcompletions",
      }),
    ).toBeNull();
    expect(
      findTruncationStart(multiTurn, 2, 80, {
        preserveReasoning: true,
        endpoint: "chatcompletions",
      }),
    ).toBe(4);

    const truncMgr = new TruncateContextManager({
      contextWindow: 160,
      threshold: 0.9,
      keepRatio: 0.5,
    });
    const preservingModel: AgentModel = {
      contextWindow: 160,
      preserveReasoning: true,
      endpoint: "chatcompletions",
      query: () => Promise.reject(new Error("unused")),
      queryText: () => Promise.reject(new Error("unused")),
      formatObservationMessages: () => [],
      serialize: () => ({}),
    };
    const agent = new SweAgent(preservingModel, new MockEnvironment());
    agent.messages = multiTurn;
    const selected = await truncMgr.selectMessages(agent);
    expect(selected.map((m) => m.content)).toEqual(["sys", "task", "a2", "o2"]);
  });

  test("CompactContextManager summarizes history via queryText and preserves trajectory", async () => {
    const model = new MockAgentModel([], {
      contextWindow: 100,
      textResponses: ["1. Task: fix bug\n8. Next: finish"],
    });
    const agent = new SweAgent(model, new MockEnvironment());
    agent.messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "a1 " + "x".repeat(200) },
      { role: "user", content: "o1 " + "y".repeat(200) },
      {
        role: "assistant",
        content: "a2",
        extra: { usage: { totalTokens: 95 } },
      },
      { role: "user", content: "o2" },
    ];

    const mgr = new CompactContextManager({
      contextWindow: 100,
      threshold: 0.8,
    });
    const selected = await mgr.selectMessages(agent);

    expect(model.recordedTextQueries).toHaveLength(1);
    expect(selected).toHaveLength(3);
    expect(selected[0]?.content).toBe("sys");
    expect(selected[1]?.content).toBe("task");
    expect(selected[2]?.content).toContain("[Context compaction]");
    expect(selected[2]?.content).toContain("1. Task: fix bug");
    expect(agent.nCalls).toBe(1);
    expect(agent.cost).toBeCloseTo(0.01);
    expect(agent.messages).toHaveLength(7);
    expect(mgr.serialize()["n_compactions"]).toBe(1);
  });

  test("stops compacting after an empty summary instead of billing every step", async () => {
    const model = new MockAgentModel([], {
      contextWindow: 100,
      textResponses: [""],
    });
    const agent = new SweAgent(model, new MockEnvironment());
    agent.messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "a1 " + "x".repeat(200) },
      { role: "user", content: "o1 " + "y".repeat(200) },
      { role: "assistant", content: "a2 " + "z".repeat(200) },
      { role: "user", content: "o2" },
    ];
    const mgr = new CompactContextManager({
      contextWindow: 100,
      threshold: 0.8,
    });

    let first: AgentMessage[] = [];
    const warningOut = await withCapturedConsole(async () => {
      first = await mgr.selectMessages(agent);
    });
    expect(warningOut).toContain("empty summary");
    expect(model.recordedTextQueries).toHaveLength(1);
    expect(first).toHaveLength(agent.messages.length);
    expect(agent.nCalls).toBe(1);

    const second = await mgr.selectMessages(agent);
    // The failed attempt is not repeated on the next step.
    expect(model.recordedTextQueries).toHaveLength(1);
    expect(second).toHaveLength(agent.messages.length);
    expect(mgr.serialize()["compaction_disabled"]).toBe(true);
  });
});

describe("SweAgent core loop", () => {
  let tmpDir: string;

  beforeAll(async () => {
    await initTest();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "telocity-agent-unit-"));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("completes multi-step task with bash + fetch + plain-text submission and saves trajectory", async () => {
    const trajPath = path.join(tmpDir, "nested", "run.traj.json");
    const model = new MockAgentModel([
      {
        type: "actions",
        actions: [bashAction("ls -la")],
        cost: 0.02,
        totalTokens: 150,
      },
      {
        type: "actions",
        actions: [fetchAction("https://example.com/spec")],
        cost: 0.01,
        totalTokens: 100,
      },
      {
        type: "final",
        content: "Fixed bug in foo.ts",
        cost: 0.03,
        totalTokens: 200,
      },
    ]);
    const env = new MockEnvironment(
      () => ({ output: "foo.ts\n", returncode: 0, exceptionInfo: "" }),
      tmpDir,
    );

    const agent = new SweAgent(model, env, {
      outputPath: trajPath,
      fetchImpl: () =>
        Promise.resolve(
          new Response("spec v2", {
            status: 200,
            headers: { "content-type": "text/plain" },
          }),
        ),
    });
    const result = await agent.run("Fix foo.ts");

    expect(result.exitStatus).toBe("Submitted");
    expect(result.submission).toBe("Fixed bug in foo.ts");
    expect(result.steps).toBe(3);
    expect(result.cost).toBeCloseTo(0.06);
    expect(result.totalTokens).toBe(450);
    expect(env.executedCommands).toEqual(["ls -la"]);
    expect(
      agent.messages.some(
        (m) => m.role === "user" && m.content.includes("spec v2"),
      ),
    ).toBe(true);

    const saved = JSON.parse(
      await fs.readFile(trajPath, "utf-8"),
    ) as TrajectoryData;
    expect(saved.trajectory_format).toBe("mini-swe-agent-1.1");
    expect(saved.info.exit_status).toBe("Submitted");
    expect(saved.info.submission).toBe("Fixed bug in foo.ts");
    expect(saved.info.model_stats.api_calls).toBe(3);
    expect(saved.messages.at(-1)?.role).toBe("exit");
  });

  test("recovers from transient FormatError and halts on RepeatedFormatError", async () => {
    const recoveryModel = new MockAgentModel([
      {
        type: "error",
        error: new FormatError(
          [{ role: "user", content: "Format error: invalid JSON" }],
          { cost: 0.01 },
        ),
      },
      { type: "final", content: "Recovered cleanly.", cost: 0.01 },
    ]);
    const recoveryAgent = new SweAgent(recoveryModel, new MockEnvironment(), {
      maxConsecutiveFormatErrors: 3,
    });
    const ok = await recoveryAgent.run("Test recovery");
    expect(ok.exitStatus).toBe("Submitted");
    expect(ok.cost).toBeCloseTo(0.02);

    const brokenModel = new MockAgentModel([
      {
        type: "error",
        error: new FormatError([{ role: "user", content: "bad 1" }], {
          cost: 0.01,
        }),
      },
      {
        type: "error",
        error: new FormatError([{ role: "user", content: "bad 2" }], {
          cost: 0.01,
        }),
      },
    ]);
    const brokenAgent = new SweAgent(brokenModel, new MockEnvironment(), {
      maxConsecutiveFormatErrors: 2,
    });
    const failed = await brokenAgent.run("Test repeated format error");
    expect(failed.exitStatus).toBe("RepeatedFormatError");
    expect(failed.cost).toBeCloseTo(0.02);
  });

  test("enforces stepLimit and costLimit", async () => {
    const stepAgent = new SweAgent(
      new MockAgentModel([
        { type: "actions", actions: [bashAction("echo 1")] },
        { type: "actions", actions: [bashAction("echo 2")] },
      ]),
      new MockEnvironment(),
      { stepLimit: 1, costLimit: 0 },
    );
    const stepRes = await stepAgent.run("Step cap");
    expect(stepRes.exitStatus).toBe("LimitsExceeded");
    expect(stepRes.steps).toBe(1);

    const costAgent = new SweAgent(
      new MockAgentModel([
        { type: "actions", actions: [bashAction("echo 1")], cost: 1.5 },
        { type: "actions", actions: [bashAction("echo 2")], cost: 1.5 },
      ]),
      new MockEnvironment(),
      { stepLimit: 0, costLimit: 1.0 },
    );
    const costRes = await costAgent.run("Cost cap");
    expect(costRes.exitStatus).toBe("LimitsExceeded");
    expect(costRes.steps).toBe(1);
  });
});

describe("InteractiveSweAgent", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("human mode auto-approves in-workspace read/edit/write & fetch, and always prompts on bash and out-of-workspace files", async () => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-human-mode-"),
    );
    const workspace = path.join(parent, "ws");
    const outsideFile = path.join(parent, "outside.txt");
    try {
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(outsideFile, "outside secret\n", "utf-8");

      const model = new MockAgentModel([
        // Step 1: write inside workspace -> NO prompt
        {
          type: "actions",
          actions: [writeAction("src/app.ts", "export const v = 1;\n")],
        },
        // Step 2: read + edit inside workspace -> NO prompt
        {
          type: "actions",
          actions: [
            readAction("src/app.ts"),
            editAction("src/app.ts", [{ oldText: "v = 1", newText: "v = 2" }]),
          ],
        },
        // Step 3: fetch -> NO prompt
        {
          type: "actions",
          actions: [fetchAction("https://example.com/info")],
        },
        // Step 4: read outside workspace -> PROMPTS (user rejects)
        {
          type: "actions",
          actions: [readAction(outsideFile)],
        },
        // Step 5: write outside workspace -> PROMPTS (user approves)
        {
          type: "actions",
          actions: [writeAction(outsideFile, "updated outside\n")],
        },
        // Step 6: bash -> ALWAYS PROMPTS (user approves)
        {
          type: "actions",
          actions: [bashAction("echo checked")],
        },
        // Step 7: plain-text completion
        {
          type: "final",
          content: "All human-mode checks complete.",
        },
      ]);

      const env = new MockEnvironment(
        (cmd) => ({ output: `ran:${cmd}\n`, returncode: 0, exceptionInfo: "" }),
        workspace,
      );
      const ui = new MockUI([
        "Do not read outside.txt", // reject step 4 (outside read)
        "", // approve step 5 (outside write)
        "", // approve step 6 (bash)
      ]);

      const agent = new InteractiveSweAgent(model, env, {
        ui,
        mode: "human",
        confirmExit: false,
        enableSignalHandling: false,
        fetchImpl: () =>
          Promise.resolve(
            new Response("fetched ok", {
              status: 200,
              headers: { "content-type": "text/plain" },
            }),
          ),
      });

      const res = await agent.run("Test human mode gating");
      expect(res.exitStatus).toBe("Submitted");
      expect(res.submission).toBe("All human-mode checks complete.");
      // Only 3 prompts: outside read, outside write, and bash
      expect(ui.promptsSeen).toHaveLength(3);
      expect(env.executedCommands).toEqual(["echo checked"]);

      // Verify in-workspace write & edit ran automatically
      expect(
        await fs.readFile(path.join(workspace, "src/app.ts"), "utf-8"),
      ).toBe("export const v = 2;\n");
      // Verify approved out-of-workspace write ran after prompt
      expect(await fs.readFile(outsideFile, "utf-8")).toBe("updated outside\n");
      // Verify outside-workspace warnings were printed
      const joined = ui.printed.join("\n");
      expect(joined).toContain("outside the workspace");
      // Verify final answer is NOT duplicated by [Submitted] exit log
      const finalMatches =
        joined.match(/All human-mode checks complete\./g) ?? [];
      expect(finalMatches).toHaveLength(1);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  test("confirm mode prompts on EVERY tool (read, edit, write, fetch, bash), supports rejection & confirmExit", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-confirm-mode-"),
    );
    try {
      await fs.writeFile(path.join(tmpDir, "a.txt"), "hello\n", "utf-8");

      const model = new MockAgentModel([
        // Step 1: read inside workspace -> STILL prompts in confirm mode!
        { type: "actions", actions: [readAction("a.txt")] },
        // Step 2: fetch -> STILL prompts in confirm mode!
        {
          type: "actions",
          actions: [fetchAction("https://example.com/data")],
        },
        // Step 3: bash rejected by user
        { type: "actions", actions: [bashAction("rm -rf tmp")] },
        // Step 4: edit approved
        {
          type: "actions",
          actions: [editAction("a.txt", [{ oldText: "hello", newText: "hi" }])],
        },
        // Step 5: first plain-text completion -> user adds follow-up task
        { type: "final", content: "First draft done." },
        // Step 6: final plain-text completion -> user presses Enter to exit
        { type: "final", content: "Follow-up complete." },
      ]);

      const env = new MockEnvironment(undefined, tmpDir);
      const ui = new MockUI([
        "", // approve read
        "", // approve fetch
        "Do not delete tmp", // reject bash
        "", // approve edit
        "Also verify edge cases", // follow-up task at confirmExit
        "", // confirm exit
      ]);

      const agent = new InteractiveSweAgent(model, env, {
        ui,
        mode: "confirm",
        confirmExit: true,
        enableSignalHandling: false,
        fetchImpl: () =>
          Promise.resolve(
            new Response("ok", {
              status: 200,
              headers: { "content-type": "text/plain" },
            }),
          ),
      });

      const result = await agent.run("Careful task");

      expect(result.exitStatus).toBe("Submitted");
      expect(result.submission).toBe("Follow-up complete.");
      expect(env.executedCommands).toEqual([]);
      expect(ui.promptsSeen).toHaveLength(6);
      expect(await fs.readFile(path.join(tmpDir, "a.txt"), "utf-8")).toBe(
        "hi\n",
      );

      const allUserTexts = agent.messages
        .filter((m) => m.role === "user")
        .map((m) => m.content)
        .join("\n");
      expect(allUserTexts).toContain("Do not delete tmp");
      expect(allUserTexts).toContain(
        "The user added a new task: Also verify edge cases",
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("mode switching (/u, /c, /y) at confirmation prompt dynamically re-evaluates permissions", async () => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-switch-mode-"),
    );
    const workspace = path.join(parent, "ws");
    const outsideFile = path.join(parent, "out.txt");
    try {
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(path.join(workspace, "in.txt"), "v1\n", "utf-8");

      const model = new MockAgentModel([
        // Step 1 (in confirm): in-workspace edit -> user types /u -> auto-executes immediately!
        {
          type: "actions",
          actions: [editAction("in.txt", [{ oldText: "v1", newText: "v2" }])],
        },
        // Step 2 (now in human): out-of-workspace write -> prompts; user types /c (still prompts!), then /y (executes!)
        {
          type: "actions",
          actions: [writeAction(outsideFile, "from yolo\n")],
        },
        // Step 3 (now in yolo): bash -> NO prompt!
        {
          type: "actions",
          actions: [bashAction("echo free")],
        },
        { type: "final", content: "Switched cleanly." },
      ]);

      const env = new MockEnvironment(undefined, workspace);
      const ui = new MockUI([
        "/h", // show help
        "/c", // already in confirm mode
        "/u", // switch to human -> in-workspace edit proceeds immediately
        "/c", // switch to confirm on out-of-workspace write -> still prompts!
        "/u", // switch back to human -> out-of-workspace STILL prompts!
        "/y", // switch to yolo -> out-of-workspace write executes immediately!
      ]);

      const agent = new InteractiveSweAgent(model, env, {
        ui,
        mode: "confirm",
        confirmExit: false,
        enableSignalHandling: false,
      });

      const res = await agent.run("Mode switch test");
      expect(res.exitStatus).toBe("Submitted");
      expect(agent.config.mode).toBe("yolo");
      expect(await fs.readFile(path.join(workspace, "in.txt"), "utf-8")).toBe(
        "v2\n",
      );
      expect(await fs.readFile(outsideFile, "utf-8")).toBe("from yolo\n");
      expect(env.executedCommands).toEqual(["echo free"]);
      expect(ui.printed.join("\n")).toContain("Already in confirm mode");
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  test("mode and quit commands are matched case-insensitively", async () => {
    const model = new MockAgentModel([]);
    const ui = new MockUI(["/Y", "/Q"]);
    const agent = new InteractiveSweAgent(model, new MockEnvironment(), {
      ui,
      mode: "confirm",
      confirmExit: false,
      enableSignalHandling: false,
    });

    await expect(agent.promptForTask()).resolves.toBeNull();
    expect(agent.config.mode).toBe("yolo");
  });

  test("fails closed if InteractiveSweAgent requires confirmation in a non-interactive UI", async () => {
    const model = new MockAgentModel([
      { type: "actions", actions: [bashAction("echo danger")] },
      { type: "final", content: "Aborted bash." },
    ]);
    const env = new MockEnvironment();
    const ui = new MockUI([], { interactive: false });

    const agent = new InteractiveSweAgent(model, env, {
      ui,
      mode: "human",
      confirmExit: false,
      enableSignalHandling: false,
    });

    const res = await agent.run("Non-interactive guard");
    expect(res.exitStatus).toBe("Submitted");
    expect(env.executedCommands).toEqual([]);
    expect(
      agent.messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("Interactive confirmation is required"),
      ),
    ).toBe(true);
  });

  test("prompts for higher limits on LimitsExceeded in interactive mode and continues", async () => {
    const model = new MockAgentModel([
      { type: "actions", actions: [bashAction("echo step1")] },
      { type: "final", content: "Done after limit bump." },
    ]);
    const env = new MockEnvironment();
    const ui = new MockUI(["5", "0"], { interactive: true });

    const agent = new InteractiveSweAgent(model, env, {
      ui,
      mode: "yolo",
      stepLimit: 1,
      costLimit: 0,
      confirmExit: false,
      enableSignalHandling: false,
    });

    const res = await agent.run("Extend limits");
    expect(res.exitStatus).toBe("Submitted");
    expect(res.steps).toBe(2);
  });

  test("handles /m multiline rejection, /q clean exit, and mid-step AbortSignal interruption", async () => {
    const model1 = new MockAgentModel([
      { type: "actions", actions: [bashAction("echo first")] },
      { type: "actions", actions: [bashAction("echo second")] },
    ]);
    const env1 = new MockEnvironment();
    const ui1 = new MockUI(["/m", "/q"], {
      interactive: true,
      multilineAnswers: ["Line 1 feedback\nLine 2 feedback"],
    });
    const agent1 = new InteractiveSweAgent(model1, env1, {
      ui: ui1,
      mode: "confirm",
      confirmExit: false,
      enableSignalHandling: false,
    });
    const res1 = await agent1.run("Multiline & quit test");
    expect(res1.exitStatus).toBe("UserExit");
    expect(env1.executedCommands).toEqual([]);
    expect(
      agent1.messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("Line 1 feedback\nLine 2 feedback"),
      ),
    ).toBe(true);

    const model2 = new MockAgentModel([
      { type: "actions", actions: [bashAction("sleep 100")] },
      { type: "final", content: "Recovered!" },
    ]);
    let firstExec = true;
    const env2 = new MockEnvironment(() => {
      if (firstExec) {
        firstExec = false;
        throw createError("Processing aborted.", {
          code: "ABORT_ERR",
          immediateExitCode: false,
        });
      }
      return { output: "ok\n", returncode: 0, exceptionInfo: "" };
    });
    const ui2 = new MockUI(["Try a faster approach"], { interactive: true });
    const agent2 = new InteractiveSweAgent(model2, env2, {
      ui: ui2,
      mode: "yolo",
      confirmExit: false,
      enableSignalHandling: false,
    });
    const abortCtrl = new AbortController();
    abortCtrl.abort("SIGINT");
    await expect(agent2.step(abortCtrl.signal)).rejects.toThrow(
      "UserInterruption",
    );
  });

  test("handles interactive /r, /e, /reload, and /status slash commands cleanly", async () => {
    const calls: string[] = [];
    let state: RuntimeStatusInfo = {
      paramsKey: "qwen",
      modelName: "qwenmoe",
      reasoningType: "reason_and_instruct",
      useReasoning: true,
      activeVariant: "reasoning",
      effort: "high",
      effortPaths: ["chat_template_kwargs.reasoning_effort"],
      contextWindow: 65536,
      imageSupport: false,
    };

    const mockController: AgentRuntimeController = {
      getStatus: () => ({ ...state, effortPaths: [...state.effortPaths] }),
      // oxlint-disable-next-line require-await
      setReasoning: async (enabled) => {
        const next = enabled === undefined ? !state.useReasoning : enabled;
        const changed = next !== state.useReasoning;
        state = {
          ...state,
          useReasoning: next,
          activeVariant: next ? "reasoning" : "instruct",
          effort: next ? state.effort : null,
        };
        calls.push(`reason:${String(next)}`);
        return { changed, supported: true, status: state };
      },
      // oxlint-disable-next-line require-await
      setEffort: async (effort) => {
        calls.push(`effort:${effort}`);
        if (effort === "reset") {
          state = { ...state, effort: "high" };
          return { applied: true, switchedToReasoning: false, status: state };
        }
        const switchedToReasoning = !state.useReasoning;
        state = {
          ...state,
          useReasoning: true,
          activeVariant: "reasoning",
          effort,
        };
        return { applied: true, switchedToReasoning, status: state };
      },
      // oxlint-disable-next-line require-await
      reload: async () => {
        calls.push("reload");
        return state;
      },
      // oxlint-disable-next-line require-await
      shutdown: async () => {},
    };

    const model = new MockAgentModel([
      { type: "actions", actions: [bashAction("echo done")] },
      { type: "final", content: "Finished." },
    ]);
    const env = new MockEnvironment();
    const ui = new MockUI([
      "/status",
      "/r off",
      "/e",
      "/e bogus",
      "/e none",
      "/e reset",
      "/reload",
      "", // confirm bash action
    ]);

    const agent = new InteractiveSweAgent(model, env, {
      ui,
      runtimeController: mockController,
      mode: "confirm",
      confirmExit: false,
      enableSignalHandling: false,
    });

    const res = await agent.run("Test slash controls");
    expect(res.exitStatus).toBe("Submitted");
    expect(calls).toEqual([
      "reason:false",
      "effort:none",
      "effort:reset",
      "reload",
    ]);
    const output = ui.printed.join("\n");
    expect(output).toContain("65536");
    expect(output).toContain("Invalid reasoning effort");
    expect(output).toContain("Configuration reloaded from disk");
  });

  test("formatActionPreview renders bash, write, edit, read, and fetch previews clearly without duplicate prefixes", () => {
    const bashPreview = formatActionPreview(bashAction("ls -la", 120));
    expect(bashPreview).toContain("```bash (timeout: 120s)");
    expect(bashPreview).toContain("ls -la");

    const writePreview = formatActionPreview(
      writeAction("sub/a.svg", "<svg>\n</svg>\n"),
    );
    expect(writePreview).toContain("write sub/a.svg (2 lines, 13 bytes)");
    expect(writePreview).toContain("<svg>\n</svg>");
    expect(writePreview).not.toContain("[write] write");

    const bigLines = Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n");
    const bigWritePreview = formatActionPreview(
      writeAction("big.txt", bigLines),
    );
    expect(bigWritePreview).toContain("lines omitted");

    const editPreview = formatActionPreview(
      editAction("app.ts", [
        { oldText: "const a = 1;", newText: "const a = 2;" },
        { oldText: "const b = 3;", newText: "const b = 4;" },
      ]),
    );
    expect(editPreview).toContain("edit app.ts (2 replacements)");
    expect(editPreview).toContain("- const a = 1;");
    expect(editPreview).toContain("+ const a = 2;");
    expect(editPreview).toContain("@@ edit 2 @@");

    const readPreview = formatActionPreview({
      toolName: "read",
      toolCallId: "r_p",
      path: "src/index.ts",
      offset: 1,
      limit: 50,
      summary: "read src/index.ts (offset=1, limit=50)",
    });
    expect(readPreview).toContain("read src/index.ts (offset=1, limit=50)");
    expect(readPreview).not.toContain("[read] read");

    const fetchPreview = formatActionPreview({
      toolName: "fetch",
      toolCallId: "f_p",
      url: "https://example.com/api",
      raw: true,
      summary: "fetch https://example.com/api (raw)",
    });
    expect(fetchPreview).toContain("fetch https://example.com/api (raw)");
  });

  test("InteractiveSweAgent always previews tool calls alongside prose and avoids double headers", async () => {
    const promptsSeen: string[] = [];
    const printed: string[] = [];
    const scriptedTurns: AgentMessage[] = [
      // Step 1: tool-only turn (no prose, streamed=false) — header must print ONCE
      {
        role: "assistant",
        content: "",
        extra: {
          streamed: false,
          actions: [readAction("src/foo.ts")],
        },
      },
      // Step 2: streamed prose + native write tool call — preview MUST appear
      {
        role: "assistant",
        content: "Creating the SVG file now.",
        extra: {
          streamed: true,
          actions: [writeAction("out.svg", "<svg>hi</svg>")],
        },
      },
      // Step 3: mixed [read, edit] turn in human mode — both inside workspace -> 0 prompts
      {
        role: "assistant",
        content: "Checking and updating.",
        extra: {
          streamed: true,
          actions: [
            readAction("out.svg"),
            editAction("out.svg", [{ oldText: "hi", newText: "bye" }]),
          ],
        },
      },
      // Step 4: plain-text final completion
      {
        role: "assistant",
        content: "Done.",
        extra: {
          streamed: true,
          actions: [],
        },
      },
    ];

    let idx = 0;
    const model: AgentModel = {
      contextWindow: undefined,
      query: async (_msgs, opts) => {
        const msg = scriptedTurns[idx++]!;
        opts?.onStreamStart?.();
        if (msg.extra?.streamed && msg.content) {
          await opts?.onChunk?.(msg.content, false);
        }
        return msg;
      },
      queryText: () => Promise.reject(new Error("unused")),
      formatObservationMessages: (_m, outputs) =>
        outputs.map((o) => formatObservationMessage(o)),
      serialize: () => ({}),
    };

    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-interactive-preview-"),
    );
    try {
      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "src/foo.ts"),
        "export const x = 1;\n",
      );

      const env = new LocalEnvironment({ cwd: tmpDir, timeoutSec: 5 });
      const ui: AgentUI = {
        print: (t) => {
          printed.push(t);
        },
        writeRaw: () => Promise.resolve(),
        prompt: (p) => {
          promptsSeen.push(p);
          return Promise.resolve("");
        },
        promptMultiline: () => Promise.resolve(""),
        isInteractiveInput: () => true,
        createAssistantStreamer: () => ({
          process: (chunk) => {
            printed.push(chunk);
            return Promise.resolve();
          },
          flush: () => Promise.resolve(),
        }),
      };

      const agent = new InteractiveSweAgent(model, env, {
        ui,
        mode: "human",
        confirmExit: false,
        enableSignalHandling: false,
      });

      const res = await agent.run("preview test");
      expect(res.exitStatus).toBe("Submitted");

      const joined = printed.join("\n");
      const step1Matches = joined.match(/\(step 1\)/g) ?? [];
      expect(step1Matches).toHaveLength(1);

      expect(joined).toContain("write out.svg (1 line, 13 bytes)");
      expect(joined).toContain("<svg>hi</svg>");
      expect(joined).toContain("- hi");
      expect(joined).toContain("+ bye");

      // All operations were inside workspace in human mode -> 0 prompts!
      expect(promptsSeen).toHaveLength(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("promptForTask handles slash commands, ?, /, mode switches, /m multiline, /q exit, and paths before the first turn", async () => {
    const calls: string[] = [];
    const status: RuntimeStatusInfo = {
      paramsKey: "qwen",
      modelName: "qwenmoe",
      reasoningType: "reason_and_instruct",
      useReasoning: true,
      activeVariant: "reasoning",
      effort: "high",
      effortPaths: ["chat_template_kwargs.reasoning_effort"],
      contextWindow: 65536,
      imageSupport: false,
    };
    const mockController: AgentRuntimeController = {
      getStatus: () => status,
      setReasoning: (enabled) => {
        calls.push(`reason:${String(enabled)}`);
        return Promise.resolve({
          changed: true,
          supported: true,
          status: { ...status, useReasoning: Boolean(enabled) },
        });
      },
      setEffort: (effort) => {
        calls.push(`effort:${effort}`);
        return Promise.resolve({
          applied: true,
          switchedToReasoning: false,
          status: { ...status, effort: effort === "reset" ? "high" : effort },
        });
      },
      reload: () => {
        calls.push("reload");
        return Promise.resolve(status);
      },
      shutdown: () => Promise.resolve(),
    };

    const model = new MockAgentModel([]);
    const env = new MockEnvironment();

    const ui1 = new MockUI([
      "",
      "/h",
      "?",
      "/",
      "/y",
      "/r off",
      "/e low",
      "/reload",
      "/status",
      "Inspect /usr/local/bin",
    ]);
    const agent1 = new InteractiveSweAgent(model, env, {
      ui: ui1,
      runtimeController: mockController,
      mode: "human",
      enableSignalHandling: false,
    });
    const task1 = await agent1.promptForTask();
    expect(task1).toBe("Inspect /usr/local/bin");
    expect(agent1.config.mode).toBe("yolo");
    expect(calls).toEqual(["reason:false", "effort:low", "reload"]);
    const helpMatches = ui1.printed.join("\n").match(/Switch to yolo mode/g);
    expect(helpMatches).toHaveLength(3);

    const ui2 = new MockUI(["/m"], {
      multilineAnswers: ["Line 1 task\nLine 2 detail"],
    });
    const agent2 = new InteractiveSweAgent(model, env, {
      ui: ui2,
      enableSignalHandling: false,
    });
    expect(await agent2.promptForTask()).toBe("Line 1 task\nLine 2 detail");

    const ui3 = new MockUI(["/h", "/q"]);
    const agent3 = new InteractiveSweAgent(model, env, {
      ui: ui3,
      enableSignalHandling: false,
    });
    expect(await agent3.promptForTask()).toBeNull();

    const ui4 = new MockUI([]);
    const agent4 = new InteractiveSweAgent(model, env, {
      ui: ui4,
      enableSignalHandling: false,
    });
    expect(await agent4.promptForTask()).toBeNull();
  });
});

/**
 * Setup trap: `beforeAll` order matters — `setupTestEnvironment` redirects
 * `STATE_DIR` into a temp tree, then `configInit` writes the default
 * `config.json` there, so the test can rewrite the qwen preset on disk
 * without touching the real profile. The test deliberately leaves the
 * reloaded qwen values in the global `appConfig`; `afterAll` restores only
 * `STATE_DIR`, not the config binding.
 */
describe("Reasoning effort heuristic & SwePresetController", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
    await configInit(false);
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("detectReasoningEffortTargets & applyReasoningEffortOverride cover top-level, nested tuples, and extra_body without mutating source", () => {
    expect(isValidReasoningEffort("none")).toBe(true);
    expect(isValidReasoningEffort("minimal")).toBe(true);
    expect(isValidReasoningEffort("xhigh")).toBe(true);
    expect(isValidReasoningEffort("max")).toBe(true);
    expect(isValidReasoningEffort("ultra")).toBe(false);

    const source = {
      model: [true, "high"] as [boolean, string],
      reasoning_effort: [false, "medium"] as [boolean, "medium"],
      chat_template_kwargs: [
        true,
        { enable_thinking: true, reasoning_effort: "high" as const },
      ] as const,
      reasoning: [true, { enabled: true, effort: "low" as const }] as const,
      extra_body: {
        thinking_effort: "minimal",
        nested: { effortLevel: "xhigh", untouched: "high" },
      },
    };

    const detected = detectReasoningEffortTargets(source);
    expect(detected.map((d) => d.path)).toEqual([
      "reasoning_effort",
      "chat_template_kwargs.reasoning_effort",
      "reasoning.effort",
      "extra_body.thinking_effort",
      "extra_body.nested.effortLevel",
    ]);

    const { modelParams, updatedTargets } = applyReasoningEffortOverride(
      source,
      "none",
    );
    expect(updatedTargets).toHaveLength(5);
    expect(source.reasoning_effort).toEqual([false, "medium"]);
    expect(source.chat_template_kwargs[1].reasoning_effort).toBe("high");
    expect(modelParams.reasoning_effort).toEqual([true, "none"]);
    expect(modelParams.chat_template_kwargs).toEqual([
      true,
      { enable_thinking: true, reasoning_effort: "none" },
    ]);
    expect(modelParams.reasoning).toEqual([
      true,
      { enabled: true, effort: "none" },
    ]);
    expect(modelParams.model).toEqual([true, "high"]);
    expect(modelParams.extra_body).toEqual({
      thinking_effort: "none",
      nested: { effortLevel: "none", untouched: "high" },
    });

    const noEffort = detectReasoningEffortTargets({
      chat_template_kwargs: [true, { enable_thinking: true }],
      thinking_budget_tokens: [true, 8192],
    });
    expect(noEffort).toEqual([]);
  });

  test("SwePresetController switches inner variant, applies per-variant effort overrides, and hot-reloads config.json from disk", async () => {
    await reloadConfig();
    const cfgPath = path.join(testEnv.tmpDir, "state", "config.json");
    const diskCfg = JSON.parse(await fs.readFile(cfgPath, "utf-8")) as {
      PARAM_CONFIGS: Record<
        string,
        {
          metadata: Record<string, unknown>;
          reasoning?: { model: Record<string, unknown> };
        }
      >;
    };
    diskCfg.PARAM_CONFIGS["qwen"]!.metadata["contextWindow"] = 65536;
    diskCfg.PARAM_CONFIGS["qwen"]!.metadata["preserveReasoning"] = true;
    await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
    await reloadConfig();

    const controller = new SwePresetController({
      paramsKey: "qwen",
      reloadFromDisk: true,
    });

    try {
      const initial = controller.getStatus();
      expect(initial.useReasoning).toBe(true);
      expect(initial.activeVariant).toBe("reasoning");
      expect(initial.effort).toBe("high");
      expect(initial.effortPaths).toEqual([
        "chat_template_kwargs.reasoning_effort",
      ]);
      expect(initial.contextWindow).toBe(65536);
      expect(initial.preserveReasoning).toBe(true);
      expect(controller.model.contextWindow).toBe(65536);
      expect(controller.model.preserveReasoning).toBe(true);

      const effLow = await controller.setEffort("low");
      expect(effLow.applied).toBe(true);
      expect(effLow.switchedToReasoning).toBe(false);
      expect(effLow.status.effort).toBe("low");

      const offRes = await controller.setReasoning(false);
      expect(offRes.supported).toBe(true);
      expect(offRes.changed).toBe(true);
      expect(offRes.status.activeVariant).toBe("instruct");
      expect(offRes.status.effort).toBeNull();
      expect(offRes.status.preserveReasoning).toBe(false);
      expect(controller.model.preserveReasoning).toBe(false);

      const effMed = await controller.setEffort("medium");
      expect(effMed.applied).toBe(true);
      expect(effMed.switchedToReasoning).toBe(true);
      expect(effMed.status.activeVariant).toBe("reasoning");
      expect(effMed.status.effort).toBe("medium");
      expect(effMed.status.preserveReasoning).toBe(true);
      expect(controller.model.preserveReasoning).toBe(true);

      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["contextWindow"] = 131072;
      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["preserveReasoning"] = false;
      diskCfg.PARAM_CONFIGS["qwen"]!.reasoning!.model["chat_template_kwargs"] =
        [true, { enable_thinking: true, reasoning_effort: "xhigh" }];
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");

      const reloadedStatus = await controller.reload();
      expect(reloadedStatus.contextWindow).toBe(131072);
      expect(reloadedStatus.preserveReasoning).toBe(false);
      expect(controller.model.contextWindow).toBe(131072);
      expect(controller.model.preserveReasoning).toBe(false);
      expect(reloadedStatus.effort).toBe("medium");

      const resetRes = await controller.setEffort("reset");
      expect(resetRes.applied).toBe(true);
      expect(resetRes.status.effort).toBe("xhigh");
      expect(appConfig.PARAM_CONFIGS["qwen"]?.metadata.contextWindow).toBe(
        131072,
      );
    } finally {
      await controller.shutdown();
    }
  });

  test("SwePresetController rejects legacy completions endpoint", () => {
    const preset = appConfig.PARAM_CONFIGS["index"];
    expect(preset).toBeDefined();
    if (preset?.reasoningType !== "instruct_only") {
      throw new Error("Expected instruct_only preset");
    }
    const origEndpoint = preset.default.model.endpoint;
    try {
      preset.default.model.endpoint = "completions";
      expect(
        () =>
          new SwePresetController({
            paramsKey: "index",
            reloadFromDisk: false,
          }),
      ).toThrow(/native tool calling/);
    } finally {
      preset.default.model.endpoint = origEndpoint;
    }
  });

  test("SwePresetController reuses one OpenRouter session id per run", async () => {
    const preset = appConfig.PARAM_CONFIGS["qwen"];
    expect(preset).toBeDefined();
    const origInject = preset!.metadata.injectORSessionId;

    const readSessionId = (controller: SwePresetController): unknown =>
      (controller.model as unknown as { llm?: { session_id?: unknown } }).llm
        ?.session_id;

    try {
      preset!.metadata.injectORSessionId = true;

      const ctrl = new SwePresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
      });
      let initialId: unknown = undefined;
      try {
        initialId = readSessionId(ctrl);
        expect(initialId).toEqual([
          true,
          expect.stringMatching(/^swe_\d{4}_\d{2}_[0-9a-f]{16}$/),
        ]);

        await ctrl.setReasoning(false);
        expect(readSessionId(ctrl)).toEqual(initialId);
        await ctrl.setEffort("low");
        expect(readSessionId(ctrl)).toEqual(initialId);
        await ctrl.reload();
        expect(readSessionId(ctrl)).toEqual(initialId);
      } finally {
        await ctrl.shutdown();
      }

      const second = new SwePresetController({
        paramsKey: "qwen",
        reloadFromDisk: false,
      });
      try {
        expect(readSessionId(second)).not.toEqual(initialId);
      } finally {
        await second.shutdown();
      }
    } finally {
      if (origInject === undefined) {
        delete preset!.metadata.injectORSessionId;
      } else {
        preset!.metadata.injectORSessionId = origInject;
      }
    }
  });
});

describe("LocalEnvironment helpers", () => {
  test("resolveShellSpec identifies posix, powershell, and cmd shells", () => {
    expect(resolveShellSpec("bash").kind).toBe("posix");
    expect(resolveShellSpec("sh").argsForCommand("echo 1")).toEqual([
      "-c",
      "echo 1",
    ]);
    expect(
      resolveShellSpec("bash", "win32", {}, () => false).argsForScriptFile(
        "C:\\Temp\\run.sh",
      ),
    ).toEqual(["C:/Temp/run.sh"]);
    expect(resolveShellSpec("pwsh").kind).toBe("powershell");
    expect(resolveShellSpec("pwsh").argsForScriptFile("run.ps1")).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "run.ps1",
    ]);
    expect(resolveShellSpec("powershell.exe").kind).toBe("powershell");
    expect(resolveShellSpec("cmd.exe").kind).toBe("cmd");
    expect(resolveShellSpec("cmd.exe").argsForCommand("dir")).toEqual([
      "/d",
      "/s",
      "/c",
      "dir",
    ]);
    expect(resolveShellSpec("cmd.exe").argsForScriptFile("run.cmd")).toEqual([
      "/d",
      "/c",
      "run.cmd",
    ]);
  });

  test("resolveWindowsPosixShell & resolveShellSpec resolve Git Bash / MSYS2 cleanly on Windows", () => {
    const existing = new Set([
      "C:\\Windows\\System32\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ]);
    const isAvailable = (p: string) => existing.has(p);

    expect(
      resolveWindowsPosixShell(
        "C:\\Program Files\\Git\\bin\\bash.exe",
        {},
        isAvailable,
      ),
    ).toBe("C:\\Program Files\\Git\\usr\\bin\\bash.exe");

    const specFromShell = resolveShellSpec(
      undefined,
      "win32",
      {
        SHELL: "/usr/bin/bash",
        EXEPATH: "C:\\Program Files\\Git",
      },
      isAvailable,
    );
    expect(specFromShell.kind).toBe("posix");
    expect(specFromShell.executable).toBe(
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    );

    const specFromMsystem = resolveShellSpec(
      undefined,
      "win32",
      {
        MSYSTEM: "MINGW64",
        PATH: "C:\\Windows\\System32;C:\\Program Files\\Git\\bin",
      },
      isAvailable,
    );
    expect(specFromMsystem.kind).toBe("posix");
    expect(specFromMsystem.executable).toBe(
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    );

    const specExplicit = resolveShellSpec(
      "/usr/bin/bash",
      "win32",
      { ProgramFiles: "C:\\Program Files" },
      isAvailable,
    );
    expect(specExplicit.executable).toBe(
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    );
  });

  test("formatScriptContent, normalizeWindowsMsysPath, and ensureWindowsPosixShellOnPath handle cross-platform quirks", () => {
    expect(formatScriptContent("cat <<'EOF'\r\nhi\r\nEOF", "posix")).toBe(
      "cat <<'EOF'\nhi\nEOF\n",
    );
    expect(
      formatScriptContent("Write-Output 'hi'", "powershell", "win32"),
    ).toBe("\uFEFFWrite-Output 'hi'\r\n");
    expect(formatScriptContent("echo hi\necho bye", "cmd", "win32")).toBe(
      "@echo off\r\necho hi\r\necho bye\r\n",
    );

    expect(
      normalizeWindowsMsysPath("/h/ztmp/testfolder", "win32", () => false),
    ).toBe("H:\\ztmp\\testfolder");
    expect(normalizeWindowsMsysPath("/c", "win32", () => false)).toBe("C:\\");
    expect(
      normalizeWindowsMsysPath("/h/ztmp/testfolder", "linux", () => false),
    ).toBe("/h/ztmp/testfolder");

    const updatedEnv = ensureWindowsPosixShellOnPath(
      { Path: "C:\\Windows\\System32" },
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
      "posix",
      "win32",
    );
    expect(updatedEnv["Path"]).toBe(
      "C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32",
    );

    const unchangedEnv = ensureWindowsPosixShellOnPath(
      { PATH: "C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32" },
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
      "posix",
      "win32",
    );
    expect(unchangedEnv["PATH"]).toBe(
      "C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32",
    );
  });

  test("LocalEnvironment executes real subshell commands, merges stderr, isolates cwd, and handles timeout", async () => {
    const tmpWorkDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-env-exec-"),
    );
    try {
      const env = new LocalEnvironment({
        cwd: tmpWorkDir,
        timeoutSec: 5,
      });

      const hello = await env.execute({ command: "echo hello_world" });
      expect(hello.returncode).toBe(0);
      expect(hello.output.trim()).toBe("hello_world");
      expect(hello.exceptionInfo).toBe("");

      const failCmd = env.shellKind === "cmd" ? "exit /b 7" : "exit 7";
      const failed = await env.execute({ command: failCmd });
      expect(failed.returncode).toBe(7);

      const sleepCmd =
        env.shellKind === "powershell"
          ? "Start-Sleep -Seconds 10"
          : env.shellKind === "cmd"
            ? "ping -n 11 127.0.0.1 >nul"
            : "sleep 10";
      const timedOut = await env.execute(
        { command: sleepCmd },
        { timeoutSec: 0.4 },
      );
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.returncode).toBe(-1);
      expect(timedOut.exceptionInfo).toContain("timed out");
    } finally {
      await fs.rm(tmpWorkDir, { recursive: true, force: true });
    }
  });

  /**
   * Pins the temp-script execution model: a >16 KiB heredoc would exceed the
   * ~8 KiB command limit of Git Bash/cmd, so `LocalEnvironment` writes a
   * `telocity-swe-*` file and runs it by path (the path is used regardless of
   * size). The `os.tmpdir()` snapshot taken first makes the post-run diff
   * ignore older scripts and flag only new ones; a successful `execute` waits
   * for its unlink attempts, except a Windows EBUSY/EPERM retry that lands
   * after 150 ms. `telocity-swe-output` is excluded: POSIX runs create that log
   * directory and never remove it, so a filtered run would otherwise see it as
   * new.
   */
  test("LocalEnvironment executes large (>16 KiB) scripts without argv truncation and cleans up temp scripts", async () => {
    const tmpWorkDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-env-large-"),
    );
    const beforeTmp = new Set(
      (await fs.readdir(os.tmpdir())).filter(
        (f) => f.startsWith("telocity-swe-") && f !== "telocity-swe-output",
      ),
    );

    try {
      const lines = Array.from(
        { length: 240 },
        (_, i) =>
          `  const line_${String(i).padStart(3, "0")} = "neon-arcade-payload-chunk-${String(i).padStart(3, "0")}-padding-abcdef";`,
      );
      const htmlBody = `<!DOCTYPE html>\n<html>\n<script>\n${lines.join("\n")}\n</script>\n</html>`;
      expect(Buffer.byteLength(htmlBody, "utf-8")).toBeGreaterThan(16_000);

      const defaultEnv = new LocalEnvironment({
        cwd: tmpWorkDir,
        timeoutSec: 10,
      });
      const largeCommand =
        defaultEnv.shellKind === "powershell"
          ? `@'\n${htmlBody}\n'@ | Set-Content -Path index.html -Encoding utf8 -NoNewline\nWrite-Output "DONE_LARGE"`
          : defaultEnv.shellKind === "cmd"
            ? `node -e "const fs=require('fs');fs.writeFileSync('index.html', ${JSON.stringify(htmlBody)});console.log('DONE_LARGE')"`
            : `cat <<'EOF' > index.html\n${htmlBody}\nEOF\necho DONE_LARGE`;

      const res = await defaultEnv.execute({ command: largeCommand });
      expect(res.returncode).toBe(0);
      expect(res.output).toContain("DONE_LARGE");
      expect(res.output).not.toContain("delimited by end-of-file");

      const written = (
        await fs.readFile(path.join(tmpWorkDir, "index.html"), "utf-8")
      ).replace(/\r\n/g, "\n");
      expect(written.trimEnd()).toBe(htmlBody);

      if (process.platform === "win32") {
        const gitBash = resolveWindowsPosixShell("bash");
        if (gitBash) {
          const bashEnv = new LocalEnvironment({
            cwd: tmpWorkDir,
            shell: gitBash,
            timeoutSec: 10,
          });
          const vars = bashEnv.getTemplateVars();
          expect(vars["Cwd"]).not.toContain("\\");
          expect(vars["Shell"]).toContain("Git Bash / MSYS2");

          const crlfHeredoc = `cat <<'EOF' > gitbash.html\r\n${htmlBody.replace(/\n/g, "\r\n")}\r\nEOF\r\necho BASH_OK && wc -c < gitbash.html`;
          const bashRes = await bashEnv.execute({ command: crlfHeredoc });
          expect(bashRes.returncode).toBe(0);
          expect(bashRes.output).toContain("BASH_OK");
          expect(bashRes.output).not.toContain("delimited by end-of-file");

          const bashWritten = await fs.readFile(
            path.join(tmpWorkDir, "gitbash.html"),
            "utf-8",
          );
          expect(bashWritten).toBe(`${htmlBody}\n`);
        }
      }

      const afterTmp = (await fs.readdir(os.tmpdir())).filter(
        (f) =>
          f.startsWith("telocity-swe-") &&
          f !== "telocity-swe-output" &&
          !beforeTmp.has(f),
      );
      expect(afterTmp).toEqual([]);
    } finally {
      await fs.rm(tmpWorkDir, { recursive: true, force: true });
    }
  });
});

describe("Image support (metadata, CLI pinning, prompts, tools, wire format)", () => {
  test("default templates and read tool description adapt to imageSupport", () => {
    const sysOff = buildDefaultSystemTemplate(false);
    const sysOn = buildDefaultSystemTemplate(true);
    expect(sysOff).toContain("Image support is disabled");
    expect(sysOn).toContain("visually inspect a supported local image file");
    expect(sysOn).toContain("supported remote images");

    const instOff = buildDefaultInstanceTemplate("posix", "linux", false);
    const instOn = buildDefaultInstanceTemplate("posix", "linux", true);
    expect(instOff).toContain("Image support: disabled");
    expect(instOn).toContain("Image support: enabled");

    const defsOff = buildToolDefinitions("chatcompletions", {
      imageSupport: false,
    });
    const defsOn = buildToolDefinitions("chatcompletions", {
      imageSupport: true,
    });
    const readOff = defsOff.find(
      (d) => "function" in d && d.function.name === "read",
    );
    const readOn = defsOn.find(
      (d) => "function" in d && d.function.name === "read",
    );
    const fetchOn = defsOn.find(
      (d) => "function" in d && d.function.name === "fetch",
    );
    expect(
      readOff && "function" in readOff ? readOff.function.description : "",
    ).toContain("Image support is disabled");
    expect(
      readOn && "function" in readOn ? readOn.function.description : "",
    ).toContain("attaches the image for visual inspection");
    expect(
      fetchOn && "function" in fetchOn ? fetchOn.function.description : "",
    ).toContain("For supported image URLs");
  });

  test("executeFileTool read attaches supported images only when imageSupport is enabled", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-img-read-"),
    );
    try {
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      await fs.writeFile(path.join(tmpDir, "pic.png"), pngBytes);
      await fs.writeFile(
        path.join(tmpDir, "legacy.bmp"),
        Buffer.from([66, 77, 0, 0]),
      );
      await fs.mkdir(path.join(tmpDir, "dir.png"));

      const offRes = await executeFileTool(
        {
          toolName: "read",
          toolCallId: "r1",
          path: "pic.png",
          summary: "read pic.png",
        },
        tmpDir,
        { imageSupport: false },
      );
      expect(offRes.returncode).toBe(0);
      expect(offRes.images).toBeUndefined();
      expect(offRes.output).toContain("text-only SWE mode");

      const onRes = await executeFileTool(
        {
          toolName: "read",
          toolCallId: "r2",
          path: "pic.png",
          summary: "read pic.png",
        },
        tmpDir,
        { imageSupport: true },
      );
      expect(onRes.returncode).toBe(0);
      expect(onRes.output).toContain("Image pic.png [image/png]");
      expect(onRes.output).toContain("attached");
      expect(onRes.images).toEqual([
        {
          mimeType: "image/png",
          dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
          source: "pic.png",
          bytes: pngBytes.length,
        },
      ]);

      const bmpRes = await executeFileTool(
        {
          toolName: "read",
          toolCallId: "r3",
          path: "legacy.bmp",
          summary: "read legacy.bmp",
        },
        tmpDir,
        { imageSupport: true },
      );
      expect(bmpRes.returncode).toBe(0);
      expect(bmpRes.images).toBeUndefined();
      expect(bmpRes.output).toContain("cannot be attached visually");

      const dirRes = await executeFileTool(
        {
          toolName: "read",
          toolCallId: "r4",
          path: "dir.png",
          summary: "read dir.png",
        },
        tmpDir,
        { imageSupport: true },
      );
      expect(dirRes.returncode).toBe(1);
      expect(dirRes.exceptionInfo).toContain("directory");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("formatObservationMessage forwards images and prepareApiMessages defers them after the tool batch", () => {
    const img = {
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,iVBORw==",
      source: "chart.png",
      bytes: 4,
    };
    const obs = formatObservationMessage(
      {
        output: "Image chart.png [image/png] (4 bytes) attached.",
        returncode: 0,
        exceptionInfo: "",
        images: [img],
      },
      12000,
      { toolCallId: "call_img" },
    );
    expect(obs.extra?.images).toEqual([img]);

    const textObs = formatObservationMessage(
      { output: "hello", returncode: 0, exceptionInfo: "" },
      12000,
      { toolCallId: "call_txt" },
    );

    const messages: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "inspect chart and file" },
      {
        role: "assistant",
        content: "",
        extra: {
          toolCalls: [
            {
              id: "call_img",
              type: "function",
              function: { name: "read", arguments: '{"path":"chart.png"}' },
            },
            {
              id: "call_txt",
              type: "function",
              function: { name: "read", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
      },
      obs,
      textObs,
      { role: "user", content: "Now compare both." },
    ];

    const apiMsgs = prepareApiMessages(messages, { includeImages: true });
    expect(apiMsgs.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(typeof apiMsgs[3]?.content).toBe("string");
    expect(typeof apiMsgs[4]?.content).toBe("string");
    expect(Array.isArray(apiMsgs[5]?.content)).toBe(true);
    if (Array.isArray(apiMsgs[5]?.content)) {
      expect(apiMsgs[5].content[0]).toEqual({
        type: "text",
        text: "Attached image(s) from the preceding tool result(s):\n- chart.png [image/png]",
      });
      expect(apiMsgs[5].content[1]).toEqual({
        type: "image_url",
        image_url: { url: img.dataUrl },
      });
      expect(apiMsgs[5].content[2]).toEqual({
        type: "text",
        text: "Now compare both.",
      });
    }

    const noImgMsgs = prepareApiMessages(messages, { includeImages: false });
    expect(noImgMsgs.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(noImgMsgs[5]?.content).toBe("Now compare both.");
  });

  test("estimateMessageTokens counts attached images using ESTIMATED_IMAGE_TOKENS only when enabled", () => {
    const msg: AgentMessage = {
      role: "user",
      content: "look",
      extra: {
        images: [
          {
            mimeType: "image/png",
            dataUrl: `data:image/png;base64,${"A".repeat(40000)}`,
            source: "big.png",
          },
          {
            mimeType: "image/jpeg",
            dataUrl: `data:image/jpeg;base64,${"B".repeat(40000)}`,
            source: "big.jpg",
          },
        ],
      },
    };
    const textOnly = estimateMessageTokens(msg, { imageSupport: false });
    const withImages = estimateMessageTokens(msg, { imageSupport: true });
    expect(withImages - textOnly).toBe(2 * ESTIMATED_IMAGE_TOKENS);
  });

  /**
   * The only case in this describe that needs app state; the others are pure
   * helper calls. Setup is in-test so `configInit` runs after the STATE_DIR
   * redirect (it writes the default config), and `finally` restores the
   * original bytes, reloads, and tears the temp tree down.
   */
  test("SwePresetController pins imageSupport across config reloads and reasoning switches", async () => {
    await initTest();
    const env = await setupTestEnvironment();
    await configInit(false);
    const cfgPath = path.join(env.tmpDir, "state", "config.json");
    const originalRaw = await fs.readFile(cfgPath, "utf-8");

    try {
      const diskCfg = JSON.parse(originalRaw) as {
        PARAM_CONFIGS: Record<string, { metadata: Record<string, unknown> }>;
      };
      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"] = true;
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
      await reloadConfig();

      const enabledCtrl = new SwePresetController({
        paramsKey: "qwen",
        reloadFromDisk: true,
      });
      try {
        expect(enabledCtrl.getStatus().imageSupport).toBe(true);
        expect(enabledCtrl.model.imageSupport).toBe(true);

        // Flip disk config off and reload: session MUST stay enabled
        diskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"] = false;
        await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");

        const reloaded = await enabledCtrl.reload();
        expect(reloaded.imageSupport).toBe(true);
        expect(enabledCtrl.model.imageSupport).toBe(true);

        const toggled = await enabledCtrl.setReasoning(false);
        expect(toggled.status.imageSupport).toBe(true);
        expect(enabledCtrl.model.imageSupport).toBe(true);
      } finally {
        await enabledCtrl.shutdown();
      }

      // Start disabled (metadata false), then flip disk config on and reload: session MUST stay disabled
      const disabledCtrl = new SwePresetController({
        paramsKey: "qwen",
        reloadFromDisk: true,
      });
      try {
        expect(disabledCtrl.getStatus().imageSupport).toBe(false);
        expect(disabledCtrl.model.imageSupport).toBe(false);

        diskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"] = true;
        await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");

        const reloaded = await disabledCtrl.reload();
        expect(reloaded.imageSupport).toBe(false);
        expect(disabledCtrl.model.imageSupport).toBe(false);
      } finally {
        await disabledCtrl.shutdown();
      }

      // CLI flag enables imageSupport even when metadata is false
      diskCfg.PARAM_CONFIGS["qwen"]!.metadata["imageSupport"] = false;
      await fs.writeFile(cfgPath, JSON.stringify(diskCfg, null, 2), "utf-8");
      await reloadConfig();

      const cliCtrl = new SwePresetController({
        paramsKey: "qwen",
        cliImageSupport: true,
        reloadFromDisk: true,
      });
      try {
        expect(cliCtrl.getStatus().imageSupport).toBe(true);
        expect(cliCtrl.model.imageSupport).toBe(true);
        expect(cliCtrl.model.serialize()["image_support"]).toBe(true);
      } finally {
        await cliCtrl.shutdown();
      }
    } finally {
      await fs.writeFile(cfgPath, originalRaw, "utf-8");
      await reloadConfig();
      await teardownTestEnvironment(env);
    }
  });

  test("executeFetchTool attaches supported images up to image cap, keeps SVG as text, and rejects truncated/error images", async () => {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const makeFetch = (
      body: Buffer | string,
      contentType: string,
      status: number = 200,
      statusText: string = "OK",
    ): typeof fetch => {
      return (() =>
        Promise.resolve(
          new Response(typeof body === "string" ? body : new Uint8Array(body), {
            status,
            statusText,
            headers: { "content-type": contentType },
          }),
        )) as typeof fetch;
    };

    const action = {
      toolName: "fetch" as const,
      toolCallId: "f1",
      url: "https://example.com/pic.png",
      summary: "fetch pic",
    };

    // Disabled: binary notice, no attachment
    const offRes = await executeFetchTool(action, {
      imageSupport: false,
      fetchImpl: makeFetch(pngBytes, "image/png"),
    });
    expect(offRes.returncode).toBe(0);
    expect(offRes.images).toBeUndefined();
    expect(offRes.output).toContain("Binary response");

    // Enabled: attaches PNG
    const onRes = await executeFetchTool(action, {
      imageSupport: true,
      fetchImpl: makeFetch(pngBytes, "image/png"),
    });
    expect(onRes.returncode).toBe(0);
    expect(onRes.output).toContain("attached");
    expect(onRes.images).toEqual([
      {
        mimeType: "image/png",
        dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
        source: "https://example.com/pic.png",
        bytes: pngBytes.length,
      },
    ]);

    // Enabled, truncated image: rejected cleanly without corrupt base64
    const truncRes = await executeFetchTool(action, {
      imageSupport: true,
      maxImageDownloadBytes: 4,
      fetchImpl: makeFetch(pngBytes, "image/png"),
    });
    expect(truncRes.returncode).toBe(1);
    expect(truncRes.images).toBeUndefined();
    expect(truncRes.exceptionInfo).toContain("exceeds");

    // Enabled, non-OK HTTP image response: not attached
    const errRes = await executeFetchTool(action, {
      imageSupport: true,
      fetchImpl: makeFetch(pngBytes, "image/png", 404, "Not Found"),
    });
    expect(errRes.returncode).toBe(1);
    expect(errRes.images).toBeUndefined();

    // Enabled, unsupported image/bmp: notice, no attachment
    const bmpRes = await executeFetchTool(
      { ...action, url: "https://example.com/old.bmp" },
      {
        imageSupport: true,
        fetchImpl: makeFetch(Buffer.from([66, 77, 0, 0]), "image/bmp"),
      },
    );
    expect(bmpRes.returncode).toBe(0);
    expect(bmpRes.images).toBeUndefined();
    expect(bmpRes.output).toContain("cannot be attached visually");

    // SVG is XML text, not binary
    const svgRes = await executeFetchTool(
      { ...action, url: "https://example.com/icon.svg" },
      {
        imageSupport: true,
        fetchImpl: makeFetch("<svg><rect/></svg>", "image/svg+xml"),
      },
    );
    expect(svgRes.returncode).toBe(0);
    expect(svgRes.images).toBeUndefined();
    expect(svgRes.output).toContain("<svg><rect/></svg>");

    // Shared loadImageFromUrl falls back to extension for octet-stream & rejects non-http
    const extFallback = await loadImageFromUrl("https://example.com/shot.jpg", {
      fetchImpl: makeFetch(pngBytes, "application/octet-stream"),
    });
    expect(extFallback.ok).toBe(true);
    if (extFallback.ok) {
      expect(extFallback.attachment.mimeType).toBe("image/jpeg");
    }

    const badScheme = await loadImageFromUrl("file:///etc/passwd");
    expect(badScheme.ok).toBe(false);
    if (!badScheme.ok) {
      expect(badScheme.code).toBe("UNSUPPORTED_SCHEME");
    }
  });
});
