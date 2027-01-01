import { beforeAll, describe, expect, test } from "vitest";

import {
  LayoutEngine,
  MarkdownAccumulator,
  parseBlocks,
  renderLineToString,
  stripMarkdownFormatting,
  tokenizeInline,
  type ChunkAction,
} from "../../src/libs/LLM/LLMOutputStreamer.ts";
import { initTest } from "../testutils.ts";

// oxlint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** Render lines carry ANSI styling even when stdout is not a TTY. */
function plain(line: string): string {
  return line.replace(ANSI, "");
}

/**
 * Renders one block at a fixed 80x24 terminal and strips ANSI styling, so
 * layout expectations do not depend on the host TTY. Callers override width or
 * height only to exercise wrapping, narrow tables, or the table freeze.
 */
function render(
  engine: LayoutEngine,
  text: string,
  options: { width?: number; height?: number; isCodeBlock?: boolean } = {},
): string[] {
  const { width = 80, height = 24, isCodeBlock = false } = options;
  return engine
    .layout(text, isCodeBlock, width, height)
    .map((line) => plain(renderLineToString(line)));
}

/**
 * A commit that empties the buffer is followed by a no-op empty update; drop
 * those so assertions describe content flow rather than that quirk.
 */
function meaningful(actions: ChunkAction[]): ChunkAction[] {
  return actions.filter(
    (action) => action.type !== "update" || action.text !== "",
  );
}

/**
 * Markdown streaming pipeline: block cut points, layout (wrapping, lists,
 * fences, tables), inline tokenization, and the plain-text strip that compare
 * and `st` reuse.
 */
describe("Markdown block accumulation", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("commits complete plain lines when markdown is disabled", () => {
    const acc = new MarkdownAccumulator(false);

    expect(acc.process("first\nsecond\nleftover")).toEqual([
      { type: "commit", text: "first\n", isCodeBlock: false },
      { type: "commit", text: "second\n", isCodeBlock: false },
      { type: "update", text: "leftover", isCodeBlock: false },
    ]);
  });

  test("commits a paragraph at a blank line and updates until then", () => {
    const acc = new MarkdownAccumulator(true);

    expect(acc.process("partial")).toEqual([
      { type: "update", text: "partial", isCodeBlock: false },
    ]);
    expect(meaningful(acc.process(" text\n\n"))).toEqual([
      { type: "commit", text: "partial text\n\n", isCodeBlock: false },
    ]);
  });

  test("separates text preceding a fenced code block and commits the fence", () => {
    const acc = new MarkdownAccumulator(true);

    expect(acc.process("intro\n```ts\n")).toEqual([
      { type: "commit", text: "intro\n", isCodeBlock: false },
      { type: "update", text: "```ts\n", isCodeBlock: true },
    ]);
    expect(meaningful(acc.process("let a = 1;\n```\n"))).toEqual([
      { type: "commit", text: "```ts\nlet a = 1;\n```\n", isCodeBlock: true },
    ]);
  });

  test("flushes buffered content once and clears the buffer", () => {
    const acc = new MarkdownAccumulator(true);
    acc.process("pending");

    expect(acc.flush()).toEqual([
      { type: "commit", text: "pending", isCodeBlock: false },
    ]);
    expect(acc.flush()).toEqual([]);

    acc.process("again");
    acc.reset();
    expect(acc.flush()).toEqual([]);
  });
});

describe("Markdown layout", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("renders headings, blockquotes and wrapped paragraphs", () => {
    const engine = new LayoutEngine(true);

    expect(render(engine, "## Title")).toEqual(["## Title"]);
    expect(render(engine, "> quoted text")).toEqual(["▎ quoted text"]);

    const paragraph = render(engine, "one two three four five six", {
      width: 11,
    });
    expect(paragraph.length).toBeGreaterThan(1);
    for (const line of paragraph) {
      expect(line.length).toBeLessThanOrEqual(11);
    }
  });

  test("renders unordered and numbered lists with their prefixes", () => {
    const engine = new LayoutEngine(true);

    expect(render(engine, "- one\n- two")).toEqual(["• one", "• two"]);
    expect(render(engine, "3. three\n4. four")).toEqual([
      "3. three",
      "4. four",
    ]);
  });

  test("renders fenced code with a language label and borders", () => {
    const engine = new LayoutEngine(true);
    const lines = render(engine, "```ts\nlet a = 1;\n```", {
      isCodeBlock: true,
    });

    expect(lines[0]).toContain("─");
    expect(lines[0]).toContain("ts");
    expect(lines).toContain("let a = 1;");
    expect(lines.at(-1)).toContain("─");
  });

  test("renders table rows with column separators and bold headers", () => {
    const engine = new LayoutEngine(true);
    const table = "| name | score |\n|---|---|\n| ada | 10 |";
    const lines = render(engine, table);

    expect(lines.some((line) => line.includes("name"))).toBe(true);
    expect(lines.some((line) => line.includes("ada"))).toBe(true);

    const header = engine.layout(table, false, 80, 24)[1];
    expect(header?.some((span) => span.styles.has("bold"))).toBe(true);
  });

  test("narrows table columns to fit a small terminal width", () => {
    const engine = new LayoutEngine(true);
    const lines = render(
      engine,
      "| alpha | bravo |\n|---|---|\n| charlie | delta |",
      { width: 24 },
    );

    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(24);
    }
  });

  // `height: 1` crosses the `termHeight - 2` freeze threshold on the first
  // render by design; a realistic 24-row terminal would not freeze here.
  test("keeps table widths locked after a tall render until state is cleared", () => {
    const engine = new LayoutEngine(true);
    const wider = "| alpha | bravo |\n|---|---|\n| c | d |";

    const narrow = render(engine, "| a | b |\n|---|---|\n| 1 | 2 |", {
      height: 1,
    });
    expect(render(engine, wider)[0]?.length).toBe(narrow[0]?.length);

    engine.clearState();
    expect(render(engine, wider)[0]?.length).toBeGreaterThan(
      narrow[0]?.length ?? 0,
    );
  });
});

describe("Inline markdown parsing", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("produces styled nodes for emphasis, code and links", () => {
    const types = tokenizeInline("**bold** *italic* `code`").map(
      (node) => node.type,
    );
    expect(types).toEqual(expect.arrayContaining(["bold", "italic", "code"]));

    const link = tokenizeInline("[site](https://example.com)");
    expect(link.map((node) => node.type)).toContain("link");
  });

  test("parses a mixed document into typed blocks", () => {
    const blocks = parseBlocks(
      "# Title\n\nparagraph\n\n- item\n\n> quote\n\n| a | b |\n|---|---|\n| 1 | 2 |",
      false,
      true,
    );

    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "paragraph",
      "list",
      "blockquote",
      "table",
    ]);
  });

  test("treats streamed code blocks as code, not paragraphs", () => {
    const blocks = parseBlocks("```ts\nlet a = 1;\n```", true, true);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: "codeblock",
      language: "ts",
      content: "let a = 1;",
    });
  });
});

describe("stripMarkdownFormatting", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("returns plain text for inline styles and links", () => {
    expect(stripMarkdownFormatting("**bold** and *italic* and `code`")).toBe(
      "bold and italic and code",
    );
    expect(stripMarkdownFormatting("[site](https://example.com)")).toBe("site");
  });

  test("keeps list, table and code content while dropping the markup", () => {
    expect(stripMarkdownFormatting("- a\n- b")).toBe("- a\n- b");
    expect(stripMarkdownFormatting("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(
      "a | b\n1 | 2",
    );

    const code = stripMarkdownFormatting("```js\nlet a = 1;\n```");
    expect(code).toContain("let a = 1;");
    expect(code).not.toContain("```");
  });

  test("LayoutEngine keeps Arabic punctuation attached when wrapping markdown paragraphs", () => {
    const engine = new LayoutEngine(true);
    const lines = engine
      .layout("مرحبا، حالك؟", false, 11, 24)
      .map((line) => renderLineToString(line).trimEnd());
    expect(lines).toEqual(["مرحبا،", "حالك؟"]);
  });
});
