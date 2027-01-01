import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

import {
  buildImageContent,
  mergeFailedRetries,
} from "../../src/libs/LLM/index.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

/** One byte per format is enough: the helper only inspects extension and size. */
const IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * An OpenAI result line the merge reads as a success: status 200 plus
 * `choices[0].message.content`. Extra fields are irrelevant to the rewrite.
 */
function openAiSuccess(customId: string, text: string): string {
  return JSON.stringify({
    custom_id: customId,
    response: {
      status_code: 200,
      body: { choices: [{ message: { content: text } }] },
    },
  });
}

/**
 * The transport-failure shape: a top-level `error` and no `response`. The merge
 * never lets one replace an original line.
 */
function openAiFailure(customId: string, message: string): string {
  return JSON.stringify({ custom_id: customId, error: { message } });
}

/**
 * Image glob expansion (`buildImageContent`): colon-separated globs expanded to
 * deduplicated data URIs.
 */
describe("buildImageContent", () => {
  let work: string;

  beforeAll(async () => {
    await initTest();
    work = await fs.mkdtemp(path.join(os.tmpdir(), "telocity-img-"));
  });

  afterAll(async () => {
    await fs.rm(work, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const name of ["a.png", "b.jpg", "c.gif", "d.webp", "e.txt"]) {
      await fs.writeFile(path.join(work, name), IMAGE_BYTES);
    }
  });

  /**
   * Absolute patterns joined the way the CLI accepts them, so no `process.chdir`
   * is needed to exercise the glob resolution.
   */
  function images(...names: string[]): string {
    return names.map((name) => path.join(work, name)).join(":");
  }

  test("returns nothing when no image argument is provided", async () => {
    expect(await buildImageContent(undefined)).toEqual([]);
    expect(await buildImageContent(null)).toEqual([]);
    expect(await buildImageContent("")).toEqual([]);
  });

  test("encodes each supported format with the matching media type", async () => {
    const encoded = await buildImageContent(
      images("a.png", "b.jpg", "c.gif", "d.webp"),
    );
    const expected = IMAGE_BYTES.toString("base64");

    expect(encoded).toEqual([
      `data:image/png;base64,${expected}`,
      `data:image/jpeg;base64,${expected}`,
      `data:image/gif;base64,${expected}`,
      `data:image/webp;base64,${expected}`,
    ]);
  });

  test("treats jpeg and jpg extensions alike", async () => {
    await fs.writeFile(path.join(work, "f.jpeg"), IMAGE_BYTES);

    const encoded = await buildImageContent(images("f.jpeg"));
    expect(encoded[0]?.startsWith("data:image/jpeg;base64,")).toBe(true);
  });

  test("skips unsupported files and reports them", async () => {
    const output = await withCapturedConsole(async () => {
      const encoded = await buildImageContent(images("a.png", "e.txt"));
      expect(encoded).toHaveLength(1);
    });

    expect(output).toContain("e.txt");
  });

  test("warns when no requested file can be used", async () => {
    const output = await withCapturedConsole(async () => {
      const encoded = await buildImageContent(images("e.txt"));
      expect(encoded).toEqual([]);
    });

    expect(output.length).toBeGreaterThan(0);
  });

  test("deduplicates repeated images", async () => {
    const encoded = await buildImageContent(images("a.png", "a.png"));

    expect(encoded).toHaveLength(1);
  });

  test("does not split a Windows-style path on its drive colon", async () => {
    const absolute = path.join(work, "a.png");
    if (!/^[A-Za-z]:\\/.test(absolute)) return;

    const encoded = await buildImageContent(absolute);
    expect(encoded).toHaveLength(1);
  });
});

/**
 * Retry merging: overwrites the output path silently, keeps the last retry per
 * `custom_id`, and replaces originals that already succeeded.
 */
describe("mergeFailedRetries", () => {
  let testEnv: TestEnvironment;
  let work: string;
  let origLcAll: string | undefined;
  let origLang: string | undefined;

  beforeAll(async () => {
    await initTest();
    origLcAll = process.env["LC_ALL"];
    origLang = process.env["LANG"];
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    if (origLcAll === undefined) delete process.env["LC_ALL"];
    else process.env["LC_ALL"] = origLcAll;
    if (origLang === undefined) delete process.env["LANG"];
    else process.env["LANG"] = origLang;
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(async () => {
    // Inert: `LC_ALL` is never read and `LANG` only during `initTest`, so
    // these writes cannot change the already-loaded locale.
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
    work = await fs.mkdtemp(path.join(testEnv.tmpDir, "retry-"));
  });

  async function lines(name: string, content: string[]): Promise<string> {
    const filePath = path.join(work, name);
    await fs.writeFile(filePath, content.join("\n") + "\n", "utf-8");
    return filePath;
  }

  test("replaces failed lines with successful retries and keeps order", async () => {
    const original = await lines("original.jsonl", [
      openAiSuccess("a", "kept"),
      openAiFailure("b", "boom"),
      openAiSuccess("c", "also kept"),
    ]);
    const retry = await lines("retry.jsonl", [openAiSuccess("b", "fixed")]);
    const output = path.join(work, "merged.jsonl");

    await withCapturedConsole(async () => {
      await mergeFailedRetries(original, retry, output, "openai");
    });

    const merged = await fs.readFile(output, "utf-8");
    const parsed = merged
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { custom_id: string });

    expect(parsed.map((line) => line.custom_id)).toEqual(["a", "b", "c"]);
    expect(merged).toContain("fixed");
    expect(merged).not.toContain("boom");
    expect(merged.endsWith("\n")).toBe(true);
  });

  test("keeps the last retry when a line was retried twice", async () => {
    const original = await lines("dupe-original.jsonl", [
      openAiFailure("x", "boom"),
    ]);
    const retry = await lines("dupe-retry.jsonl", [
      openAiSuccess("x", "older"),
      openAiSuccess("x", "newer"),
    ]);
    const output = path.join(work, "dupe-merged.jsonl");

    await withCapturedConsole(async () => {
      await mergeFailedRetries(original, retry, output, "openai");
    });

    const merged = await fs.readFile(output, "utf-8");
    expect(merged).toContain("newer");
    expect(merged).not.toContain("older");
  });

  test("appends successful retries for ids missing from the original", async () => {
    const original = await lines("orphan-original.jsonl", [
      openAiSuccess("a", "kept"),
    ]);
    const retry = await lines("orphan-retry.jsonl", [
      openAiSuccess("b", "recovered"),
      openAiFailure("c", "still broken"),
    ]);
    const output = path.join(work, "orphan-merged.jsonl");

    await withCapturedConsole(async () => {
      await mergeFailedRetries(original, retry, output, "openai");
    });

    const merged = await fs.readFile(output, "utf-8");
    expect(merged).toContain("recovered");
    expect(merged).not.toContain("still broken");
  });

  test("ignores retries that are still failures and blank lines", async () => {
    const original = await lines("fail-original.jsonl", [
      openAiFailure("a", "boom"),
      "",
    ]);
    const retry = await lines("fail-retry.jsonl", [
      openAiFailure("a", "still boom"),
      "",
    ]);
    const output = path.join(work, "fail-merged.jsonl");

    await withCapturedConsole(async () => {
      await mergeFailedRetries(original, retry, output, "openai");
    });

    const merged = await fs.readFile(output, "utf-8");
    expect(merged).toContain("boom");
    expect(merged.trimEnd().split("\n")).toHaveLength(1);
  });
});
