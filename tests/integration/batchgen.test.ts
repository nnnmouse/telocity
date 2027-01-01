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

import { getCommand } from "../../src/cmap.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  SOURCE_FILE,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
} from "../testutils.ts";

/**
 * Request lines produced by `bt`/`bp`: default models, `-x` regex chunking,
 * `-E` effort auto-switch, and `-d` dry runs that write no target. Model names
 * come from `template.config.json`, so editing presets breaks these goldens.
 */
describe("Batch Compiler Commands (bt / bp)", () => {
  let testEnv: TestEnvironment;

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
    await fs.rm(testEnv.targetFile, { force: true });
  });

  test("command map exposes unified batch multitool and removes legacy bt/bp/bg/bg2", async () => {
    expect(await getCommand("batch")).toBeDefined();
    expect(await getCommand("bt")).toBeUndefined();
    expect(await getCommand("bp")).toBeUndefined();
    expect(await getCommand("bg")).toBeUndefined();
    expect(await getCommand("bg2")).toBeUndefined();
  });

  test("bp help does not claim to inherit a preset prepend prompt", async () => {
    const output = await withCapturedConsole(async () => {
      await main(["batch", "prompt", "-h"], false);
    });

    expect(output).toContain("pass -i or -S");
    expect(output).not.toContain("Overrides the preset's prepend prompt");
  });

  test("bt command generates valid JSONL payload for translation", async () => {
    const args = ["batch", "translate", SOURCE_FILE, testEnv.targetFile];

    const output = await withCapturedConsole(async () => {
      await main(args, false);
    });

    expect(output).toMatch(/Generating \d+ request/i);

    const targetContent = await fs.readFile(testEnv.targetFile, "utf-8");
    const lines = targetContent.split("\n").filter((l) => l.trim().length > 0);

    expect(lines.length).toBeGreaterThan(0);

    const firstPayload = JSON.parse(lines[0]!);
    expect(firstPayload).toHaveProperty("custom_id");
    expect(firstPayload.custom_id).toMatch(/^request-\d+$/);
    expect(firstPayload).toHaveProperty("method", "POST");
    expect(firstPayload).toHaveProperty("body");
    expect(firstPayload.body).toHaveProperty("messages");
    expect(firstPayload.body.model).toBe("index9b");
  });

  test("bp command generates valid JSONL payload for transformation", async () => {
    const customPrompt = "Please summarize the following text";
    const args = [
      "batch",
      "prompt",
      SOURCE_FILE,
      testEnv.targetFile,
      "-i",
      customPrompt,
    ];

    const output = await withCapturedConsole(async () => {
      await main(args, false);
    });

    expect(output).toMatch(/Generating \d+ request/i);

    const targetContent = await fs.readFile(testEnv.targetFile, "utf-8");
    const lines = targetContent.split("\n").filter((l) => l.trim().length > 0);

    expect(lines.length).toBeGreaterThan(0);

    const firstPayload = JSON.parse(lines[0]!);
    expect(firstPayload).toHaveProperty("custom_id");
    expect(firstPayload).toHaveProperty("body");
    expect(firstPayload.body).toHaveProperty("messages");
    expect(firstPayload.body.model).toBe("default");

    const messages = firstPayload.body.messages;
    const stringifiedMessages = JSON.stringify(messages);
    expect(stringifiedMessages).toContain(customPrompt);
  });

  test("bp supports -x/--regex segmentation and rejects invalid regex patterns", async () => {
    const multiSectionFile = path.join(testEnv.outDir, "sections.txt");
    await fs.writeFile(
      multiSectionFile,
      [
        "--- File: a.ts ---",
        "const a = 1;",
        "--- File: b.ts ---",
        "const b = 2;",
        "--- File: c.ts ---",
        "const c = 3;",
      ].join("\n"),
      "utf-8",
    );

    await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "prompt",
          multiSectionFile,
          testEnv.targetFile,
          "-i",
          "Review this file",
          "-x",
          "^--- File: ",
        ],
        false,
      );
      expect(code).toBe(0);
    });

    const content = await fs.readFile(testEnv.targetFile, "utf-8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(3);

    await fs.rm(testEnv.targetFile, { force: true });
    const badOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "prompt",
          multiSectionFile,
          testEnv.targetFile,
          "-i",
          "Review",
          "-x",
          "[unclosed",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(badOut).toMatch(/Invalid regular expression/i);
  });

  test("bt and bp display their own independent default models in help text", async () => {
    const btHelp = await withCapturedConsole(async () => {
      await main(["batch", "translate", "--help"], false);
    });
    const bpHelp = await withCapturedConsole(async () => {
      await main(["batch", "prompt", "--help"], false);
    });
    expect(btHelp).toContain("(default: index)");
    expect(bpHelp).toContain("(default: miniqwen)");
    expect(btHelp).toContain("--effort");
    expect(bpHelp).toContain("--effort");
    expect(bpHelp).toContain("--regex");
  });

  test("bt and bp apply --effort (-E) override, auto-switch to reasoning, and validate errors", async () => {
    // bt with -p qwen -E low
    await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "translate",
          SOURCE_FILE,
          testEnv.targetFile,
          "-p",
          "qwen",
          "-E",
          "low",
        ],
        false,
      );
      expect(code).toBe(0);
    });
    const btContent = await fs.readFile(testEnv.targetFile, "utf-8");
    const btFirst = JSON.parse(btContent.split("\n")[0]!) as {
      body: {
        chat_template_kwargs?: {
          enable_thinking?: boolean;
          reasoning_effort?: string;
        };
      };
    };
    expect(btFirst.body.chat_template_kwargs).toEqual({
      enable_thinking: true,
      reasoning_effort: "low",
    });

    // bt with -p qwen -r --effort minimal auto-switches back to reasoning variant
    await fs.rm(testEnv.targetFile, { force: true });
    await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "translate",
          SOURCE_FILE,
          testEnv.targetFile,
          "-p",
          "qwen",
          "-r",
          "--effort",
          "minimal",
        ],
        false,
      );
      expect(code).toBe(0);
    });
    const btAutoContent = await fs.readFile(testEnv.targetFile, "utf-8");
    const btAutoFirst = JSON.parse(btAutoContent.split("\n")[0]!) as {
      body: {
        chat_template_kwargs?: {
          enable_thinking?: boolean;
          reasoning_effort?: string;
        };
      };
    };
    expect(btAutoFirst.body.chat_template_kwargs).toEqual({
      enable_thinking: true,
      reasoning_effort: "minimal",
    });

    // bp with -p qwen -E xhigh
    await fs.rm(testEnv.targetFile, { force: true });
    await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "prompt",
          SOURCE_FILE,
          testEnv.targetFile,
          "-i",
          "Summarize",
          "-p",
          "qwen",
          "-E",
          "xhigh",
        ],
        false,
      );
      expect(code).toBe(0);
    });
    const bpContent = await fs.readFile(testEnv.targetFile, "utf-8");
    const bpFirst = JSON.parse(bpContent.split("\n")[0]!) as {
      body: {
        chat_template_kwargs?: {
          enable_thinking?: boolean;
          reasoning_effort?: string;
        };
      };
    };
    expect(bpFirst.body.chat_template_kwargs).toEqual({
      enable_thinking: true,
      reasoning_effort: "xhigh",
    });

    // Invalid effort fails on bt and bp
    await fs.rm(testEnv.targetFile, { force: true });
    const btBadOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "translate",
          SOURCE_FILE,
          testEnv.targetFile,
          "-p",
          "qwen",
          "-E",
          "ultra",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(btBadOut).toContain("Invalid reasoning effort");

    const bpNoEffortOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "prompt",
          SOURCE_FILE,
          testEnv.targetFile,
          "-i",
          "Summarize",
          "-p",
          "miniqwen",
          "--effort",
          "low",
        ],
        false,
      );
      expect(code).toBe(1);
    });
    expect(bpNoEffortOut).toContain("No compatible reasoning effort parameter");
  });

  test("bt and bp support -d/--dryrun preview without writing target JSONL", async () => {
    const regexSource = path.join(testEnv.outDir, "chapters_dryrun.txt");
    await fs.writeFile(
      regexSource,
      [
        "Chapter 1",
        "First line of ch1",
        "Second line of ch1",
        "Chapter 2",
        "Only line of ch2",
        "Chapter 3",
        "Line 1 ch3",
        "Line 2 ch3",
        "Line 3 ch3",
      ].join("\n"),
      "utf-8",
    );

    const btOut = await withCapturedConsole(async () => {
      const code = await main(
        [
          "batch",
          "translate",
          "-d",
          "-x",
          "^Chapter \\d+",
          regexSource,
          testEnv.targetFile,
        ],
        false,
      );
      expect(code).toBe(0);
    });

    expect(btOut).toContain("Dry-run preview: 3 chunk(s)");
    expect(btOut).toContain("Chapter 1");
    expect(btOut).toContain("Chapter 3");
    await expect(fs.access(testEnv.targetFile)).rejects.toThrow();

    // Target path is optional with -d on both bt and bp (and bp needs no prompt in dryrun)
    const bpOut = await withCapturedConsole(async () => {
      const code = await main(
        ["batch", "prompt", "--dryrun", "-x", "^Chapter \\d+", regexSource],
        false,
      );
      expect(code).toBe(0);
    });

    expect(bpOut).toContain("Dry-run preview: 3 chunk(s)");
    expect(bpOut).toContain("Lines per chunk");
  });
});
