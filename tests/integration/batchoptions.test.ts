import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * Argument validation for the batch commands. These paths abort before any
 * model call, so they need no network fixture.
 * A code 1 is a caught throw; `exitOne` is a no-op under `NODE_ENV=test`.
 */
describe("Batch command validation", () => {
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
    work = await fs.mkdtemp(path.join(testEnv.tmpDir, "batch-"));
  });

  /**
   * Runs one CLI invocation and returns `main`'s code with the captured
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

  async function write(name: string, content: string): Promise<string> {
    const filePath = path.join(work, name);
    await fs.writeFile(filePath, content, "utf-8");
    return filePath;
  }

  describe("bp", () => {
    test("prints help and rejects two prompt sources at once", async () => {
      expect((await run(["batch", "prompt", "--help"])).code).toBe(0);

      const source = await write("in.txt", "one\n");
      const target = path.join(work, "out.jsonl");

      const conflicting = await run([
        "batch",
        "prompt",
        source,
        target,
        "-i",
        "instructions",
        "-S",
        "preset",
      ]);
      expect(conflicting.code).toBe(1);
      expect(conflicting.output).toContain("Multiple prompt sources");
    });

    test("rejects an invalid regex and an unknown preset", async () => {
      const source = await write("regex.txt", "one\n");
      const target = path.join(work, "regex.jsonl");

      const badRegex = await run([
        "batch",
        "prompt",
        source,
        target,
        "-i",
        "instructions",
        "-x",
        "[unclosed",
      ]);
      expect(badRegex.code).toBe(1);
      expect(badRegex.output).toContain("Invalid regular expression pattern");

      const badPreset = await run([
        "batch",
        "prompt",
        source,
        target,
        "-i",
        "instructions",
        "-p",
        "__nope__",
      ]);
      expect(badPreset.code).toBe(1);
      expect(badPreset.output).toContain("__nope__");
    });

    test("requires a source/target and refuses to run without instructions", async () => {
      const noPaths = await run(["batch", "prompt"]);
      expect(noPaths.code).toBe(1);
      expect(noPaths.output).toContain("Source and target paths are required.");

      const source = await write("plain.txt", "one\n");
      const target = path.join(work, "plain.jsonl");

      const noInstructions = await run(["batch", "prompt", source, target]);
      expect(noInstructions.code).toBe(1);
      expect(noInstructions.output).toContain("No prompts were provided");
    });
  });

  describe("bt", () => {
    test("prints help and requires a target unless dry running", async () => {
      expect((await run(["batch", "translate", "--help"])).code).toBe(0);

      const source = await write("translate.txt", "one\n");

      const missingTarget = await run(["batch", "translate", source]);
      expect(missingTarget.code).toBe(1);
      expect(missingTarget.output).toContain(
        "Source and target paths are required.",
      );
    });

    test("rejects an invalid regex and an unknown preset", async () => {
      const source = await write("regex-bt.txt", "one\n");
      const target = path.join(work, "regex-bt.jsonl");

      const badRegex = await run([
        "batch",
        "translate",
        source,
        target,
        "-i",
        "context",
        "-x",
        "[unclosed",
      ]);
      expect(badRegex.code).toBe(1);
      expect(badRegex.output).toContain("Invalid regular expression pattern");

      const badPreset = await run([
        "batch",
        "translate",
        source,
        target,
        "-i",
        "context",
        "-p",
        "__nope__",
      ]);
      expect(badPreset.code).toBe(1);
      expect(badPreset.output).toContain("__nope__");
    });

    // The "no instructions" guard is shared with `bp` (covered above). Every
    // shipped preset carries default instructions, so reaching `bt`'s copy of
    // that branch would require hand-editing a preset in the test config for a
    // three-line guard that `bp` already exercises.
  });
});
