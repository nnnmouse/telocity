/**
 * Batch-run lock contract: a live owner still blocks a second run, a dead or
 * legacy (empty) lock is recovered instead of wedging the source forever,
 * `-F/--force` is the explicit takeover, and a torn final line in the target
 * is repaired before the next append can merge into it.
 *
 * Locks live in `STATE_DIR` keyed by `fastHash(raw source text)`, so each test
 * writes its own source and pre-places the matching `<hash>.lock`.
 */
import { existsSync } from "node:fs";
import fsSync from "node:fs";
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

import { AppStateSingleton, fastHash } from "../../src/libs/core/index.ts";
import { LLMJSONLBatcher } from "../../src/libs/LLM/LLMJSONLBatcher.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupLlmFetchMock,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

function requestLine(customId: string): string {
  return JSON.stringify({
    custom_id: customId,
    method: "POST",
    url: "/v1/chat/completions",
    body: { messages: [{ role: "user", content: `prompt-${customId}` }] },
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

describe("Batch run lock", () => {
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
    setupLlmFetchMock();
    work = await fs.mkdtemp(path.join(testEnv.tmpDir, "lock-"));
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

  async function lockPathFor(source: string): Promise<string> {
    const raw = await fs.readFile(source, "utf-8");
    const stateDir = AppStateSingleton.getInstance().STATE_DIR;
    return path.join(stateDir, `${fastHash(raw)}.lock`);
  }

  async function run(
    args: string[],
  ): Promise<{ code: number; output: string }> {
    let code = 0;
    const output = await withCapturedConsole(async () => {
      code = await main(args, false);
    });
    return { code, output };
  }

  test("refuses to start while the recorded pid is alive", async () => {
    const source = await write("live_source.jsonl", [requestLine("req-1")]);
    const lockPath = await lockPathFor(source);
    const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
    await fs.writeFile(lockPath, owner, "utf-8");
    try {
      const result = await run(["batch", "run", source, "-p", "qwen"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("Another instance");
      // The live owner's lock is left untouched.
      expect(await fs.readFile(lockPath, "utf-8")).toBe(owner);
    } finally {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  });

  test("recovers a legacy empty lock left by a crash", async () => {
    const source = await write("stale_source.jsonl", [requestLine("req-1")]);
    const lockPath = await lockPathFor(source);
    await fs.writeFile(lockPath, "", "utf-8");

    const result = await run(["batch", "run", source, "-p", "qwen"]);

    expect(result.code).toBe(0);
    expect(result.output).toContain("stale batch lock");
    expect(existsSync(lockPath)).toBe(false);
  });

  test("-F/--force takes over a lock whose pid is alive", async () => {
    const source = await write("force_source.jsonl", [requestLine("req-1")]);
    const lockPath = await lockPathFor(source);
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      "utf-8",
    );

    const result = await run(["batch", "run", source, "-p", "qwen", "-F"]);

    expect(result.code).toBe(0);
    expect(result.output).toContain("Took over the batch lock");
    // This run owns the lock it wrote, so finishing removes it.
    expect(existsSync(lockPath)).toBe(false);
  });

  test("does not unlink a competing lock when the final acquire attempt still hits EEXIST", async () => {
    const source = await write("race_source.jsonl", [requestLine("req-1")]);
    const lockPath = await lockPathFor(source);
    await fs.writeFile(lockPath, "", "utf-8");

    const realOpenSync = fsSync.openSync.bind(fsSync);
    const competingLock = JSON.stringify({
      pid: 999999999,
      startedAt: Date.now(),
      token: "competing-stale-lock",
    });
    let wxAttempts = 0;
    const openSpy = vi
      .spyOn(fsSync, "openSync")
      .mockImplementation((filePath, flags, mode) => {
        if (filePath === lockPath && flags === "wx") {
          wxAttempts += 1;
          if (wxAttempts === 2) {
            // Simulate a competing run creating a lock between our unlink and retry.
            fsSync.writeFileSync(lockPath, competingLock, "utf-8");
          }
          const err = Object.assign(new Error("EEXIST"), { code: "EEXIST" });
          throw err;
        }
        return realOpenSync(filePath, flags, mode);
      });

    try {
      const result = await run(["batch", "run", source, "-p", "qwen"]);
      expect(result.code).toBe(1);
      expect(wxAttempts).toBe(2);
      // The second failure has no retry left, so the competing lock must survive.
      expect(await fs.readFile(lockPath, "utf-8")).toBe(competingLock);
    } finally {
      openSpy.mockRestore();
      await fs.unlink(lockPath).catch(() => undefined);
    }
  });

  test("close() keeps a replacement lock even with matching pid and startedAt when token differs", async () => {
    const source = await write("token_source.jsonl", [requestLine("req-1")]);
    const target = path.join(work, "token_target.jsonl");
    const lockPath = await lockPathFor(source);

    const batcher = await LLMJSONLBatcher.create(
      {
        endpoint: "chatcompletions",
        url: "http://127.0.0.1:9/v1/chat/completions",
        chunkSize: 1,
        batchSize: 1,
        parallel: 1,
      },
      source,
      target,
    );

    const originalLock = JSON.parse(await fs.readFile(lockPath, "utf-8")) as {
      pid: number;
      startedAt: number;
      token?: string;
    };
    expect(originalLock.pid).toBe(process.pid);
    expect(typeof originalLock.token).toBe("string");
    expect(originalLock.token!.length).toBeGreaterThan(0);

    // Simulate a same-process takeover occurring in the same millisecond.
    const replacement = JSON.stringify({
      pid: originalLock.pid,
      startedAt: originalLock.startedAt,
      token: "displacing-run-token",
    });
    await fs.writeFile(lockPath, replacement, "utf-8");

    try {
      await (
        batcher as unknown as { close(graceful?: boolean): Promise<void> }
      ).close(false);
      expect(await fs.readFile(lockPath, "utf-8")).toBe(replacement);
    } finally {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  });

  test("repairs a torn final line before appending the next batch", async () => {
    const source = await write("torn_source.jsonl", [
      requestLine("req-1"),
      requestLine("req-2"),
    ]);
    const target = path.join(work, "torn_target.jsonl");
    // A crash tore the newline after the first result; without the guard the
    // next append would concatenate onto that line and hide both results.
    await fs.writeFile(target, resultLine("req-1"), "utf-8");

    const result = await run(["batch", "run", source, target, "-p", "qwen"]);

    expect(result.code).toBe(0);
    const text = await fs.readFile(target, "utf-8");
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    expect(lines).toHaveLength(2);
    const ids = lines.map(
      (line) => (JSON.parse(line) as { custom_id: string }).custom_id,
    );
    expect(ids).toEqual(["req-1", "req-2"]);
  });
});
