import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import * as appCore from "../../src/libs/core/index.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
  withInteractiveState,
} from "../testutils.ts";

/**
 * `avg` reading a file versus piped stdin: stdin is used only when the app is
 * interactive and stdin is not a TTY, so `withInteractiveState` decides the
 * branch; `main(args, false)` reuses the interactive state from `initTest`.
 */
describe("Avg Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("displays help", async () => {
    const output = await withCapturedConsole(async () => {
      const exitCode = await main(["txt", "avg", "--help"], false);
      expect(exitCode).toBe(0);
    });

    expect(output).toContain("Usage: telocity txt avg");
    expect(output).toContain("average number of characters");
  });

  test("reports grapheme and UTF-8 byte averages for a file", async () => {
    const filePath = path.join(testEnv.outDir, "avg-source.txt");
    await fs.writeFile(filePath, "你好\nab\n\n", "utf-8");

    let exitCode = -1;
    const output = await withInteractiveState(false, () => {
      return withCapturedConsole(async () => {
        exitCode = await main(["txt", "avg", filePath], false);
      });
    });

    expect(exitCode).toBe(0);
    expect(output).toMatch(
      /Average characters \(graphemes\) per non-empty line: 2/,
    );
    expect(output).toMatch(/Average bytes per non-empty line: 4/);
  });

  test("reads piped stdin when interactive", async () => {
    const stdinSpy = vi
      .spyOn(appCore, "readStdin")
      .mockResolvedValue("aa\nbb\n");
    const originalIsTTY = process.stdin.isTTY;

    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      writable: true,
      configurable: true,
    });

    try {
      const output = await withInteractiveState(true, () => {
        return withCapturedConsole(async () => {
          const exitCode = await main(["txt", "avg"], false);
          expect(exitCode).toBe(0);
        });
      });

      expect(stdinSpy).toHaveBeenCalledTimes(1);
      expect(output).toMatch(
        /Average characters \(graphemes\) per non-empty line: 2/,
      );
      expect(output).toMatch(/Average bytes per non-empty line: 2/);
    } finally {
      stdinSpy.mockRestore();
      Object.defineProperty(process.stdin, "isTTY", {
        value: originalIsTTY,
        writable: true,
        configurable: true,
      });
    }
  });

  test("reports a missing source file", async () => {
    let exitCode = -1;
    const output = await withInteractiveState(false, () => {
      return withCapturedConsole(async () => {
        exitCode = await main(
          ["txt", "avg", path.join(testEnv.outDir, "avg-missing.txt")],
          false,
        );
      });
    });

    expect(exitCode).toBe(1);
    expect(output).toMatch(/File not found/i);
  });

  test("requires a source path when stdin is not being piped", async () => {
    let exitCode = -1;
    const output = await withInteractiveState(false, () => {
      return withCapturedConsole(async () => {
        exitCode = await main(["txt", "avg"], false);
      });
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Usage: telocity txt avg");
    expect(output).toContain("Source path is required.");
  });
});
