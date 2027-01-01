export interface NormalizedDocument {
  readonly lines: string[];
  readonly wasJsonl: boolean;
}

export interface NormalizeDocumentOptions {
  /**
   * Strip markdown syntax (headings, bold/italics, links, blockquotes, lists, tables).
   * Defaults to `true`.
   */
  readonly stripMarkdown?: boolean;
  /**
   * Trim leading/trailing whitespace on every line and drop blank lines.
   * Defaults to `true` in `loadNormalizedDocument` and `false` in
   * `normalizeReadableText`; when disabled, lines keep their original
   * whitespace but whitespace-only lines are still dropped by the cleanup.
   */
  readonly trimLines?: boolean;
}

export interface ColumnWidths {
  readonly left: number;
  readonly right: number;
}

/**
 * A paired segment of source (`left`) and target (`right`) lines, carrying
 * 1-based inclusive line ranges (`[start, end]`) for each side, or `null`
 * when a side is empty (0-line insertion/deletion).
 */
export interface AlignedSegment {
  readonly left: readonly string[];
  readonly right: readonly string[];
  readonly leftRange: readonly [number, number] | null;
  readonly rightRange: readonly [number, number] | null;
}

/**
 * Layout for `renderComparison`: side-by-side columns by default, or stacked
 * left/right blocks with `interleaved`.
 *
 * `leftWidth`/`rightWidth` are each side's wrap width. `separator` (default
 * `DEFAULT_COMPARE_SEPARATOR`) only applies side-by-side; `numbers` labels
 * segments in both layouts (a gutter column, or `[range]` when interleaved).
 * `gap` inserts a blank line between segments, plus a divider when interleaved.
 */
export interface FormatCompareOptions {
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly separator?: string;
  readonly gap?: boolean;
  readonly numbers?: boolean;
  /**
   * Pad the left column with U+3000 ideographic spaces when any left-side line
   * contains a wide character, so CJK and Latin rows align. Left column only;
   * ignored when `interleaved` is set.
   */
  readonly cjkPad?: boolean;
  /**
   * Stack each segment's left block above its right block instead of using
   * columns. `separator` and `cjkPad` are ignored in this mode.
   */
  readonly interleaved?: boolean;
}
