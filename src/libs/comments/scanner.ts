import type { CommentSpan } from "./types.ts";

export class SourceCursor {
  public readonly source: string;
  public readonly length: number;
  public pos: number;

  constructor(source: string, start = 0) {
    this.source = source;
    this.length = source.length;
    this.pos = start;
  }

  public get eof(): boolean {
    return this.pos >= this.length;
  }

  public peek(offset = 0): string {
    const idx = this.pos + offset;
    if (idx < 0 || idx >= this.length) return "";
    return this.source[idx] ?? "";
  }

  public peekCode(offset = 0): number {
    const idx = this.pos + offset;
    if (idx < 0 || idx >= this.length) return -1;
    return this.source.charCodeAt(idx);
  }

  public startsWith(literal: string): boolean {
    return this.source.startsWith(literal, this.pos);
  }

  public advance(count = 1): void {
    this.pos = Math.min(this.length, this.pos + count);
  }

  public isLineStart(): boolean {
    if (this.pos === 0) return true;
    const prev = this.source[this.pos - 1];
    return prev === "\n" || prev === "\r";
  }

  /**
   * Skips a line-1 shebang (`#!...`) if present at index 0.
   * Returns true if a shebang was consumed.
   */
  public skipShebang(): boolean {
    if (this.pos !== 0 || !this.startsWith("#!")) {
      return false;
    }
    this.skipToLineEnd();
    return true;
  }

  /**
   * Advances to the end of the current line (stopping BEFORE `\r` or `\n` or at EOF).
   */
  public skipToLineEnd(): void {
    while (this.pos < this.length) {
      const ch = this.source[this.pos];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      this.pos++;
    }
  }

  /**
   * Advances past a single line ending (`\r\n`, `\n`, or `\r`) if present.
   */
  public skipLineEnding(): boolean {
    if (this.pos >= this.length) return false;
    const ch = this.source[this.pos];
    if (ch === "\r") {
      this.pos++;
      if (this.pos < this.length && this.source[this.pos] === "\n") {
        this.pos++;
      }
      return true;
    }
    if (ch === "\n") {
      this.pos++;
      return true;
    }
    return false;
  }

  /**
   * Scans a line comment starting at `this.pos` (including its opening marker)
   * up to (but not including) the line ending.
   * When `allowBackslashContinuation` is true (ISO C/C++ translation phase 2),
   * a trailing `\` immediately before `\r?\n` splices the next line into the comment.
   */
  public scanLineComment(
    markerLength: number,
    allowBackslashContinuation = false,
  ): CommentSpan {
    const start = this.pos;
    this.pos += markerLength;

    while (this.pos < this.length) {
      this.skipToLineEnd();
      if (allowBackslashContinuation && this.pos > start + markerLength) {
        if (this.source[this.pos - 1] === "\\" && this.skipLineEnding()) {
          continue;
        }
      }
      break;
    }

    return { start, end: this.pos, kind: "line" };
  }

  /**
   * Scans a non-nesting block comment starting at `this.pos` with `open` and `close`.
   * Fail-safe: returns `null` if the block comment is unterminated before EOF.
   */
  public scanBlockComment(open: string, close: string): CommentSpan | null {
    const start = this.pos;
    this.pos += open.length;

    const closeIdx = this.source.indexOf(close, this.pos);
    if (closeIdx === -1) {
      this.pos = this.length;
      return null;
    }

    this.pos = closeIdx + close.length;
    return { start, end: this.pos, kind: "block" };
  }

  /**
   * Scans a nesting block comment (e.g. Rust/Kotlin/Swift/Scala slash-star blocks,
   * Scheme/Common Lisp `#| ... |#`).
   * Fail-safe: returns `null` if unclosed before EOF.
   */
  public scanNestedBlockComment(
    open: string,
    close: string,
  ): CommentSpan | null {
    const start = this.pos;
    this.pos += open.length;
    let depth = 1;

    while (this.pos < this.length && depth > 0) {
      if (this.startsWith(open)) {
        depth++;
        this.pos += open.length;
      } else if (this.startsWith(close)) {
        depth--;
        this.pos += close.length;
      } else {
        this.pos++;
      }
    }

    if (depth !== 0) {
      return null;
    }

    return { start, end: this.pos, kind: "block" };
  }

  /**
   * Scans a quoted string starting at `this.pos` (the opening quote).
   */
  public scanQuotedString(
    quote: string,
    options: {
      escapeChar?: string;
      doubledQuoteEscape?: boolean;
      allowMultiline?: boolean;
    } = {},
  ): void {
    const {
      escapeChar = "\\",
      doubledQuoteEscape = false,
      allowMultiline = false,
    } = options;

    this.pos += quote.length;

    while (this.pos < this.length) {
      if (escapeChar && this.startsWith(escapeChar)) {
        this.pos += escapeChar.length;
        if (this.pos < this.length) {
          if (
            this.source[this.pos] === "\r" &&
            this.source[this.pos + 1] === "\n"
          ) {
            this.pos += 2;
          } else {
            this.pos++;
          }
        }
        continue;
      }

      if (this.startsWith(quote)) {
        this.pos += quote.length;
        if (doubledQuoteEscape && this.startsWith(quote)) {
          this.pos += quote.length;
          continue;
        }
        return;
      }

      const ch = this.source[this.pos];
      if (!allowMultiline && (ch === "\n" || ch === "\r")) {
        return;
      }

      this.pos++;
    }
  }
}

export function isAsciiIdentStart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

export function isAsciiIdentPart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

export function isAsciiWordStart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  );
}

export function isAsciiWordPart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

export function isAsciiAlpha(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isAsciiDigit(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

export function isHexDigit(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

export function isHorizontalWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

export function isLineBreakChar(ch: string): boolean {
  return ch === "\n" || ch === "\r";
}
