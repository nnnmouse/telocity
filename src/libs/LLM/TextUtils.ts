import { x } from "../core/context.ts";

/**
 * Splits text into chunks of `chunkSize` lines (not bytes). Joining the result
 * with "\n" reproduces the input exactly, including a trailing empty line.
 * `chunkSize` must be at least 1; zero is not defended against and throws a
 * `RangeError` while building the array.
 */
export function segmentText(text: string, chunkSize: number): string[] {
  const lines = text.split("\n");
  return Array.from({ length: Math.ceil(lines.length / chunkSize) }, (_, i) => {
    const start = i * chunkSize;
    const end = start + chunkSize;
    return lines.slice(start, end).join("\n");
  });
}

/**
 * Splits text at pattern matches: text before the first match is its own
 * chunk, and every later chunk begins at a match start. Joining the result
 * with "" reproduces the input. `g` and `m` are forced on a copy of the
 * pattern, and a zero-length match advances the regex cursor instead of
 * looping forever.
 */
export function segmentTextByPattern(text: string, pattern: RegExp): string[] {
  // Automatically enforce global (g) and multiline (m) flags for line-based boundary matches
  let flags = pattern.flags;
  if (!flags.includes("g")) flags += "g";
  if (!flags.includes("m")) flags += "m";

  const re = new RegExp(pattern.source, flags);

  const chunks: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      chunks.push(text.substring(lastIndex, match.index));
    }
    lastIndex = match.index;

    if (match[0].length === 0) {
      re.lastIndex++;
    }
  }

  if (lastIndex < text.length) {
    chunks.push(text.substring(lastIndex));
  }

  return chunks;
}

/**
 * Average length of non-blank lines in grapheme clusters, so combining marks
 * and wide characters count as one. Used by the `avg` command.
 */
export function calcAvgLineLength(text: string): number {
  const lines = text.split("\n").filter((line) => line.trim() !== "");

  if (!lines.length) return 0;
  const segmenter = x.a.segmenter;
  const totalGraphemes = lines.reduce((sum, line) => {
    const graphemeCount = [...segmenter.segment(line)].length;
    return sum + graphemeCount;
  }, 0);
  return Math.round(totalGraphemes / lines.length);
}

/** Same as `calcAvgLineLength`, but measures UTF-8 bytes instead. */
export function calcAvgLineLengthBytes(text: string): number {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (!lines.length) return 0;
  const totalUTF8Bytes = lines.reduce((sum, line) => {
    const byteLength = Buffer.byteLength(line, "utf8");
    return sum + byteLength;
  }, 0);
  return Math.round(totalUTF8Bytes / lines.length);
}

/**
 * The canonical text normalizer: joins string arrays with "\n", converts all
 * line endings to LF, and removes Unicode layout separators, zero-width/BiDi
 * formatting, BOM, and non-essential C0 controls (tab and newline are kept).
 * Persisted and replayed output is expected to be already normalized by this
 * function.
 *
 * `stripEmpty` drops blank/whitespace-only lines outright; `markdownBrainRot`
 * implies it and then expands every surviving newline run to exactly one blank
 * line. The "stripEmpty wins when both are set" rule lives in the callers
 * (`LLM.infer`, `TerminalStreamer`), not here.
 */
export function stripGarbageNewLines(
  text: string | string[],
  options: { stripEmpty?: boolean; markdownBrainRot?: boolean } = {},
): string {
  const { stripEmpty = false, markdownBrainRot = false } = options;
  const shouldStripEmpty = stripEmpty || markdownBrainRot;

  // Normalize type
  let flatText = Array.isArray(text) ? text.join("\n") : text;

  if (typeof flatText !== "string") {
    throw new TypeError("Input must be a string or an array of strings.");
  }

  // Perform global sanitization over the entire text block at once
  flatText = flatText
    .replace(/\r\n|\r/g, "\n") // Normalize all line endings to LF

    // Strip Unicode layout separators, zero-width/BiDi formatting, BOM, and non-essential ASCII controls
    .replace(
      // oxlint-disable-next-line no-control-regex
      /[\u2028\u2029\u200B\u200E\u200F\uFEFF\u202A-\u202E\u2060-\u206F\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g,
      "",
    );

  // Conditional empty-line stripping
  if (shouldStripEmpty) {
    // Matches any sequence of blank lines (possibly containing spaces/tabs) bounded by newlines
    flatText = flatText
      .replace(/^[ \t]*\n/gm, "") // Remove empty lines at start or middle
      .replace(/\n[ \t]*$/g, ""); // Remove trailing empty lines
  }

  // Double newline expansion
  if (markdownBrainRot) {
    return flatText.replace(/\n+/g, "\n\n");
  }

  return flatText;
}
