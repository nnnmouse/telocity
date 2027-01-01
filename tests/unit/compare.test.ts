/**
 * Pins the compare pipeline: width specs, text/JSONL normalization, Gale–Church
 * 2:1/1:2 recovery, and render layouts. The 800-line case is a banded-DP smoke
 * test that asserts only the first and last segments, not middle alignment.
 */
import { beforeAll, describe, expect, test } from "vitest";

import {
  DEFAULT_COMPARE_SEPARATOR,
  alignSegments,
  loadNormalizedDocument,
  normalizeReadableText,
  parseWidthSpec,
  renderComparison,
  zipSegments,
} from "../../src/libs/compare/index.ts";
import { stringWidth } from "../../src/libs/core/index.ts";
import { initTest } from "../testutils.ts";

describe("Compare library", () => {
  beforeAll(async () => {
    await initTest();
  });

  describe("parseWidthSpec", () => {
    test("parses symmetric and asymmetric positive integer width specs", () => {
      expect(parseWidthSpec("40")).toEqual({ left: 40, right: 40 });
      expect(parseWidthSpec("35:55")).toEqual({ left: 35, right: 55 });
      expect(parseWidthSpec(" 25:60 ")).toEqual({ left: 25, right: 60 });
    });

    test("rejects malformed, zero, or negative width specs", () => {
      for (const bad of [
        "",
        "0",
        "-10",
        "abc",
        "40px",
        "40:",
        ":40",
        "0:40",
        "40:0",
        "-5:20",
        "10:20:30",
      ]) {
        expect(parseWidthSpec(bad)).toBeNull();
      }
    });
  });

  describe("loadNormalizedDocument & normalizeReadableText", () => {
    test("strips markdown, extra whitespace, and blank lines from plain text", () => {
      const raw = [
        "  # Chapter One  ",
        "",
        "　　**Hello** *world* with a [link](https://example.com).",
        "   \t  ",
        "> A quoted line  ",
        "",
      ].join("\r\n");

      const doc = loadNormalizedDocument(raw);
      expect(doc.wasJsonl).toBe(false);
      expect(doc.lines).toEqual([
        "Chapter One",
        "Hello world with a link.",
        "A quoted line",
      ]);

      const keptMd = loadNormalizedDocument(raw, { stripMarkdown: false });
      expect(keptMd.lines[0]).toBe("# Chapter One");
      expect(keptMd.lines[1]).toContain("**Hello**");
    });

    test("auto-detects and extracts OpenAI chat-completions and responses JSONL output", () => {
      const chatJsonl = [
        JSON.stringify({
          custom_id: "req-1",
          response: {
            body: {
              choices: [
                {
                  message: {
                    content: "# **Title**\n\n  First translated line.  ",
                  },
                },
              ],
            },
          },
        }),
        JSON.stringify({
          custom_id: "req-err",
          error: { message: "failed chunk" },
        }),
        JSON.stringify({
          custom_id: "req-2",
          response: {
            body: {
              choices: [
                {
                  message: {
                    content: "*Second* translated line.",
                  },
                },
              ],
            },
          },
        }),
      ].join("\n");

      const chatDoc = loadNormalizedDocument(chatJsonl);
      expect(chatDoc.wasJsonl).toBe(true);
      expect(chatDoc.lines).toEqual([
        "Title",
        "First translated line.",
        "Second translated line.",
      ]);

      const responsesJsonl = JSON.stringify({
        custom_id: "resp-1",
        response: {
          body: {
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "**Output** line one\n\nOutput line two",
                  },
                ],
              },
            ],
          },
        },
      });

      const respDoc = loadNormalizedDocument(responsesJsonl);
      expect(respDoc.wasJsonl).toBe(true);
      expect(respDoc.lines).toEqual(["Output line one", "Output line two"]);
    });

    test("handles empty or whitespace-only inputs without creating spurious blank lines", () => {
      expect(loadNormalizedDocument("").lines).toEqual([]);
      expect(loadNormalizedDocument("   \r\n\t\n  ").lines).toEqual([]);
      expect(
        normalizeReadableText("  # Hi\n\nLine 2  ", { trimLines: true }),
      ).toBe("Hi\nLine 2");
    });
  });

  describe("zipSegments & alignSegments (Gale–Church)", () => {
    test("zipSegments pairs 1:1 and marks missing side ranges as null", () => {
      const zipped = zipSegments(["a", "b", "c"], ["A", "B"]);
      expect(zipped).toEqual([
        { left: ["a"], right: ["A"], leftRange: [1, 1], rightRange: [1, 1] },
        { left: ["b"], right: ["B"], leftRange: [2, 2], rightRange: [2, 2] },
        { left: ["c"], right: [], leftRange: [3, 3], rightRange: null },
      ]);
    });

    test("alignSegments recovers from a 2:1 LLM merge without shifting subsequent lines", () => {
      const left = [
        "The morning sun rose slowly over the misty mountain ridge.",
        "She opened the wooden door.",
        "A cold breeze rushed inside.",
        "Without saying a word, he walked across the courtyard toward the old well.",
        "The village remained completely silent until noon.",
      ];
      const right = [
        "Le soleil matinal s'est levé lentement au-dessus de la crête brumeuse.",
        "Elle ouvrit la porte en bois et une brise froide s'engouffra à l'intérieur.",
        "Sans dire un mot, il traversa la cour vers le vieux puits.",
        "Le village resta complètement silencieux jusqu'à midi.",
      ];

      const aligned = alignSegments(left, right);
      expect(aligned.length).toBe(4);
      expect(aligned[0]!.leftRange).toEqual([1, 1]);
      expect(aligned[0]!.rightRange).toEqual([1, 1]);
      expect(aligned[1]!.leftRange).toEqual([2, 3]);
      expect(aligned[1]!.rightRange).toEqual([2, 2]);
      expect(aligned[2]!.leftRange).toEqual([4, 4]);
      expect(aligned[2]!.rightRange).toEqual([3, 3]);
      expect(aligned[3]!.leftRange).toEqual([5, 5]);
      expect(aligned[3]!.rightRange).toEqual([4, 4]);
    });

    test("alignSegments recovers from a 1:2 split with CJK source vs English translation", () => {
      const left = [
        "静かな夜だった。",
        "彼は長い手紙を机の上に置くと、そのまま振り返らずに暗い廊下へと消えていった。",
        "雨が降り始めた。",
      ];
      const right = [
        "It was a quiet night.",
        "He placed the long letter carefully on top of the wooden desk.",
        "Without looking back even once, he vanished down the dark hallway.",
        "Rain began to fall.",
      ];

      const aligned = alignSegments(left, right);
      expect(aligned.length).toBe(3);
      expect(aligned[0]!.leftRange).toEqual([1, 1]);
      expect(aligned[0]!.rightRange).toEqual([1, 1]);
      expect(aligned[1]!.leftRange).toEqual([2, 2]);
      expect(aligned[1]!.rightRange).toEqual([2, 3]);
      expect(aligned[2]!.leftRange).toEqual([3, 3]);
      expect(aligned[2]!.rightRange).toEqual([4, 4]);
    });

    test("alignSegments handles large banded inputs quickly and preserves endpoints", () => {
      const left: string[] = [];
      const right: string[] = [];
      for (let i = 0; i < 800; i++) {
        const len = 20 + ((i * 17) % 60);
        const s = `L${i} ` + "a".repeat(len);
        left.push(s);
        if (i === 400) {
          // Simulate merging line 400 and 401 into one target line
          continue;
        }
        if (i === 401) {
          right.push(`R400+401 ` + "b".repeat(len + 20 + ((400 * 17) % 60)));
          continue;
        }
        right.push(`R${i} ` + "b".repeat(len));
      }

      const aligned = alignSegments(left, right);
      expect(aligned[0]!.leftRange).toEqual([1, 1]);
      expect(aligned[0]!.rightRange).toEqual([1, 1]);
      const last = aligned[aligned.length - 1]!;
      expect(last.leftRange).toEqual([800, 800]);
      expect(last.rightRange).toEqual([799, 799]);
    });
  });

  describe("renderComparison", () => {
    test("renders symmetric/asymmetric side-by-side with ASCII padding by default and optional cjkPad", () => {
      const segments = zipSegments(
        ["こんにちは", "世界"],
        ["Hello there", "World"],
      );

      const asciiOut = renderComparison(segments, {
        leftWidth: 14,
        rightWidth: 20,
      });
      expect(asciiOut.length).toBe(2);
      // Verify exact visual alignment of the separator column using stringWidth
      const sepIdx0 = asciiOut[0]!.indexOf(DEFAULT_COMPARE_SEPARATOR);
      const sepIdx1 = asciiOut[1]!.indexOf(DEFAULT_COMPARE_SEPARATOR);
      expect(stringWidth(asciiOut[0]!.slice(0, sepIdx0))).toBe(14);
      expect(stringWidth(asciiOut[1]!.slice(0, sepIdx1))).toBe(14);
      expect(asciiOut[0]).not.toContain("　");

      const cjkOut = renderComparison(segments, {
        leftWidth: 14,
        rightWidth: 20,
        cjkPad: true,
      });
      expect(cjkOut[0]).toContain("　");
    });

    test("renders tightly stacked by default, blank lines with gap, and aligned line numbers", () => {
      const segments = [
        {
          left: ["First line"],
          right: ["First translation"],
          leftRange: [1, 1] as const,
          rightRange: [1, 1] as const,
        },
        {
          left: ["Line two", "Line three"],
          right: ["Merged two and three"],
          leftRange: [2, 3] as const,
          rightRange: [2, 2] as const,
        },
      ];

      const compact = renderComparison(segments, {
        leftWidth: 12,
        rightWidth: 25,
        numbers: true,
        gap: false,
      });
      expect(compact.length).toBe(3);
      expect(compact[0]).toMatch(/^\s*1 │ First line\s+│ First translation$/);
      expect(compact[1]).toMatch(/^2-3:2 │ Line two\s+│ Merged two and three$/);
      expect(compact[2]).toMatch(/^\s+│ Line three\s+│ $/);

      const gapped = renderComparison(segments, {
        leftWidth: 12,
        rightWidth: 25,
        gap: true,
        separator: " | ",
      });
      expect(gapped[1]).toBe("");
      expect(gapped[0]).toContain(" | ");
    });

    test("renders interleaved stacked layout with optional numbers and gap dividers", () => {
      const segments = zipSegments(
        ["原文一", "原文二"],
        ["Trans 1", "Trans 2"],
      );

      const plain = renderComparison(segments, {
        leftWidth: 40,
        rightWidth: 40,
        interleaved: true,
      });
      expect(plain).toEqual(["原文一", "Trans 1", "", "原文二", "Trans 2"]);

      const detailed = renderComparison(segments, {
        leftWidth: 40,
        rightWidth: 40,
        interleaved: true,
        numbers: true,
        gap: true,
      });
      expect(detailed).toEqual([
        "[1]",
        "原文一",
        "",
        "Trans 1",
        "",
        "─".repeat(24),
        "",
        "[2]",
        "原文二",
        "",
        "Trans 2",
      ]);
    });
  });
});
