import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * Error reporting from the top level entry point. The command used here fails
 * during argument validation, before any file or network access.
 *
 * `run` observes `main`'s return, not `process.exitCode`: under `NODE_ENV=test`
 * `exitOne` is a no-op, so a 1 comes from a thrown error or from the command's
 * own failure return.
 */
describe("main error reporting", () => {
  let testEnv: TestEnvironment;
  const failingArgs = ["txt", "split", "source.txt", "out", "-s", "0"];

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  async function run(args: string[]): Promise<{
    code: number;
    output: string;
  }> {
    let code = 0;
    const output = await withCapturedConsole(async () => {
      code = await main(args, false);
    });
    return { code, output };
  }

  test("returns a failure code and prints the error message", async () => {
    delete process.env["DEBUG"];
    delete process.env["VERBOSE"];

    const result = await run(failingArgs);

    expect(result.code).toBe(1);
    expect(result.output.length).toBeGreaterThan(0);
    expect(result.output).not.toMatch(/\n\s+at /);
  });

  test("propagates a command failure that returns instead of throwing", async () => {
    const result = await run(["config", "lang", "de-DE"]);

    expect(result.code).toBe(1);
    expect(result.output).toContain("de-DE");
  });

  test("adds the stack trace when DEBUG or VERBOSE is set", async () => {
    for (const flag of ["DEBUG", "VERBOSE"]) {
      process.env[flag] = "1";
      try {
        const result = await run(failingArgs);

        expect(result.code, flag).toBe(1);
        expect(result.output, flag).toMatch(/\n\s+at /);
      } finally {
        delete process.env[flag];
      }
    }
  });

  test("rejects prototype property names cleanly instead of crashing", async () => {
    const top = await run(["toString"]);
    expect(top.code).toBe(1);
    expect(top.output).toContain("toString");

    const sub = await run(["config", "constructor"]);
    expect(sub.code).toBe(1);
    expect(sub.output).toContain("Unknown config subcommand");
  });

  test("supports `telocity help <command> [subcommand]` routing", async () => {
    const root = await run(["help", "config"]);
    expect(root.code).toBe(0);
    expect(root.output).toContain("Usage: telocity config <subcommand>");

    const nested = await run(["help", "config", "lang"]);
    expect(nested.code).toBe(0);
    expect(nested.output).toContain("Usage: telocity config lang <locale>");

    const bad = await run(["help", "config", "nope"]);
    expect(bad.code).toBe(1);
  });
});
