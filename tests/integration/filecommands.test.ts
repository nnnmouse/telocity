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
 * Edge and option handling for the file transform commands. Their happy paths
 * already live in `commands.test.ts`; this file targets the uncovered branches:
 * help output, argument validation, target derivation, pattern/ignore files,
 * and stdout mode.
 *
 * `main()` propagates command return codes, so non-throwing failure paths are
 * asserted by both their return code and their reported message.
 *
 * An `mg` directory target writes `<ext>_merged.txt`; with `-e .txt` that is
 * the hidden `.txt_merged.txt`.
 */
describe("File transform command options", () => {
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
    work = await fs.mkdtemp(path.join(testEnv.tmpDir, "work-"));
  });

  /**
   * Runs `main` with the console captured. The code stays `main`'s — command
   * return values are discarded — so non-throwing failures only print.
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

  /** Writes a fixture under the per-test `work` directory, creating parents. */
  async function write(name: string, content: string): Promise<string> {
    const filePath = path.join(work, name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
    return filePath;
  }

  /**
   * Fakes stdin as a TTY so `st` treats a single positional as the source and
   * writes to stdout; the real `isTTY` is restored in `finally`.
   */
  async function withStdInTTY<T>(fn: () => Promise<T>): Promise<T> {
    const original = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: true,
      configurable: true,
    });
    try {
      return await fn();
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        value: original,
        writable: true,
        configurable: true,
      });
    }
  }

  describe("sp (split)", () => {
    test("prints help and reports a missing source", async () => {
      expect((await run(["txt", "split", "--help"])).code).toBe(0);

      const missing = await run(["txt", "split"]);
      expect(missing.code).toBe(1);
      expect(missing.output).toContain("Source and target paths are required.");
    });

    test("rejects a non-positive or non-numeric size", async () => {
      const source = await write("src.txt", "a\nb\nc\n");
      const target = path.join(work, "parts-out");

      for (const size of ["0", "abc"]) {
        const result = await run(["txt", "split", source, target, "-s", size]);
        expect(result.code, size).toBe(1);
        expect(result.output.length).toBeGreaterThan(0);
      }
    });

    test("derives the target directory from the source name", async () => {
      // The size flag is measured in megabytes, so a tiny fraction forces a
      // real split without writing anything large.
      // Splits happen at line boundaries, so feed newline-terminated lines.
      const content = "0123456789\n".repeat(8);
      const source = await write("notes.txt", content);

      const result = await run(["txt", "split", source, "-s", "0.00001"]);
      expect(result.code).toBe(0);
      expect(result.output).toContain("Successfully split file");

      const target = path.join(work, "notes_split");
      const parts = await fs.readdir(target);
      expect(parts.length).toBeGreaterThan(1);

      const contents = await Promise.all(
        parts.map((part) => fs.readFile(path.join(target, part), "utf-8")),
      );
      expect(contents.join("")).toBe(content);
    });

    test("keeps a source that fits inside one part unchanged", async () => {
      const source = await write("small.txt", "tiny\n");
      const target = path.join(work, "small_split");

      const result = await run(["txt", "split", source, target]);
      expect(result.code).toBe(0);
      expect(result.output).toContain("Part 1 created");

      await expect(fs.stat(target)).rejects.toThrow();
    });
  });

  describe("cm (compare)", () => {
    test("prints help, reports missing paths, and refuses to overwrite", async () => {
      expect((await run(["txt", "compare", "--help"])).code).toBe(0);

      const left = await write("left.txt", "one\ntwo\n");
      const right = await write("right.txt", "one\nthree\n");

      const missing = await run(["txt", "compare", left, right]);
      expect(missing.code).toBe(1);
      expect(missing.output).toContain("Missing required arguments.");

      const existing = await write("existing.txt", "already here");
      const clash = await run(["txt", "compare", left, right, existing]);
      expect(clash.code).toBe(1);
      expect(clash.output).toContain("existing.txt");
    });

    test("writes a comparison for a fresh target", async () => {
      const left = await write("l.txt", "one\ntwo\n");
      const right = await write("r.txt", "one\nthree\n");
      const target = path.join(work, "diff.txt");

      const result = await run(["txt", "compare", left, right, target]);
      expect(result.code).toBe(0);

      const comparison = await fs.readFile(target, "utf-8");
      expect(comparison).toContain("one");
      expect(comparison).toContain("three");
    });
  });

  describe("st (strip)", () => {
    test("deletes and extracts delimited blocks", async () => {
      const source = await write("delimited.txt", "alpha <x>beta</x> gamma");

      const deleted = path.join(work, "deleted.txt");
      expect(
        (
          await run([
            "txt",
            "strip",
            source,
            deleted,
            "-s",
            "<x>",
            "-e",
            "</x>",
          ])
        ).code,
      ).toBe(0);
      const deletedText = await fs.readFile(deleted, "utf-8");
      expect(deletedText).toContain("alpha");
      expect(deletedText).toContain("gamma");
      expect(deletedText).not.toContain("beta");

      const extracted = path.join(work, "extracted.txt");
      const extractResult = await run([
        "txt",
        "strip",
        source,
        extracted,
        "-s",
        "<x>",
        "-e",
        "</x>",
        "-x",
      ]);
      expect(extractResult.code).toBe(0);
      const extractedText = await fs.readFile(extracted, "utf-8");
      expect(extractedText.trim()).toBe("beta");
    });

    test("reports a half-specified delimiter pair and rejects unknown presets", async () => {
      const source = await write("pair.txt", "alpha <x>beta</x>");
      const target = path.join(work, "pair-out.txt");

      const halfPair = await run(["txt", "strip", source, target, "-s", "<x>"]);
      expect(halfPair.code).toBe(1);
      expect(halfPair.output).toContain(
        "Both start and end delimiters are required.",
      );

      const unknownPreset = await run([
        "txt",
        "strip",
        source,
        target,
        "-p",
        "__nope__",
      ]);
      expect(unknownPreset.code).toBe(1);
      expect(unknownPreset.output).toContain("nope");
    });

    test("unformats markdown and compresses blank lines", async () => {
      const source = await write(
        "messy.md",
        "**bold** text\n\n\n\nlast line\n",
      );
      const target = path.join(work, "clean.txt");

      const result = await run(["txt", "strip", source, target, "-u", "-c"]);
      expect(result.code).toBe(0);
      expect(result.output).toContain("Markdown bold/italics stripped");

      const cleaned = await fs.readFile(target, "utf-8");
      expect(cleaned).toContain("bold text");
      expect(cleaned).not.toContain("**");
      expect(cleaned).not.toContain("\n\n\n");
    });

    test("writes to stdout when only a source is given interactively", async () => {
      const source = await write("stdout.txt", "printed to stdout\n");

      const result = await withStdInTTY(() => run(["txt", "strip", source]));

      expect(result.code).toBe(0);
      expect(result.output).toContain("printed to stdout");
    });

    test("refuses to overwrite an existing target", async () => {
      const source = await write("dup.txt", "content\n");
      const target = await write("dup-out.txt", "existing");

      const result = await run(["txt", "strip", source, target]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("dup-out.txt");
    });
  });

  describe("mg (merge)", () => {
    test("prints help, requires a source, and requires an extension", async () => {
      expect((await run(["txt", "merge", "--help"])).code).toBe(0);
      expect((await run(["txt", "merge"])).code).toBe(1);

      const dir = path.join(work, "noext");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "a.txt"), "AAA", "utf-8");

      const noExtension = await run([
        "txt",
        "merge",
        dir,
        path.join(work, "x.txt"),
      ]);
      expect(noExtension.code).toBe(1);
      expect(noExtension.output).toContain("A file extension is required");
    });

    test("filters with inline and file-based include patterns", async () => {
      const dir = path.join(work, "patterns");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "a.txt"), "AAA\n", "utf-8");
      await fs.writeFile(path.join(dir, "b.txt"), "BBB\n", "utf-8");
      await fs.writeFile(path.join(dir, "c.txt"), "CCC\n", "utf-8");

      const inlineOut = path.join(work, "inline.txt");
      const inlineResult = await run([
        "txt",
        "merge",
        dir,
        inlineOut,
        "-e",
        ".txt",
        "-i",
        "a.txt:c.txt",
      ]);
      expect(inlineResult.code).toBe(0);
      const inlineText = await fs.readFile(inlineOut, "utf-8");
      expect(inlineText).toContain("AAA");
      expect(inlineText).toContain("CCC");
      expect(inlineText).not.toContain("BBB");

      const patternFile = await write(
        "patterns.list",
        "a.txt\n# ignored\nc.txt\n",
      );
      const fileOut = path.join(work, "fromfile.txt");
      const fileResult = await run([
        "txt",
        "merge",
        dir,
        fileOut,
        "-e",
        ".txt",
        "-i",
        patternFile,
      ]);
      expect(fileResult.code).toBe(0);
      const fileText = await fs.readFile(fileOut, "utf-8");
      expect(fileText).toContain("AAA");
      expect(fileText).not.toContain("BBB");
    });

    test("honours .mginclude and .mgignore unless ignore is disabled", async () => {
      const dir = path.join(work, "dotfiles");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "a.txt"), "AAA\n", "utf-8");
      await fs.writeFile(path.join(dir, "b.txt"), "BBB\n", "utf-8");

      await fs.writeFile(path.join(dir, ".mgignore"), "b.txt\n", "utf-8");
      const ignoredOut = path.join(work, "ignored.txt");
      expect(
        (await run(["txt", "merge", dir, ignoredOut, "-e", ".txt"])).code,
      ).toBe(0);
      expect(await fs.readFile(ignoredOut, "utf-8")).not.toContain("BBB");

      const allOut = path.join(work, "all.txt");
      expect(
        (await run(["txt", "merge", dir, allOut, "-e", ".txt", "-n"])).code,
      ).toBe(0);
      expect(await fs.readFile(allOut, "utf-8")).toContain("BBB");

      await fs.writeFile(path.join(dir, ".mginclude"), "a.txt\n", "utf-8");
      const includedOut = path.join(work, "included.txt");
      expect(
        (await run(["txt", "merge", dir, includedOut, "-e", ".txt"])).code,
      ).toBe(0);
      const included = await fs.readFile(includedOut, "utf-8");
      expect(included).toContain("AAA");
      expect(included).not.toContain("BBB");
    });

    test("reports when no file matches and batch merge requires both inputs", async () => {
      const dir = path.join(work, "empty");
      await fs.mkdir(dir, { recursive: true });

      const noMatch = await run([
        "txt",
        "merge",
        dir,
        path.join(work, "none.txt"),
        "-e",
        ".txt",
      ]);
      expect(noMatch.output).toContain("No files found matching the criteria");

      expect((await run(["batch", "merge"])).code).toBe(1);
      expect(
        (await run(["batch", "merge", path.join(work, "only.txt")])).code,
      ).toBe(1);
    });

    test("writes into a directory target using the extension-based name", async () => {
      const dir = path.join(work, "srcdir");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "a.txt"), "AAA\n", "utf-8");

      const targetDir = path.join(work, "dstdir");
      await fs.mkdir(targetDir, { recursive: true });

      expect(
        (await run(["txt", "merge", dir, targetDir, "-e", ".txt"])).code,
      ).toBe(0);

      const merged = await fs.readFile(
        path.join(targetDir, ".txt_merged.txt"),
        "utf-8",
      );
      expect(merged).toContain("AAA");
    });
  });
});
