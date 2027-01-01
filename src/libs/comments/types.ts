export type CommentLanguage =
  | "c"
  | "cpp"
  | "java"
  | "csharp"
  | "javascript"
  | "typescript"
  | "jsx"
  | "tsx"
  | "rust"
  | "python"
  | "ruby"
  | "bash"
  | "powershell"
  | "scheme"
  | "lisp"
  | "elisp"
  | "clojure"
  | "zig"
  | "go"
  | "kotlin"
  | "swift"
  | "scala"
  | "lua"
  | "sql"
  | "toml"
  | "css"
  | "jsonc";

/**
 * Half-open span in the scanned source, `[start, end)` in UTF-16 code units
 * (plain string indices), so it can index the source directly.
 *
 * A `line` span starts at the marker and ends at the end of its last line,
 * excluding the line ending - C/C++ backslash continuations are the exception,
 * as they splice further lines into one span. A `block` span starts at the
 * opening marker and ends after the closing marker. Scanners emit spans in
 * ascending, non-overlapping order, which `removeCommentSpans` relies on.
 */
export interface CommentSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: "line" | "block";
}

export interface CommentStripOptions {
  /**
   * Explicit language name, alias, or file extension (e.g. "ts", "python", ".rs", "c++").
   * Takes precedence over `filePath` and shebang detection. An unrecognized
   * value is not retried against them: no scanner is resolved and the strip
   * silently becomes a no-op.
   */
  language?: string;
  /**
   * Source file path used for extension/filename-based language detection.
   */
  filePath?: string;
}

/**
 * Outcome of one strip pass.
 *
 * `language` is null when no supported scanner was resolved; `text` is then
 * the input untouched, and callers should tell the user instead of reporting
 * a strip. A resolved language with `strippedCount` 0 only means there was
 * nothing to remove; the count is spans, not lines.
 */
export interface CommentStripResult {
  readonly text: string;
  readonly language: CommentLanguage | null;
  readonly strippedCount: number;
}

export interface LanguageScanner {
  /**
   * Whether a multi-line block comment containing a line terminator acts as a
   * line terminator for statement separation (e.g. JS/TS ASI).
   */
  readonly multilineBlockCommentIsNewline: boolean;
  scan(source: string): CommentSpan[];
}
