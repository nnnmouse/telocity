import type { CommentSpan, LanguageScanner } from "../types.ts";

import {
  SourceCursor,
  isAsciiAlpha,
  isAsciiIdentPart,
  isAsciiWordPart,
  isAsciiWordStart,
  isHorizontalWhitespace,
  isLineBreakChar,
} from "../scanner.ts";

// ============================================================================
// Scheme / Common Lisp / Emacs Lisp / Clojure
// ============================================================================

const LISP_TOKEN_DELIMITERS = new Set([
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "'",
  "`",
  ",",
  "@",
  "~",
  "^",
  "#",
]);

function isAtLispTokenStart(cursor: SourceCursor): boolean {
  if (cursor.pos === 0) return true;
  const prev = cursor.source[cursor.pos - 1]!;
  return (
    isHorizontalWhitespace(prev) ||
    isLineBreakChar(prev) ||
    LISP_TOKEN_DELIMITERS.has(prev)
  );
}

function scanLispFamily(
  source: string,
  options: {
    nestedHashPipeBlocks: boolean;
    pipeSymbols: boolean;
    hashBackslashChars: boolean;
    commonLispSingleEscape: boolean;
    elispQuestionChars: boolean;
    clojureBackslashChars: boolean;
    clojureRegexLiterals: boolean;
  },
): CommentSpan[] {
  const cursor = new SourceCursor(source);
  cursor.skipShebang();
  const spans: CommentSpan[] = [];

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === ";") {
      spans.push(cursor.scanLineComment(1));
      continue;
    }

    if (ch === '"') {
      cursor.scanQuotedString('"', { escapeChar: "\\", allowMultiline: true });
      continue;
    }

    if (options.pipeSymbols && ch === "|") {
      cursor.scanQuotedString("|", { escapeChar: "\\", allowMultiline: true });
      continue;
    }

    if (ch === "#") {
      const next = cursor.peek(1);
      if (options.nestedHashPipeBlocks && next === "|") {
        const span = cursor.scanNestedBlockComment("#|", "|#");
        if (span) spans.push(span);
        continue;
      }
      if (options.hashBackslashChars && next === "\\") {
        // Scheme / Common Lisp character literal: #\; #\" #\| #\\ #\space
        cursor.advance(2);
        if (!cursor.eof) {
          cursor.pos++;
          while (!cursor.eof && isAsciiAlpha(cursor.peek())) {
            cursor.pos++;
          }
        }
        continue;
      }
      if (options.clojureRegexLiterals && next === '"') {
        cursor.pos++; // skip '#'
        cursor.scanQuotedString('"', {
          escapeChar: "\\",
          allowMultiline: true,
        });
        continue;
      }
      cursor.pos++;
      continue;
    }

    if (options.commonLispSingleEscape && ch === "\\") {
      // Common Lisp single escape in symbols (e.g. foo\;bar, \")
      cursor.advance(2);
      continue;
    }

    if (
      options.clojureBackslashChars &&
      ch === "\\" &&
      isAtLispTokenStart(cursor)
    ) {
      // Clojure character literal: \; \" \\ \newline \u003B
      cursor.pos++;
      if (!cursor.eof) {
        cursor.pos++;
        while (!cursor.eof && isAsciiIdentPart(cursor.peek())) {
          cursor.pos++;
        }
      }
      continue;
    }

    if (
      options.elispQuestionChars &&
      ch === "?" &&
      isAtLispTokenStart(cursor)
    ) {
      // Emacs Lisp character literal: ?; ?" ?\; ?\" ?\\ ?\C-x
      const next = cursor.peek(1);
      if (next && !isHorizontalWhitespace(next) && !isLineBreakChar(next)) {
        cursor.pos++;
        if (next === "\\") {
          cursor.pos++;
          // Handle modifier prefixes like \C-, \M-, \S-
          while (
            !cursor.eof &&
            isAsciiAlpha(cursor.peek()) &&
            cursor.peek(1) === "-"
          ) {
            cursor.advance(2);
          }
          if (!cursor.eof) {
            cursor.pos++;
          }
        } else {
          cursor.pos++;
        }
        continue;
      }
    }

    cursor.pos++;
  }

  return spans;
}

export const schemeScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    return scanLispFamily(source, {
      nestedHashPipeBlocks: true,
      pipeSymbols: true,
      hashBackslashChars: true,
      commonLispSingleEscape: false,
      elispQuestionChars: false,
      clojureBackslashChars: false,
      clojureRegexLiterals: false,
    });
  },
};

export const lispScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    return scanLispFamily(source, {
      nestedHashPipeBlocks: true,
      pipeSymbols: true,
      hashBackslashChars: true,
      commonLispSingleEscape: true,
      elispQuestionChars: false,
      clojureBackslashChars: false,
      clojureRegexLiterals: false,
    });
  },
};

export const elispScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    return scanLispFamily(source, {
      nestedHashPipeBlocks: false,
      pipeSymbols: false,
      hashBackslashChars: false,
      commonLispSingleEscape: false,
      elispQuestionChars: true,
      clojureBackslashChars: false,
      clojureRegexLiterals: false,
    });
  },
};

export const clojureScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    return scanLispFamily(source, {
      nestedHashPipeBlocks: false,
      pipeSymbols: false,
      hashBackslashChars: false,
      commonLispSingleEscape: false,
      elispQuestionChars: false,
      clojureBackslashChars: true,
      clojureRegexLiterals: true,
    });
  },
};

// ============================================================================
// Lua
// ============================================================================

function matchLuaLongBracketOpen(
  source: string,
  pos: number,
): { eqCount: number; endPos: number } | null {
  if (source[pos] !== "[") return null;
  let p = pos + 1;
  while (p < source.length && source[p] === "=") {
    p++;
  }
  if (source[p] !== "[") return null;
  return { eqCount: p - (pos + 1), endPos: p + 1 };
}

export const luaScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "-" && cursor.peek(1) === "-") {
        const longOpen = matchLuaLongBracketOpen(source, cursor.pos + 2);
        if (longOpen) {
          const start = cursor.pos;
          const closer = "]" + "=".repeat(longOpen.eqCount) + "]";
          const closeIdx = source.indexOf(closer, longOpen.endPos);
          if (closeIdx === -1) {
            // Fail-safe: unterminated long comment is not stripped
            cursor.pos = cursor.length;
          } else {
            cursor.pos = closeIdx + closer.length;
            spans.push({ start, end: cursor.pos, kind: "block" });
          }
        } else {
          spans.push(cursor.scanLineComment(2));
        }
        continue;
      }

      if (ch === "[") {
        const longOpen = matchLuaLongBracketOpen(source, cursor.pos);
        if (longOpen) {
          const closer = "]" + "=".repeat(longOpen.eqCount) + "]";
          const closeIdx = source.indexOf(closer, longOpen.endPos);
          cursor.pos =
            closeIdx === -1 ? cursor.length : closeIdx + closer.length;
          continue;
        }
      }

      if (ch === '"') {
        cursor.scanQuotedString('"', { escapeChar: "\\" });
        continue;
      }

      if (ch === "'") {
        cursor.scanQuotedString("'", { escapeChar: "\\" });
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};

// ============================================================================
// SQL
// ============================================================================

function tryScanSqlDollarString(cursor: SourceCursor): boolean {
  if (cursor.peek() !== "$") return false;
  let p = cursor.pos + 1;
  if (p < cursor.length && cursor.source[p] !== "$") {
    if (!isAsciiWordStart(cursor.source[p]!)) {
      return false;
    }
    p++;
    while (p < cursor.length && isAsciiWordPart(cursor.source[p]!)) {
      p++;
    }
  }
  if (p >= cursor.length || cursor.source[p] !== "$") {
    return false;
  }

  const tag = cursor.source.slice(cursor.pos, p + 1);
  const closeIdx = cursor.source.indexOf(tag, p + 1);
  cursor.pos = closeIdx === -1 ? cursor.length : closeIdx + tag.length;
  return true;
}

export const sqlScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "-" && cursor.peek(1) === "-") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanNestedBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (
        (ch === "E" || ch === "e") &&
        cursor.peek(1) === "'" &&
        (cursor.pos === 0 || !isAsciiIdentPart(cursor.source[cursor.pos - 1]!))
      ) {
        // PostgreSQL escape string E'...'
        cursor.pos++;
        cursor.scanQuotedString("'", {
          escapeChar: "\\",
          doubledQuoteEscape: true,
          allowMultiline: true,
        });
        continue;
      }
      if (ch === "'") {
        cursor.scanQuotedString("'", {
          escapeChar: "",
          doubledQuoteEscape: true,
          allowMultiline: true,
        });
        continue;
      }
      if (ch === '"') {
        cursor.scanQuotedString('"', {
          escapeChar: "",
          doubledQuoteEscape: true,
          allowMultiline: true,
        });
        continue;
      }
      if (ch === "`") {
        cursor.scanQuotedString("`", {
          escapeChar: "",
          doubledQuoteEscape: true,
          allowMultiline: false,
        });
        continue;
      }
      if (ch === "$" && tryScanSqlDollarString(cursor)) {
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};
