import type { AlignedSegment, FormatCompareOptions } from "./types.ts";

import { wrapText } from "../core/CLI.ts";
import { stringWidth } from "../core/context.ts";

export const DEFAULT_COMPARE_WIDTH = "40";
export const DEFAULT_COMPARE_SEPARATOR = " │ ";

// East Asian scripts, Full-Width forms, and Emoji Presentation characters
const WIDE_CHAR_REGEX =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}/u;

function formatSingleRange(range: readonly [number, number] | null): string {
  if (!range) return "—";
  return range[0] === range[1] ? `${range[0]}` : `${range[0]}-${range[1]}`;
}

function formatSegmentLabel(segment: AlignedSegment): string {
  if (
    segment.leftRange &&
    segment.rightRange &&
    segment.leftRange[0] === segment.leftRange[1] &&
    segment.rightRange[0] === segment.rightRange[1] &&
    segment.leftRange[0] === segment.rightRange[0]
  ) {
    return `${segment.leftRange[0]}`;
  }
  return `${formatSingleRange(segment.leftRange)}:${formatSingleRange(segment.rightRange)}`;
}

function wrapSegmentLines(lines: readonly string[], width: number): string[] {
  const wrapped: string[] = [];
  for (const line of lines) {
    const pieces = wrapText(line, { width });
    if (pieces.length === 0) {
      wrapped.push("");
    } else {
      wrapped.push(...pieces);
    }
  }
  return wrapped;
}

function padLeftColumn(
  text: string,
  targetWidth: number,
  useCjkPad: boolean,
): string {
  const currentWidth = stringWidth(text);
  const diff = Math.max(0, targetWidth - currentWidth);
  if (diff === 0) return text;

  if (useCjkPad) {
    const fullSpaces = Math.floor(diff / 2);
    const halfSpaces = diff % 2;
    return `${text}${"　".repeat(fullSpaces)}${" ".repeat(halfSpaces)}`;
  }

  return `${text}${" ".repeat(diff)}`;
}

function renderSideBySide(
  segments: readonly AlignedSegment[],
  options: Required<
    Pick<
      FormatCompareOptions,
      "leftWidth" | "rightWidth" | "separator" | "gap" | "numbers" | "cjkPad"
    >
  >,
): string[] {
  const { leftWidth, rightWidth, separator, gap, numbers, cjkPad } = options;
  const outputLines: string[] = [];

  const useCjkPad =
    cjkPad &&
    segments.some((seg) => seg.left.some((l) => WIDE_CHAR_REGEX.test(l)));

  const labels = numbers ? segments.map(formatSegmentLabel) : [];
  const labelWidth = numbers
    ? labels.reduce((max, lbl) => Math.max(max, stringWidth(lbl)), 0)
    : 0;
  const blankGutter = numbers ? `${" ".repeat(labelWidth)} │ ` : "";

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const leftWrapped = wrapSegmentLines(segment.left, leftWidth);
    const rightWrapped = wrapSegmentLines(segment.right, rightWidth);

    const rowCount = Math.max(1, leftWrapped.length, rightWrapped.length);

    for (let j = 0; j < rowCount; j++) {
      const leftLine = leftWrapped[j] ?? "";
      const rightLine = rightWrapped[j] ?? "";
      const paddedLeft = padLeftColumn(leftLine, leftWidth, useCjkPad);

      let gutter = "";
      if (numbers) {
        if (j === 0) {
          const label = labels[i]!;
          const pad = " ".repeat(Math.max(0, labelWidth - stringWidth(label)));
          gutter = `${pad}${label} │ `;
        } else {
          gutter = blankGutter;
        }
      }

      outputLines.push(`${gutter}${paddedLeft}${separator}${rightLine}`);
    }

    if (gap && i < segments.length - 1) {
      outputLines.push("");
    }
  }

  return outputLines;
}

function renderInterleaved(
  segments: readonly AlignedSegment[],
  options: Required<
    Pick<FormatCompareOptions, "leftWidth" | "rightWidth" | "gap" | "numbers">
  >,
): string[] {
  const { leftWidth, rightWidth, gap, numbers } = options;
  const outputLines: string[] = [];
  const divider = "─".repeat(Math.min(Math.max(leftWidth, rightWidth), 24));

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const leftWrapped = wrapSegmentLines(segment.left, leftWidth);
    const rightWrapped = wrapSegmentLines(segment.right, rightWidth);

    if (numbers) {
      outputLines.push(`[${formatSegmentLabel(segment)}]`);
    }

    if (leftWrapped.length > 0) {
      outputLines.push(...leftWrapped);
    } else {
      outputLines.push("—");
    }

    if (gap) {
      outputLines.push("");
    }

    if (rightWrapped.length > 0) {
      outputLines.push(...rightWrapped);
    } else {
      outputLines.push("—");
    }

    if (i < segments.length - 1) {
      outputLines.push("");
      if (gap) {
        outputLines.push(divider);
        outputLines.push("");
      }
    }
  }

  return outputLines;
}

/**
 * Renders aligned source/target segments into plain-text output lines in
 * either side-by-side column layout or interleaved stacked layout.
 *
 * Side-by-side pads the left column to `leftWidth`; the right side only wraps.
 * With `cjkPad`, a left side containing wide characters is padded with U+3000
 * so CJK and Latin rows line up. Interleaved ignores `separator` and `cjkPad`,
 * and separates segments with blank lines (plus a divider when `gap` is set).
 */
export function renderComparison(
  segments: readonly AlignedSegment[],
  options: FormatCompareOptions,
): string[] {
  if (segments.length === 0) return [];

  const leftWidth = options.leftWidth;
  const rightWidth = options.rightWidth;
  const separator = options.separator ?? DEFAULT_COMPARE_SEPARATOR;
  const gap = options.gap ?? false;
  const numbers = options.numbers ?? false;
  const cjkPad = options.cjkPad ?? false;
  const interleaved = options.interleaved ?? false;

  if (interleaved) {
    return renderInterleaved(segments, {
      leftWidth,
      rightWidth,
      gap,
      numbers,
    });
  }

  return renderSideBySide(segments, {
    leftWidth,
    rightWidth,
    separator,
    gap,
    numbers,
    cjkPad,
  });
}
