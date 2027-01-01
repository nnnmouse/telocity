import type {
  ColumnWidths,
  NormalizeDocumentOptions,
  NormalizedDocument,
} from "./types.ts";

import { extractText, isJsonl } from "../LLM/LLMIOutils.ts";
import { stripMarkdownFormatting } from "../LLM/LLMOutputStreamer.ts";
import { stripGarbageNewLines } from "../LLM/TextUtils.ts";

/**
 * Normalizes a plain-text or Telocity output JSONL document into display text.
 *
 * The pipeline runs `stripGarbageNewLines` twice: first with `stripEmpty:
 * false` (line endings and invisible characters only), then after optional
 * markdown stripping with `stripEmpty: true` to drop blank lines. `trimLines`
 * defaults to `false` here, unlike `loadNormalizedDocument`, so indentation
 * inside the returned text is preserved.
 */
export function normalizeReadableText(
  rawText: string,
  options: NormalizeDocumentOptions = {},
): string {
  const { stripMarkdown = true, trimLines = false } = options;

  let text = isJsonl(rawText) ? extractText(rawText) : rawText;

  text = stripGarbageNewLines(text, { stripEmpty: false });

  if (stripMarkdown) {
    text = stripMarkdownFormatting(text);
  }

  text = stripGarbageNewLines(text, { stripEmpty: true });

  if (trimLines) {
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join("\n");
  }

  return text;
}

/**
 * Loads and normalizes raw file content (plain text or output JSONL) into the
 * `lines` array used for comparison; `wasJsonl` reports whether extraction ran.
 *
 * Same pipeline as `normalizeReadableText`, but `trimLines` defaults to `true`
 * and the result is always line arrays: with `trimLines: false`, lines keep
 * their whitespace while whitespace-only lines are still filtered out.
 */
export function loadNormalizedDocument(
  rawText: string,
  options: NormalizeDocumentOptions = {},
): NormalizedDocument {
  const { stripMarkdown = true, trimLines = true } = options;
  const wasJsonl = isJsonl(rawText);

  let text = wasJsonl ? extractText(rawText) : rawText;

  text = stripGarbageNewLines(text, { stripEmpty: false });

  if (stripMarkdown) {
    text = stripMarkdownFormatting(text);
  }

  text = stripGarbageNewLines(text, { stripEmpty: true });

  const rawLines = text.length === 0 ? [] : text.split("\n");
  const lines = trimLines
    ? rawLines.map((line) => line.trim()).filter((line) => line.length > 0)
    : rawLines.filter((line) => line.trim().length > 0);

  return { lines, wasJsonl };
}

/**
 * Parses a width specification in `<N>` (symmetric) or `<left>:<right>` (asymmetric) form.
 * Returns `null` if invalid or if either width is not a positive integer.
 */
export function parseWidthSpec(spec: string): ColumnWidths | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;

  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const raw = parts[0]!;
    if (!/^\d+$/.test(raw)) return null;
    const width = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(width) || width <= 0) return null;
    return { left: width, right: width };
  }

  if (parts.length === 2) {
    const rawLeft = parts[0]!;
    const rawRight = parts[1]!;
    if (!/^\d+$/.test(rawLeft) || !/^\d+$/.test(rawRight)) return null;
    const left = Number.parseInt(rawLeft, 10);
    const right = Number.parseInt(rawRight, 10);
    if (
      !Number.isSafeInteger(left) ||
      !Number.isSafeInteger(right) ||
      left <= 0 ||
      right <= 0
    ) {
      return null;
    }
    return { left, right };
  }

  return null;
}
