/**
 * Golden `tc` token counts (`tc2` stays removed) across JSONL auto-detection
 * and `-r` plaintext. No `initTest`: `main` boots the real `STATE_DIR` and
 * downloads the tokenizer there on first use, so counts are cache-coupled.
 */
import { describe, expect, test } from "vitest";

import { getCommand } from "../../src/cmap.ts";
import { main } from "../../src/main.ts";
import { withCapturedConsole } from "../testutils.ts";

/**
 * Reports stdin as a terminal for the duration of `fn` and restores it in
 * `finally`. `tc` reads piped stdin only when the app is interactive and stdin
 * is not a TTY; this file boots non-interactive state, so the stub matters
 * only if `initTest` starts being used here.
 */
async function withTtyStdin<T>(fn: () => Promise<T>): Promise<T> {
  const originalIsTTY = process.stdin.isTTY;
  try {
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: true,
      configurable: true,
    });
    return await fn();
  } finally {
    Object.defineProperty(process.stdin, "isTTY", {
      value: originalIsTTY,
      writable: true,
      configurable: true,
    });
  }
}

describe("TcCommand (unified JSONL & plaintext)", () => {
  test("exposes tokens command and removes legacy tc/tc2 aliases", async () => {
    expect(await getCommand("tc2")).toBeUndefined();
    expect(await getCommand("tc")).toBeUndefined();
    expect(await getCommand("tokens")).toBeDefined();
  });

  test("auto-detects JSONL and counts tokens per request for deepseek", async () => {
    await withTtyStdin(async () => {
      const output = await withCapturedConsole(async () => {
        await main(
          ["tokens", "--params", "deepseek", "./tests/data/tokens.jsonl"],
          false,
        );
      });
      expect(output).toContain("6556");
      expect(output).toContain("1639");
      expect(output).toMatch(/per request/i);
    });
  });

  test("auto-detects plaintext and counts tokens per chunk with -c override", async () => {
    await withTtyStdin(async () => {
      const output = await withCapturedConsole(async () => {
        await main(
          [
            "tokens",
            "--params",
            "deepseek",
            "-c",
            "10",
            "./tests/data/tokens.txt",
          ],
          false,
        );
      });
      expect(output).toContain("deepseek:");
      expect(output).toMatch(/per chunk/i);
      expect(output).toMatch(/Total token count:/i);
    });
  });

  test("warns when --chunksize is passed on JSONL and supports --raw to force plaintext chunking", async () => {
    await withTtyStdin(async () => {
      const warnedOutput = await withCapturedConsole(async () => {
        await main(
          ["tokens", "-p", "deepseek", "-c", "2", "./tests/data/tokens.jsonl"],
          false,
        );
      });
      expect(warnedOutput).toMatch(/--chunksize is ignored/i);
      expect(warnedOutput).toContain("6556");

      const rawOutput = await withCapturedConsole(async () => {
        await main(
          [
            "tokens",
            "-p",
            "deepseek",
            "-r",
            "-c",
            "2",
            "./tests/data/tokens.jsonl",
          ],
          false,
        );
      });
      expect(rawOutput).not.toMatch(/--chunksize is ignored/i);
      expect(rawOutput).toMatch(/per chunk/i);
    });
  });

  test("rejects invalid --chunksize values cleanly", async () => {
    await withTtyStdin(async () => {
      let exitCode = -1;
      const output = await withCapturedConsole(async () => {
        exitCode = await main(
          ["tokens", "-c", "0", "./tests/data/tokens.txt"],
          false,
        );
      });
      expect(exitCode).toBe(1);
      expect(output).toMatch(/Invalid chunk size/i);
    });
  });
});
