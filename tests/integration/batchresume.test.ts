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

import * as llmNetwork from "../../src/libs/LLM/LLMNetwork.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupLlmFetchMock,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

interface RecordedRequest {
  prompt: string;
}

function requestLine(customId: string, prompt: string): string {
  return JSON.stringify({
    custom_id: customId,
    method: "POST",
    url: "/v1/chat/completions",
    body: { messages: [{ role: "user", content: prompt }] },
  });
}

function resultLine(customId: string): string {
  return JSON.stringify({
    custom_id: customId,
    response: {
      status_code: 200,
      body: {
        choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      },
    },
    error: null,
  });
}

function failedResultLine(customId: string): string {
  return JSON.stringify({
    custom_id: customId,
    response: null,
    error: { message: "upstream failure" },
  });
}

/**
 * Overrides the shared `llmFetch` fake and records every request that actually
 * reaches the network, keyed by the prompt its batch line carried.
 * `afterEach` restores mocks and re-arms the shared fake.
 */
function recordRequests(): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];

  vi.spyOn(llmNetwork, "llmFetch").mockImplementation((_url, options) => {
    const body = JSON.parse(options.body ?? "{}") as {
      messages?: Array<{ content?: unknown }>;
    };
    const content = body.messages?.[0]?.content;
    recorded.push({ prompt: typeof content === "string" ? content : "?" });

    const mockJson = {
      id: "chatcmpl-batch",
      object: "chat.completion",
      created: 1700000000,
      model: "qwen",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "MOCK-OK" },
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

  return recorded;
}

/**
 * Resume/retry contract for `br`: any target result (success or error) marks a
 * `custom_id` done, `-R` re-runs only failed ids into a new file, and a run
 * with nothing to retry exits 0 without creating the `-R` file.
 */
describe("Batch resume and retry", () => {
  let testEnv: TestEnvironment;
  let work: string;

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
    work = await fs.mkdtemp(path.join(testEnv.tmpDir, "resume-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setupLlmFetchMock();
  });

  async function write(name: string, lines: string[]): Promise<string> {
    const filePath = path.join(work, name);
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf-8");
    return filePath;
  }

  /**
   * Runs one `br` invocation and returns `main`'s code with the captured
   * console output.
   */
  async function run(
    args: string[],
  ): Promise<{ code: number; output: string }> {
    let code = 0;
    const output = await withCapturedConsole(async () => {
      code = await main(args, false);
    });
    return { code, output };
  }

  test("skips requests that already have a result in the target file", async () => {
    const source = await write("resume_source.jsonl", [
      requestLine("req-1", "first-prompt"),
      requestLine("req-2", "second-prompt"),
    ]);
    const target = await write("resume_target.jsonl", [resultLine("req-1")]);

    const requests = recordRequests();
    const result = await run(["batch", "run", source, target, "-p", "qwen"]);

    expect(result.code).toBe(0);
    expect(requests.map((request) => request.prompt)).toEqual([
      "second-prompt",
    ]);

    const targetText = await fs.readFile(target, "utf-8");
    const ids = targetText
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { custom_id: string }).custom_id);
    expect(ids).toEqual(["req-1", "req-2"]);
  });

  test("retries only failed entries into a new results file", async () => {
    const source = await write("retry_source.jsonl", [
      requestLine("req-1", "first-prompt"),
      requestLine("req-2", "second-prompt"),
    ]);
    const previous = await write("retry_previous.jsonl", [
      resultLine("req-1"),
      failedResultLine("req-2"),
    ]);
    const retryOut = path.join(work, "retry_out.jsonl");

    const requests = recordRequests();
    const result = await run([
      "batch",
      "retry",
      source,
      previous,
      retryOut,
      "-p",
      "qwen",
    ]);

    expect(result.code).toBe(0);
    expect(requests.map((request) => request.prompt)).toEqual([
      "second-prompt",
    ]);

    const retried = await fs.readFile(retryOut, "utf-8");
    expect(retried).toContain("req-2");
    expect(retried).not.toContain("req-1");
  });

  test("reports completion without any network call when nothing is pending", async () => {
    const source = await write("done_source.jsonl", [
      requestLine("req-1", "first-prompt"),
    ]);
    const target = await write("done_target.jsonl", [resultLine("req-1")]);

    const requests = recordRequests();
    const resumed = await run(["batch", "run", source, target, "-p", "qwen"]);

    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("already complete");
    expect(requests).toHaveLength(0);

    const previous = await write("done_previous.jsonl", [resultLine("req-1")]);
    const retryOut = path.join(work, "done_retry.jsonl");
    const nothingToRetry = await run([
      "batch",
      "retry",
      source,
      previous,
      retryOut,
      "-p",
      "qwen",
    ]);

    expect(nothingToRetry.code).toBe(0);
    expect(nothingToRetry.output).toContain("already complete");
    expect(requests).toHaveLength(0);
    await expect(fs.stat(retryOut)).rejects.toThrow();
  });

  test("derives the results file name when the target is omitted", async () => {
    const source = await write("derived_source.jsonl", [
      requestLine("req-1", "first-prompt"),
    ]);

    recordRequests();
    const result = await run(["batch", "run", source, "-p", "qwen"]);

    expect(result.code).toBe(0);
    const derived = path.join(work, "derived_source_results.jsonl");
    expect(await fs.readFile(derived, "utf-8")).toContain("req-1");
  });

  test("rejects a zero-byte source and reports a blank one as complete", async () => {
    const empty = path.join(work, "empty_source.jsonl");
    await fs.writeFile(empty, "", "utf-8");
    const rejected = await run([
      "batch",
      "run",
      empty,
      path.join(work, "empty_out.jsonl"),
    ]);

    expect(rejected.code).toBe(1);
    expect(rejected.output).toContain("initializing batch processing");

    // Whitespace survives the empty-file check but yields no requests, so the
    // batcher reports that there is nothing left to do.
    const blank = await write("blank_source.jsonl", ["   "]);
    recordRequests();
    const nothingToDo = await run([
      "batch",
      "run",
      blank,
      path.join(work, "blank_out.jsonl"),
    ]);

    expect(nothingToDo.code).toBe(0);
    expect(nothingToDo.output).toContain("already complete");
  });
});
