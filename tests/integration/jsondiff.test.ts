import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
} from "../testutils.ts";

/**
 * Flattens a JSON tree into dotted leaf paths. Split parts repartition the
 * tree, so only the flattened leaf set can prove the split was lossless and
 * each leaf landed in exactly one part.
 */
function flattenLeaves(
  value: unknown,
  prefix: string[] = [],
): Map<string, unknown> {
  const leaves = new Map<string, unknown>();

  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      for (const [childPath, leaf] of flattenLeaves(child, [...prefix, key])) {
        leaves.set(childPath, leaf);
      }
    }
  } else {
    leaves.set(prefix.join("."), value);
  }

  return leaves;
}

/**
 * `jd`'s three modes: missing-key diff, in-place `-m` merge (the target is
 * overwritten, with no backup), and `-s` leaf-preserving size splits. Split
 * parts are compared through `flattenLeaves`, not as whole JSON documents.
 */
describe("JsonDiff Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  const writeJson = async (name: string, data: unknown): Promise<string> => {
    const filePath = path.join(testEnv.outDir, name);
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
    return filePath;
  };

  const readJson = async (filePath: string): Promise<unknown> => {
    return JSON.parse(await fs.readFile(filePath, "utf-8")) as unknown;
  };

  test("displays multitool overview and subcommand help", async () => {
    const output = await withCapturedConsole(async () => {
      const exitCode = await main(["json", "--help"], false);
      expect(exitCode).toBe(0);
    });

    expect(output).toContain("Usage: telocity json <subcommand>");
    expect(output).toContain("diff");
    expect(output).toContain("merge");
    expect(output).toContain("split");

    const splitHelp = await withCapturedConsole(async () => {
      const exitCode = await main(["json", "split", "--help"], false);
      expect(exitCode).toBe(0);
    });
    expect(splitHelp).toContain("--size");
  });

  test("requires source and target paths", async () => {
    const output = await withCapturedConsole(async () => {
      const exitCode = await main(["json", "diff"], false);
      expect(exitCode).toBe(1);
    });

    expect(output).toContain("Usage: telocity json diff");
    expect(output).toContain("Source and target paths are required.");
  });

  test("writes nested missing keys and reports a fully aligned pair", async () => {
    const source = {
      a: 1,
      nested: { x: "x", y: "y", deeper: { keep: true } },
      onlySource: { deep: "value" },
    };
    const target = { a: 1, nested: { x: "x" } };

    const sourcePath = await writeJson("jd-source.json", source);
    const targetPath = await writeJson("jd-target.json", target);
    const missingPath = path.join(testEnv.outDir, "jd-missing.json");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "diff", sourcePath, targetPath, missingPath],
        false,
      );
    });

    expect(exitCode).toBe(0);
    expect(await readJson(missingPath)).toEqual({
      nested: { y: "y", deeper: { keep: true } },
      onlySource: { deep: "value" },
    });
    expect(output).toContain("Successfully saved missing keys output");

    const alignedSourcePath = await writeJson("jd-aligned-src.json", source);
    const alignedPath = path.join(testEnv.outDir, "jd-aligned.json");
    const alignedOutput = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "diff", sourcePath, alignedSourcePath, alignedPath],
        false,
      );
    });

    expect(exitCode).toBe(0);
    expect(alignedOutput).toContain("Both JSON structures are fully aligned");
    await expect(fs.stat(alignedPath)).rejects.toThrow();
  });

  test("deep-merges translated values into the target file", async () => {
    const target = {
      a: "A",
      nested: { x: "X", keep: "K" },
      list: [1, 2],
    };
    const translation = {
      a: "A2",
      nested: { x: "X2", added: "V" },
      newKey: "N",
    };

    const targetPath = await writeJson("jd-merge-target.json", target);
    const translationPath = await writeJson(
      "jd-merge-translation.json",
      translation,
    );

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "merge", targetPath, translationPath],
        false,
      );
    });

    expect(exitCode).toBe(0);
    expect(await readJson(targetPath)).toEqual({
      a: "A2",
      nested: { x: "X2", keep: "K", added: "V" },
      list: [1, 2],
      newKey: "N",
    });
    expect(output).toMatch(
      /Successfully merged translation keys from 'jd-merge-translation.json' into 'jd-merge-target.json'/,
    );
  });

  test("splits a hierarchical JSON file into size-bounded parts", async () => {
    const source = {
      chapter1: { title: "A".repeat(300), body: "B".repeat(900) },
      chapter2: { title: "C".repeat(300), body: "D".repeat(900) },
      chapter3: { title: "E".repeat(500), body: "F".repeat(700) },
    };
    const sourcePath = await writeJson("book.json", source);
    const splitDir = path.join(testEnv.outDir, "split-parts");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "split", "-s", "1", sourcePath, splitDir],
        false,
      );
    });

    expect(exitCode).toBe(0);
    const partNames = (await fs.readdir(splitDir)).sort();
    expect(partNames.length).toBeGreaterThan(1);
    expect(partNames[0]).toBe("book_part1.json");
    expect(output).toMatch(/Successfully split JSON file into \d+ parts/);

    const recombined = new Map<string, unknown>();
    for (const partName of partNames) {
      const partLeaves = flattenLeaves(
        await readJson(path.join(splitDir, partName)),
      );
      for (const [leafPath, leaf] of partLeaves) {
        expect(recombined.has(leafPath)).toBe(false);
        recombined.set(leafPath, leaf);
      }
    }

    expect([...recombined.entries()].sort()).toEqual(
      [...flattenLeaves(source).entries()].sort(),
    );
    expect(output).toContain("book_part1.json");
  });

  test("rejects an invalid split size", async () => {
    const sourcePath = await writeJson("jd-size.json", { a: "b" });
    const splitDir = path.join(testEnv.outDir, "split-invalid-size");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "split", "-s", "zero", sourcePath, splitDir],
        false,
      );
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Invalid split size parameter: 'zero'");
    expect(await fs.readdir(splitDir)).toEqual([]);
  });

  test("rejects empty JSON structures during split", async () => {
    const sourcePath = await writeJson("jd-empty.json", {});
    const splitDir = path.join(testEnv.outDir, "split-empty");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["json", "split", sourcePath, splitDir], false);
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("contains no elements to split");
  });

  test("reports malformed JSON with the offending file path", async () => {
    const badPath = path.join(testEnv.outDir, "jd-bad.json");
    const targetPath = await writeJson("jd-bad-target.json", { a: 1 });
    const outputPath = path.join(testEnv.outDir, "jd-bad-output.json");
    await fs.writeFile(badPath, "{not json", "utf-8");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(
        ["json", "diff", badPath, targetPath, outputPath],
        false,
      );
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Failed to parse JSON from");
    expect(output).toContain(badPath);
    await expect(fs.stat(outputPath)).rejects.toThrow();
  });

  test("reports malformed JSON in merge targets and comparison targets", async () => {
    const badJsonPath = path.join(testEnv.outDir, "jd-bad-target.json");
    await fs.writeFile(badJsonPath, "{not json", "utf-8");
    const goodPath = await writeJson("jd-good-target.json", { a: 1 });

    let mergeExitCode = -1;
    const mergeOutput = await withCapturedConsole(async () => {
      mergeExitCode = await main(
        ["json", "merge", badJsonPath, goodPath],
        false,
      );
    });

    expect(mergeExitCode).toBe(1);
    expect(mergeOutput).toContain("Failed to parse JSON from");
    expect(mergeOutput).toContain(badJsonPath);

    let compareExitCode = -1;
    const compareOutput = await withCapturedConsole(async () => {
      compareExitCode = await main(
        ["json", "diff", goodPath, badJsonPath],
        false,
      );
    });

    expect(compareExitCode).toBe(1);
    expect(compareOutput).toContain("Failed to parse JSON from");
    expect(compareOutput).toContain(badJsonPath);
  });

  test("rejects split mode when the source JSON is malformed", async () => {
    const badPath = path.join(testEnv.outDir, "jd-bad-split.json");
    const splitDir = path.join(testEnv.outDir, "split-bad");
    await fs.writeFile(badPath, "[1, 2,", "utf-8");

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["json", "split", badPath, splitDir], false);
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Failed to parse JSON from");
  });

  test("reports an unreadable translation file during merge", async () => {
    const targetPath = await writeJson("jd-merge-target2.json", { a: 1 });
    const missingPath = path.join(
      testEnv.outDir,
      "jd-missing-translation.json",
    );

    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["json", "merge", targetPath, missingPath], false);
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Failed to parse JSON from");
    expect(output).toContain("jd-missing-translation.json");
    expect(output).toContain("ENOENT");
  });
});
