import type { CommentSpan } from "./types.ts";

import { isHorizontalWhitespace } from "./scanner.ts";

interface PhysicalLine {
  readonly start: number;
  readonly contentEnd: number;
  readonly eolEnd: number;
  readonly eol: string;
}

/**
 * `multilineBlockCommentIsNewline` keeps surviving code on the physical lines
 * it occupied when a block comment spans lines; when false, those fragments
 * are merged into one line with a space. Newline-sensitive grammars need the
 * former to preserve statement separation (JS/TS ASI, Go semicolon insertion,
 * Kotlin/Swift/Scala line-based syntax); their scanners set it, and
 * `stripCommentsWithInfo` forwards it.
 */
export interface ReconstructOptions {
  readonly multilineBlockCommentIsNewline?: boolean;
}

function splitPhysicalLines(source: string): PhysicalLine[] {
  const lines: PhysicalLine[] = [];
  const len = source.length;
  let pos = 0;

  while (pos < len) {
    const start = pos;
    while (pos < len) {
      const ch = source[pos];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      pos++;
    }
    const contentEnd = pos;
    if (pos < len) {
      if (source[pos] === "\r" && source[pos + 1] === "\n") {
        pos += 2;
      } else {
        pos += 1;
      }
    }
    lines.push({
      start,
      contentEnd,
      eolEnd: pos,
      eol: source.slice(contentEnd, pos),
    });
  }

  return lines;
}

function isHorizontalWhitespaceOnly(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isHorizontalWhitespace(text[i]!)) {
      return false;
    }
  }
  return true;
}

function trimStartHorizontal(text: string): string {
  let i = 0;
  while (i < text.length && isHorizontalWhitespace(text[i]!)) {
    i++;
  }
  return i === 0 ? text : text.slice(i);
}

function trimEndHorizontal(text: string): string {
  let i = text.length;
  while (i > 0 && isHorizontalWhitespace(text[i - 1]!)) {
    i--;
  }
  return i === text.length ? text : text.slice(0, i);
}

/**
 * Joins non-comment fragments from a single line after removing comment spans
 * between them, preserving token separation and indentation while collapsing
 * duplicate spaces left around inline comments.
 */
function joinLineFragments(
  fragments: readonly string[],
  startsInsideComment: boolean,
): string {
  let out = fragments[0] ?? "";
  let hadPrecedingComment = startsInsideComment;

  for (let i = 1; i < fragments.length; i++) {
    const next = fragments[i]!;
    hadPrecedingComment = true;
    if (next.length === 0) {
      continue;
    }

    if (out.length === 0) {
      out = trimStartHorizontal(next);
      continue;
    }

    const prevCh = out[out.length - 1]!;
    const nextCh = next[0]!;

    if (!isHorizontalWhitespace(prevCh) && !isHorizontalWhitespace(nextCh)) {
      out += " " + next;
    } else if (
      isHorizontalWhitespace(prevCh) &&
      isHorizontalWhitespace(nextCh)
    ) {
      out += trimStartHorizontal(next);
    } else {
      out += next;
    }
  }

  if (startsInsideComment && fragments.length === 1 && out.length > 0) {
    out = trimStartHorizontal(out);
  }

  if (hadPrecedingComment) {
    out = trimEndHorizontal(out);
  }

  return out;
}

/**
 * Extracts the non-comment text fragments within a single line's content range
 * `[line.start, line.contentEnd)` given the sorted spans that overlap the line.
 */
function extractLineParts(
  source: string,
  line: PhysicalLine,
  overlappingSpans: readonly CommentSpan[],
): {
  fragments: string[];
  startsInsideComment: boolean;
  leadingIndent: string;
} {
  const fragments: string[] = [];
  let cursor = line.start;
  let startsInsideComment = false;
  let leadingIndent = "";

  for (let i = 0; i < overlappingSpans.length; i++) {
    const span = overlappingSpans[i]!;
    if (span.end <= line.start || span.start >= line.contentEnd) {
      continue;
    }

    const clampedStart = Math.max(span.start, line.start);
    const clampedEnd = Math.min(span.end, line.contentEnd);

    if (fragments.length === 0 && span.start < line.start) {
      startsInsideComment = true;
    }

    const before = source.slice(cursor, clampedStart);
    if (fragments.length === 0 && isHorizontalWhitespaceOnly(before)) {
      leadingIndent = before;
    }
    fragments.push(before);
    cursor = Math.max(cursor, clampedEnd);
  }

  fragments.push(source.slice(cursor, line.contentEnd));
  return { fragments, startsInsideComment, leadingIndent };
}

/**
 * Removes sorted, non-overlapping comment spans from `source` safely while
 * preserving original line endings, blank lines that did not contain comments,
 * indentation, token separation, and ASI line-break semantics where required.
 */
export function removeCommentSpans(
  source: string,
  spans: readonly CommentSpan[],
  options: ReconstructOptions = {},
): string {
  if (spans.length === 0 || source.length === 0) {
    return source;
  }

  const multilineBlockCommentIsNewline =
    options.multilineBlockCommentIsNewline ?? false;
  const lines = splitPhysicalLines(source);
  const output: string[] = [];

  let lineIdx = 0;
  let spanStartIdx = 0;

  while (lineIdx < lines.length) {
    const firstLine = lines[lineIdx]!;

    // Advance past spans that ended completely before this line
    while (
      spanStartIdx < spans.length &&
      spans[spanStartIdx]!.end <= firstLine.start
    ) {
      spanStartIdx++;
    }

    // Fast path: line has no overlapping spans
    if (
      spanStartIdx >= spans.length ||
      spans[spanStartIdx]!.start >= firstLine.eolEnd
    ) {
      output.push(source.slice(firstLine.start, firstLine.eolEnd));
      lineIdx++;
      continue;
    }

    // Expand group across lines linked by any multi-line comment span
    let groupEndLine = lineIdx;
    let groupSpanEndIdx = spanStartIdx;

    while (true) {
      const currentLine = lines[groupEndLine]!;
      let extendsPastLine = false;

      while (
        groupSpanEndIdx < spans.length &&
        spans[groupSpanEndIdx]!.start < currentLine.eolEnd
      ) {
        if (spans[groupSpanEndIdx]!.end > currentLine.contentEnd) {
          extendsPastLine = true;
        }
        groupSpanEndIdx++;
      }

      // Also check any earlier span in this group still extending past currentLine
      if (!extendsPastLine) {
        for (let s = spanStartIdx; s < groupSpanEndIdx; s++) {
          if (spans[s]!.end > currentLine.contentEnd) {
            extendsPastLine = true;
            break;
          }
        }
      }

      if (extendsPastLine && groupEndLine + 1 < lines.length) {
        groupEndLine++;
      } else {
        break;
      }
    }

    const groupSpans = spans.slice(spanStartIdx, groupSpanEndIdx);

    if (groupEndLine === lineIdx) {
      // Single-line group with 1+ comments
      const { fragments, startsInsideComment } = extractLineParts(
        source,
        firstLine,
        groupSpans,
      );
      const hasCode = fragments.some((f) => !isHorizontalWhitespaceOnly(f));
      if (hasCode) {
        const rebuilt = joinLineFragments(fragments, startsInsideComment);
        output.push(rebuilt, firstLine.eol);
      }
    } else {
      // Multi-line group linked by multi-line comment(s)
      const keptLines: Array<{
        text: string;
        eol: string;
        lineIndex: number;
      }> = [];
      let firstLineIndent = "";

      for (let li = lineIdx; li <= groupEndLine; li++) {
        const line = lines[li]!;
        const { fragments, startsInsideComment, leadingIndent } =
          extractLineParts(source, line, groupSpans);

        if (li === lineIdx) {
          firstLineIndent = leadingIndent;
        }

        const hasCode = fragments.some((f) => !isHorizontalWhitespaceOnly(f));
        if (hasCode) {
          const rebuilt = joinLineFragments(fragments, startsInsideComment);
          keptLines.push({ text: rebuilt, eol: line.eol, lineIndex: li });
        }
      }

      const finalEol = lines[groupEndLine]!.eol;

      if (keptLines.length === 1) {
        const only = keptLines[0]!;
        if (only.lineIndex > lineIdx && firstLineIndent.length > 0) {
          output.push(
            firstLineIndent,
            trimStartHorizontal(only.text),
            finalEol,
          );
        } else {
          output.push(only.text, finalEol);
        }
      } else if (keptLines.length > 1) {
        if (multilineBlockCommentIsNewline) {
          for (let k = 0; k < keptLines.length; k++) {
            const entry = keptLines[k]!;
            const isLast = k === keptLines.length - 1;
            const eol = isLast ? finalEol : entry.eol || "\n";
            output.push(entry.text, eol);
          }
        } else {
          let merged = keptLines[0]!.text;
          for (let k = 1; k < keptLines.length; k++) {
            const nextText = trimStartHorizontal(keptLines[k]!.text);
            if (nextText.length === 0) continue;
            if (merged.length === 0) {
              merged = nextText;
            } else {
              merged = trimEndHorizontal(merged) + " " + nextText;
            }
          }
          output.push(merged, finalEol);
        }
      }
    }

    lineIdx = groupEndLine + 1;
  }

  return output.join("");
}
