/**
 * Branch and contract coverage for `JSONLRequestCompiler`:
 * - constructor endpoint guard
 * - stdin (`-`) empty/piped handling, missing/unreadable source files, blank input
 * - `dryRun` median/preview/omission formatting (odd/even counts, >60-char lines, regex)
 * - append-only `request-N` numbering, missing-newline repair, and `EISDIR` errors
 * - `injectORSessionId`, `localJSONL` metadata, and OpenAI `stream` stripping
 * - cleanup on compile failure (unlink only when this run created the target)
 */
import { existsSync } from "node:fs";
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

import type { LLMConfigurableProps } from "../../src/libs/types/index.ts";

import * as appCore from "../../src/libs/core/index.ts";
import { JSONLRequestCompiler } from "../../src/libs/LLM/LLMJSONLCompile.ts";
import { resolveStrategy } from "../../src/libs/LLM/LLMutils.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

function baseOptions(
  overrides: Partial<LLMConfigurableProps> = {},
): LLMConfigurableProps {
  return {
    endpoint: "chatcompletions",
    url: "http://127.0.0.1:9/v1/chat/completions",
    chunkSize: 1,
    batchSize: 1,
    parallel: 1,
    systemPrompt: [true, "System"],
    prependPrompt: [true, "Prompt"],
    ...overrides,
  };
}

function setStdinTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, "isTTY", {
    value,
    writable: true,
    configurable: true,
  });
}

describe("JSONLRequestCompiler branches", () => {
  let testEnv: TestEnvironment;
  let origIsTTY: boolean | undefined;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
    await appCore.configInit(false);
    origIsTTY = process.stdin.isTTY;
  });

  afterAll(async () => {
    setStdinTTY(origIsTTY);
    await teardownTestEnvironment(testEnv);
  });

  afterEach(() => {
    setStdinTTY(origIsTTY);
    vi.restoreAllMocks();
  });

  test("rejects construction without an endpoint", () => {
    expect(
      () => new JSONLRequestCompiler(baseOptions({ endpoint: undefined })),
    ).toThrow(/endpoint/i);
  });

  test("handles missing and unreadable source files", async () => {
    const compiler = new JSONLRequestCompiler(baseOptions());
    const missing = path.join(testEnv.outDir, "missing-src.txt");
    const target = path.join(testEnv.outDir, "unused.jsonl");

    await expect(compiler.compile(missing, target)).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Directory read triggers a non-ENOENT error (EISDIR) which must propagate.
    await expect(
      compiler.compile(testEnv.outDir, target),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/EISDIR|EPERM/),
    });
  });

  test("handles whitespace-only files without creating the target", async () => {
    const blank = path.join(testEnv.outDir, "blank.txt");
    const target = path.join(testEnv.outDir, "blank-out.jsonl");
    await fs.writeFile(blank, "   \n\n\t\n", "utf-8");
    const compiler = new JSONLRequestCompiler(baseOptions());

    const output = await withCapturedConsole(async () => {
      await compiler.compile(blank, target);
    });

    expect(output).toContain("empty");
    expect(existsSync(target)).toBe(false);
  });

  test("compiles stdin ('-') for both piped and empty TTY invocations", async () => {
    const pipedTarget = path.join(testEnv.outDir, "piped.jsonl");
    const ttyTarget = path.join(testEnv.outDir, "tty.jsonl");
    const stdinSpy = vi
      .spyOn(appCore, "readStdin")
      .mockResolvedValue("piped line\n");
    const compiler = new JSONLRequestCompiler(baseOptions());

    setStdinTTY(false);
    await withCapturedConsole(async () => {
      await compiler.compile("-", pipedTarget, { localJSONL: false });
    });
    expect(stdinSpy).toHaveBeenCalledTimes(1);
    const pipedLine = JSON.parse(
      (await fs.readFile(pipedTarget, "utf-8")).trim(),
    ) as {
      custom_id: string;
      body: Record<string, unknown>;
      telocity?: unknown;
    };
    expect(pipedLine.custom_id).toBe("request-1");
    expect(pipedLine.body).not.toHaveProperty("stream");
    expect(pipedLine.telocity).toBeUndefined();

    // TTY stdin yields empty text and still compiles one prompt-only request.
    setStdinTTY(true);
    await withCapturedConsole(async () => {
      await compiler.compile("-", ttyTarget, { localJSONL: true });
    });
    const ttyLines = (await fs.readFile(ttyTarget, "utf-8"))
      .split("\n")
      .filter(Boolean);
    expect(ttyLines).toHaveLength(1);
  });

  test("dryRun covers empty stdin, odd/even medians, regex mode, long previews, and omission", async () => {
    const compiler = new JSONLRequestCompiler(baseOptions({ chunkSize: 1 }));
    const unusedTarget = path.join(testEnv.outDir, "never-created.jsonl");

    // Empty stdin -> single 0-line chunk (odd median, integer).
    setStdinTTY(true);
    const stdinDry = await withCapturedConsole(async () => {
      await compiler.compile("-", unusedTarget, { dryRun: true });
    });
    expect(stdinDry).toContain("1 chunk");
    expect(stdinDry).toContain("min: 0");

    // 7 chunks with a long first line -> >maxHead with omitted count and "..." truncation.
    const sevenLines = path.join(testEnv.outDir, "seven.txt");
    await fs.writeFile(
      sevenLines,
      [
        "L".repeat(80),
        "line 2",
        "line 3",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
      ].join("\n") + "\n",
      "utf-8",
    );
    const sevenDry = await withCapturedConsole(async () => {
      await compiler.compile(sevenLines, unusedTarget, { dryRun: true });
    });
    expect(sevenDry).toContain("chunkSize 1");
    expect(sevenDry).toContain("...");
    expect(sevenDry).toContain("1 more chunk");
    expect(sevenDry).toContain("#7");

    // 6 chunks in regex mode -> even count, omitted === 0 (no "... more chunks" line).
    const sixSections = path.join(testEnv.outDir, "six-regex.txt");
    await fs.writeFile(
      sixSections,
      "s1\n---\ns2\n---\ns3\n---\ns4\n---\ns5\n---\ns6\n",
      "utf-8",
    );
    const regexDry = await withCapturedConsole(async () => {
      await compiler.compile(sixSections, unusedTarget, {
        dryRun: true,
        regex: "^---$",
      });
    });
    expect(regexDry).toContain("regex /^---$/");
    expect(regexDry).not.toContain("more chunk");
    expect(regexDry).toContain("#6");

    // Uneven even-count chunks (2 and 3 lines) -> fractional median (2.5).
    const uneven = path.join(testEnv.outDir, "uneven.txt");
    await fs.writeFile(uneven, "a\n---\nb\n", "utf-8");
    const unevenDry = await withCapturedConsole(async () => {
      await compiler.compile(uneven, unusedTarget, {
        dryRun: true,
        regex: "^---$",
      });
    });
    expect(unevenDry).toContain("median: 2.5");

    expect(existsSync(unusedTarget)).toBe(false);
  });

  test("repairs missing trailing newline, skips non-numeric ids, and rethrows target EISDIR", async () => {
    const source = path.join(testEnv.outDir, "append-src.txt");
    const target = path.join(testEnv.outDir, "append-target.jsonl");
    await fs.writeFile(source, "new entry\n", "utf-8");

    // Existing file has a blank line, a non-request id, a non-numeric request id,
    // and request-4 without a trailing newline.
    const existing = [
      "",
      JSON.stringify({ custom_id: "other-99", body: {} }),
      JSON.stringify({ custom_id: "request-abc", body: {} }),
      JSON.stringify({ custom_id: "request-4", body: {} }),
    ].join("\n");
    await fs.writeFile(target, existing, "utf-8");

    const compiler = new JSONLRequestCompiler(
      baseOptions({ injectORSessionId: true }),
    );
    await withCapturedConsole(async () => {
      await compiler.compile(source, target, { localJSONL: true });
    });

    const lines = (await fs.readFile(target, "utf-8"))
      .split("\n")
      .filter(Boolean);
    expect(lines).toHaveLength(4);
    const appended = JSON.parse(lines.at(-1)!) as {
      custom_id: string;
      telocity?: { apiKey?: unknown; injectORSessionId?: boolean };
    };
    expect(appended.custom_id).toBe("request-5");
    expect(appended.telocity?.injectORSessionId).toBe(true);
    expect(appended.telocity).not.toHaveProperty("apiKey");

    await withCapturedConsole(async () => {
      await expect(
        compiler.compile(source, testEnv.outDir),
      ).rejects.toMatchObject({
        code: expect.stringMatching(/EISDIR|EPERM/),
      });
    });
  });

  test("removes a newly created target on compile failure, but preserves a pre-existing target", async () => {
    const source = path.join(testEnv.outDir, "fail-src.txt");
    await fs.writeFile(source, "boom\n", "utf-8");

    const realStrategy = resolveStrategy("chatcompletions");
    const throwingStrategy = {
      ...realStrategy,
      buildPayload: () => {
        throw new Error("payload explosion");
      },
    };
    const compiler = new JSONLRequestCompiler(baseOptions(), {
      strategy: throwingStrategy,
    });

    const freshTarget = path.join(testEnv.outDir, "fresh-fail.jsonl");
    await withCapturedConsole(async () => {
      await expect(compiler.compile(source, freshTarget)).rejects.toThrow();
    });
    expect(existsSync(freshTarget)).toBe(false);

    const existingTarget = path.join(testEnv.outDir, "existing-fail.jsonl");
    await fs.writeFile(existingTarget, '{"custom_id":"request-1"}\n', "utf-8");
    await withCapturedConsole(async () => {
      await expect(compiler.compile(source, existingTarget)).rejects.toThrow();
    });
    expect(existsSync(existingTarget)).toBe(true);
  });
});
