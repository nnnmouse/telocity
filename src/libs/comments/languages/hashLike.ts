import type { CommentSpan, LanguageScanner } from "../types.ts";

import {
  SourceCursor,
  isAsciiAlpha,
  isAsciiDigit,
  isAsciiIdentPart,
  isAsciiIdentStart,
  isAsciiWordPart,
  isAsciiWordStart,
  isHorizontalWhitespace,
  isLineBreakChar,
} from "../scanner.ts";

// ============================================================================
// Python
// ============================================================================

const PYTHON_STRING_PREFIXES = new Set([
  "r",
  "u",
  "b",
  "f",
  "t",
  "rb",
  "br",
  "rf",
  "fr",
  "rt",
  "tr",
]);

function scanPythonFStringExpr(cursor: SourceCursor): void {
  // Cursor is immediately after '{' inside a Python f-string / t-string.
  // Balances nested braces/parens/brackets/strings and protects format specs like `{x:#x}`.
  let braceDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (!cursor.eof && braceDepth > 0) {
    const ch = cursor.peek();

    if (tryScanPythonString(cursor)) {
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      cursor.pos++;
    } else if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      cursor.pos++;
    } else if (ch === "[") {
      bracketDepth++;
      cursor.pos++;
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth--;
      cursor.pos++;
    } else if (ch === "{") {
      braceDepth++;
      cursor.pos++;
    } else if (ch === "}") {
      braceDepth--;
      cursor.pos++;
    } else if (
      ch === ":" &&
      braceDepth === 1 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      // Format specifier (e.g. `:#x` or `:{width}x`): consume verbatim until matching '}'
      cursor.pos++;
      let specDepth = 0;
      while (!cursor.eof) {
        const sc = cursor.peek();
        if (sc === "{") {
          specDepth++;
          cursor.pos++;
        } else if (sc === "}") {
          if (specDepth === 0) {
            braceDepth--;
            cursor.pos++;
            break;
          }
          specDepth--;
          cursor.pos++;
        } else {
          cursor.pos++;
        }
      }
    } else {
      cursor.pos++;
    }
  }
}

function scanPythonStringBody(
  cursor: SourceCursor,
  quote: string,
  isFormat: boolean,
): void {
  const isTriple = quote.length === 3;
  cursor.advance(quote.length);

  while (!cursor.eof) {
    const ch = cursor.peek();

    // In Python, '\' escapes the following character even in raw strings (e.g. r"\" stays open, r"\\" closes).
    if (ch === "\\") {
      cursor.pos++;
      if (!cursor.eof) {
        if (cursor.peek() === "\r" && cursor.peek(1) === "\n") {
          cursor.advance(2);
        } else {
          cursor.pos++;
        }
      }
      continue;
    }

    if (cursor.startsWith(quote)) {
      cursor.advance(quote.length);
      return;
    }

    if (isFormat && ch === "{") {
      if (cursor.peek(1) === "{") {
        cursor.advance(2);
        continue;
      }
      cursor.pos++;
      scanPythonFStringExpr(cursor);
      continue;
    }

    if (isFormat && ch === "}" && cursor.peek(1) === "}") {
      cursor.advance(2);
      continue;
    }

    if (!isTriple && isLineBreakChar(ch)) {
      return;
    }

    cursor.pos++;
  }
}

function tryScanPythonString(cursor: SourceCursor): boolean {
  const start = cursor.pos;
  const ch = cursor.peek();

  if (ch === '"' || ch === "'") {
    const triple = ch.repeat(3);
    const quote = cursor.startsWith(triple) ? triple : ch;
    scanPythonStringBody(cursor, quote, false);
    return true;
  }

  if (
    isAsciiAlpha(ch) &&
    (start === 0 || !isAsciiIdentPart(cursor.source[start - 1]!))
  ) {
    // Check 1-char or 2-char string prefix immediately followed by quote
    for (const prefixLen of [2, 1]) {
      const qPos = start + prefixLen;
      if (qPos >= cursor.length) continue;
      const qCh = cursor.source[qPos];
      if (qCh !== '"' && qCh !== "'") continue;
      const prefix = cursor.source.slice(start, qPos).toLowerCase();
      if (!PYTHON_STRING_PREFIXES.has(prefix)) continue;

      cursor.pos = qPos;
      const triple = qCh.repeat(3);
      const quote = cursor.startsWith(triple) ? triple : qCh;
      const isFormat = prefix.includes("f") || prefix.includes("t");
      scanPythonStringBody(cursor, quote, isFormat);
      return true;
    }
  }

  return false;
}

export const pythonScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "#") {
        spans.push(cursor.scanLineComment(1));
        continue;
      }
      if (tryScanPythonString(cursor)) {
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};

// ============================================================================
// Ruby
// ============================================================================

interface RubyHeredoc {
  readonly delimiter: string;
  readonly allowIndent: boolean;
}

const RUBY_REGEX_PRECEDING_KEYWORDS = new Set([
  "and",
  "or",
  "not",
  "if",
  "unless",
  "while",
  "until",
  "when",
  "case",
  "in",
  "then",
  "else",
  "elsif",
  "do",
  "return",
  "yield",
  "begin",
  "rescue",
  "ensure",
]);

const RUBY_PAIRED_DELIMITERS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};

const RUBY_SPECIAL_GLOBALS = new Set([
  '"',
  "'",
  "`",
  "#",
  "/",
  "\\",
  "?",
  "!",
  "$",
  "~",
  "&",
  "+",
  "=",
  ";",
  ",",
  ".",
  "<",
  ">",
  ":",
  "*",
  "@",
]);

function isRubyPrevValueChar(ch: string): boolean {
  return (
    isAsciiIdentPart(ch) ||
    ch === ")" ||
    ch === "]" ||
    ch === "}" ||
    ch === "?" ||
    ch === "!"
  );
}

function tryScanRubyBeginEndBlock(cursor: SourceCursor): CommentSpan | null {
  if (!cursor.isLineStart() || !cursor.startsWith("=begin")) {
    return null;
  }
  const afterBegin = cursor.peek(6);
  if (
    afterBegin !== "" &&
    !isHorizontalWhitespace(afterBegin) &&
    !isLineBreakChar(afterBegin)
  ) {
    return null;
  }

  const start = cursor.pos;
  cursor.skipToLineEnd();
  cursor.skipLineEnding();

  while (!cursor.eof) {
    if (cursor.startsWith("=end")) {
      const afterEnd = cursor.peek(4);
      if (
        afterEnd === "" ||
        isHorizontalWhitespace(afterEnd) ||
        isLineBreakChar(afterEnd)
      ) {
        cursor.skipToLineEnd();
        return { start, end: cursor.pos, kind: "block" };
      }
    }
    cursor.skipToLineEnd();
    cursor.skipLineEnding();
  }

  // Fail-safe: unterminated =begin block is not stripped
  return null;
}

function tryQueueRubyHeredoc(
  cursor: SourceCursor,
  pending: RubyHeredoc[],
): boolean {
  if (!cursor.startsWith("<<")) return false;
  if (cursor.pos > 0 && isRubyPrevValueChar(cursor.source[cursor.pos - 1]!)) {
    return false;
  }

  let p = cursor.pos + 2;
  let allowIndent = false;
  if (cursor.source[p] === "-" || cursor.source[p] === "~") {
    allowIndent = true;
    p++;
  }

  const q = cursor.source[p];
  if (q === "'" || q === '"' || q === "`") {
    p++;
    const delimStart = p;
    while (p < cursor.length) {
      const c = cursor.source[p]!;
      if (c === q) {
        const delimiter = cursor.source.slice(delimStart, p);
        if (delimiter.length > 0) {
          pending.push({ delimiter, allowIndent });
          cursor.pos = p + 1;
          return true;
        }
        return false;
      }
      if (isLineBreakChar(c)) return false;
      p++;
    }
    return false;
  }

  if (p < cursor.length && isAsciiWordStart(cursor.source[p]!)) {
    const delimStart = p;
    p++;
    while (p < cursor.length && isAsciiWordPart(cursor.source[p]!)) {
      p++;
    }
    const delimiter = cursor.source.slice(delimStart, p);
    pending.push({ delimiter, allowIndent });
    cursor.pos = p;
    return true;
  }

  return false;
}

function consumeRubyHeredocs(
  cursor: SourceCursor,
  pending: RubyHeredoc[],
): void {
  while (pending.length > 0 && !cursor.eof) {
    const doc = pending.shift()!;
    while (!cursor.eof) {
      const lineStart = cursor.pos;
      cursor.skipToLineEnd();
      const line = cursor.source.slice(lineStart, cursor.pos);
      cursor.skipLineEnding();
      const candidate = doc.allowIndent ? line.trimStart() : line;
      if (candidate === doc.delimiter) {
        break;
      }
    }
  }
}

function scanRubyInterpolatedString(
  cursor: SourceCursor,
  spans: CommentSpan[],
  closeDelim: string,
  openDelim: string | null,
  interpolate: boolean,
): void {
  let depth = 1;

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }

    if (interpolate && ch === "#" && cursor.peek(1) === "{") {
      cursor.advance(2);
      scanRubyCode(cursor, spans, true);
      continue;
    }

    if (openDelim && ch === openDelim) {
      depth++;
      cursor.pos++;
      continue;
    }

    if (ch === closeDelim) {
      depth--;
      cursor.pos++;
      if (depth === 0) {
        return;
      }
      continue;
    }

    cursor.pos++;
  }
}

function tryScanRubyPercentLiteral(
  cursor: SourceCursor,
  spans: CommentSpan[],
): boolean {
  if (cursor.peek() !== "%") return false;
  if (cursor.pos > 0 && isRubyPrevValueChar(cursor.source[cursor.pos - 1]!)) {
    return false;
  }

  const next = cursor.peek(1);
  if (!next || isHorizontalWhitespace(next) || isLineBreakChar(next)) {
    return false;
  }

  let p = cursor.pos + 1;
  let interpolate = true;

  if ("qQwWiIrxs".includes(next)) {
    const delim = cursor.peek(2);
    if (
      !delim ||
      isAsciiIdentPart(delim) ||
      isHorizontalWhitespace(delim) ||
      isLineBreakChar(delim)
    ) {
      return false;
    }
    interpolate =
      next === "Q" ||
      next === "W" ||
      next === "I" ||
      next === "r" ||
      next === "x";
    p = cursor.pos + 2;
  } else {
    if (isAsciiIdentPart(next) || next === "=") {
      return false;
    }
  }

  const openDelim = cursor.source[p]!;
  const closeDelim = RUBY_PAIRED_DELIMITERS[openDelim] ?? openDelim;
  cursor.pos = p + 1;

  scanRubyInterpolatedString(
    cursor,
    spans,
    closeDelim,
    RUBY_PAIRED_DELIMITERS[openDelim] ? openDelim : null,
    interpolate,
  );

  // Consume optional regex flags for %r
  if (next === "r") {
    while (!cursor.eof && isAsciiAlpha(cursor.peek())) {
      cursor.pos++;
    }
  }

  return true;
}

function tryScanRubyRegex(cursor: SourceCursor, spans: CommentSpan[]): boolean {
  if (cursor.peek() !== "/") return false;
  const savedPos = cursor.pos;
  const savedSpanCount = spans.length;
  cursor.pos++;

  let inCharClass = false;
  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === "#" && cursor.peek(1) === "{") {
      cursor.advance(2);
      scanRubyCode(cursor, spans, true);
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      cursor.pos++;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      cursor.pos++;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      cursor.pos++;
      while (!cursor.eof && isAsciiAlpha(cursor.peek())) {
        cursor.pos++;
      }
      return true;
    }
    if (isLineBreakChar(ch)) {
      cursor.pos = savedPos;
      spans.length = savedSpanCount;
      return false;
    }
    cursor.pos++;
  }

  cursor.pos = savedPos;
  spans.length = savedSpanCount;
  return false;
}

function scanRubyCode(
  cursor: SourceCursor,
  spans: CommentSpan[],
  stopAtCloseBrace: boolean,
): void {
  let regexAllowed = true;
  let braceDepth = 0;
  const pendingHeredocs: RubyHeredoc[] = [];

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (isLineBreakChar(ch)) {
      cursor.skipLineEnding();
      if (pendingHeredocs.length > 0) {
        consumeRubyHeredocs(cursor, pendingHeredocs);
      }
      regexAllowed = true;
      continue;
    }

    if (isHorizontalWhitespace(ch)) {
      cursor.pos++;
      continue;
    }

    if (!stopAtCloseBrace && ch === "=" && cursor.isLineStart()) {
      const saved = cursor.pos;
      const blockSpan = tryScanRubyBeginEndBlock(cursor);
      if (blockSpan) {
        spans.push(blockSpan);
        continue;
      }
      if (cursor.pos !== saved) {
        // Unterminated =begin consumed to EOF safely
        return;
      }
    }

    if (ch === "#") {
      spans.push(cursor.scanLineComment(1));
      continue;
    }

    if (ch === "$" && RUBY_SPECIAL_GLOBALS.has(cursor.peek(1))) {
      cursor.advance(2);
      regexAllowed = false;
      continue;
    }

    if (
      ch === "?" &&
      (cursor.pos === 0 || !isRubyPrevValueChar(cursor.source[cursor.pos - 1]!))
    ) {
      const next = cursor.peek(1);
      if (next && !isHorizontalWhitespace(next) && !isLineBreakChar(next)) {
        if (next === "\\") {
          cursor.advance(3);
        } else {
          cursor.advance(2);
        }
        regexAllowed = false;
        continue;
      }
    }

    if (ch === "<" && cursor.peek(1) === "<") {
      if (tryQueueRubyHeredoc(cursor, pendingHeredocs)) {
        regexAllowed = false;
        continue;
      }
    }

    if (ch === "%" && tryScanRubyPercentLiteral(cursor, spans)) {
      regexAllowed = false;
      continue;
    }

    if (ch === '"') {
      cursor.pos++;
      scanRubyInterpolatedString(cursor, spans, '"', null, true);
      regexAllowed = false;
      continue;
    }

    if (ch === "`") {
      cursor.pos++;
      scanRubyInterpolatedString(cursor, spans, "`", null, true);
      regexAllowed = false;
      continue;
    }

    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\", allowMultiline: true });
      regexAllowed = false;
      continue;
    }

    if (ch === "/") {
      const prevChar = cursor.pos > 0 ? cursor.source[cursor.pos - 1]! : "";
      const nextChar = cursor.peek(1);
      const commandArgRegex =
        isHorizontalWhitespace(prevChar) &&
        nextChar !== "" &&
        !isHorizontalWhitespace(nextChar) &&
        !isLineBreakChar(nextChar) &&
        nextChar !== "=";

      if (
        (regexAllowed || commandArgRegex) &&
        tryScanRubyRegex(cursor, spans)
      ) {
        regexAllowed = false;
        continue;
      }
      cursor.pos++;
      regexAllowed = true;
      continue;
    }

    if (isAsciiIdentStart(ch)) {
      const wordStart = cursor.pos;
      cursor.pos++;
      while (
        !cursor.eof &&
        (isAsciiIdentPart(cursor.peek()) ||
          cursor.peek() === "?" ||
          cursor.peek() === "!")
      ) {
        cursor.pos++;
      }
      const word = cursor.source.slice(wordStart, cursor.pos);
      regexAllowed = RUBY_REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    if (isAsciiDigit(ch)) {
      cursor.pos++;
      while (
        !cursor.eof &&
        (isAsciiIdentPart(cursor.peek()) || cursor.peek() === ".")
      ) {
        cursor.pos++;
      }
      regexAllowed = false;
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      cursor.pos++;
      regexAllowed = true;
      continue;
    }

    if (ch === "}") {
      cursor.pos++;
      if (stopAtCloseBrace && braceDepth === 0) {
        return;
      }
      if (braceDepth > 0) braceDepth--;
      regexAllowed = false;
      continue;
    }

    if (ch === ")" || ch === "]") {
      cursor.pos++;
      regexAllowed = false;
      continue;
    }

    cursor.pos++;
    regexAllowed = true;
  }
}

export const rubyScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];
    scanRubyCode(cursor, spans, false);
    return spans;
  },
};

// ============================================================================
// Bash / Shell
// ============================================================================

interface BashHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

function scanBashParamExpansion(cursor: SourceCursor): void {
  // Cursor is immediately after '${'
  let braceDepth = 1;
  while (!cursor.eof && braceDepth > 0) {
    const ch = cursor.peek();
    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "", allowMultiline: true });
      continue;
    }
    if (ch === '"') {
      scanBashDoubleQuoted(cursor, []);
      continue;
    }
    if (ch === "$" && cursor.peek(1) === "'") {
      cursor.pos++;
      cursor.scanQuotedString("'", { escapeChar: "\\", allowMultiline: true });
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      cursor.pos++;
    } else if (ch === "}") {
      braceDepth--;
      cursor.pos++;
    } else {
      cursor.pos++;
    }
  }
}

function scanBashArithmetic(cursor: SourceCursor): void {
  // Cursor is immediately after '((' or '$(('
  let innerParens = 0;
  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "", allowMultiline: true });
      continue;
    }
    if (ch === '"') {
      scanBashDoubleQuoted(cursor, []);
      continue;
    }
    if (ch === "(") {
      innerParens++;
      cursor.pos++;
    } else if (ch === ")") {
      if (innerParens > 0) {
        innerParens--;
        cursor.pos++;
      } else if (cursor.peek(1) === ")") {
        cursor.advance(2);
        return;
      } else {
        cursor.pos++;
      }
    } else {
      cursor.pos++;
    }
  }
}

function scanBashDoubleQuoted(
  cursor: SourceCursor,
  spans: CommentSpan[],
): void {
  // Cursor is on opening '"'
  cursor.pos++;

  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === '"') {
      cursor.pos++;
      return;
    }
    if (ch === "$" && cursor.peek(1) === "(") {
      if (cursor.peek(2) === "(") {
        cursor.advance(3);
        scanBashArithmetic(cursor);
      } else {
        cursor.advance(2);
        scanBashCode(cursor, spans, true);
      }
      continue;
    }
    if (ch === "$" && cursor.peek(1) === "{") {
      cursor.advance(2);
      scanBashParamExpansion(cursor);
      continue;
    }
    if (ch === "`") {
      cursor.scanQuotedString("`", { escapeChar: "\\", allowMultiline: true });
      continue;
    }
    cursor.pos++;
  }
}

function tryQueueBashHeredoc(
  cursor: SourceCursor,
  pending: BashHeredoc[],
): boolean {
  if (!cursor.startsWith("<<") || cursor.startsWith("<<<")) {
    return false;
  }

  let p = cursor.pos + 2;
  let stripTabs = false;
  if (cursor.source[p] === "-") {
    stripTabs = true;
    p++;
  }
  while (p < cursor.length && isHorizontalWhitespace(cursor.source[p]!)) {
    p++;
  }
  if (p >= cursor.length || isLineBreakChar(cursor.source[p]!)) {
    return false;
  }

  let delimiter = "";
  while (p < cursor.length) {
    const ch = cursor.source[p]!;
    if (
      isHorizontalWhitespace(ch) ||
      isLineBreakChar(ch) ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === ")" ||
      ch === "(" ||
      ch === "<" ||
      ch === ">"
    ) {
      break;
    }
    if (ch === "\\") {
      p++;
      if (p < cursor.length) {
        delimiter += cursor.source[p]!;
        p++;
      }
    } else if (ch === "'" || ch === '"') {
      const q = ch;
      p++;
      while (p < cursor.length && cursor.source[p] !== q) {
        if (q === '"' && cursor.source[p] === "\\" && p + 1 < cursor.length) {
          p++;
        }
        delimiter += cursor.source[p]!;
        p++;
      }
      if (p < cursor.length && cursor.source[p] === q) {
        p++;
      }
    } else {
      delimiter += ch;
      p++;
    }
  }

  if (delimiter.length === 0) {
    return false;
  }

  pending.push({ delimiter, stripTabs });
  cursor.pos = p;
  return true;
}

function consumeBashHeredocs(
  cursor: SourceCursor,
  pending: BashHeredoc[],
): void {
  while (pending.length > 0 && !cursor.eof) {
    const doc = pending.shift()!;
    while (!cursor.eof) {
      const lineStart = cursor.pos;
      cursor.skipToLineEnd();
      let line = cursor.source.slice(lineStart, cursor.pos);
      cursor.skipLineEnding();
      if (doc.stripTabs) {
        let i = 0;
        while (i < line.length && line[i] === "\t") i++;
        line = line.slice(i);
      }
      if (line === doc.delimiter) {
        break;
      }
    }
  }
}

function scanBashCode(
  cursor: SourceCursor,
  spans: CommentSpan[],
  stopAtCloseParen: boolean,
): void {
  let atWordStart = true;
  let parenDepth = 0;
  const pendingHeredocs: BashHeredoc[] = [];

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (isLineBreakChar(ch)) {
      cursor.skipLineEnding();
      if (pendingHeredocs.length > 0) {
        consumeBashHeredocs(cursor, pendingHeredocs);
      }
      atWordStart = true;
      continue;
    }

    if (isHorizontalWhitespace(ch)) {
      cursor.pos++;
      atWordStart = true;
      continue;
    }

    if (ch === "#" && atWordStart) {
      spans.push(cursor.scanLineComment(1));
      continue;
    }

    if (ch === "\\") {
      cursor.pos++;
      if (cursor.skipLineEnding()) {
        // Line continuation preserves word boundary state
      } else {
        cursor.advance(1);
        atWordStart = false;
      }
      continue;
    }

    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "", allowMultiline: true });
      atWordStart = false;
      continue;
    }

    if (ch === '"') {
      scanBashDoubleQuoted(cursor, spans);
      atWordStart = false;
      continue;
    }

    if (ch === "$") {
      const next = cursor.peek(1);
      if (next === "'") {
        cursor.pos++;
        cursor.scanQuotedString("'", {
          escapeChar: "\\",
          allowMultiline: true,
        });
        atWordStart = false;
        continue;
      }
      if (next === '"') {
        cursor.pos++;
        scanBashDoubleQuoted(cursor, spans);
        atWordStart = false;
        continue;
      }
      if (next === "{") {
        cursor.advance(2);
        scanBashParamExpansion(cursor);
        atWordStart = false;
        continue;
      }
      if (next === "(") {
        if (cursor.peek(2) === "(") {
          cursor.advance(3);
          scanBashArithmetic(cursor);
        } else {
          cursor.advance(2);
          scanBashCode(cursor, spans, true);
        }
        atWordStart = false;
        continue;
      }
      if (next === "#") {
        cursor.advance(2);
        atWordStart = false;
        continue;
      }
      cursor.pos++;
      atWordStart = false;
      continue;
    }

    if (ch === "`") {
      cursor.scanQuotedString("`", { escapeChar: "\\", allowMultiline: true });
      atWordStart = false;
      continue;
    }

    if (ch === "<" && cursor.peek(1) === "<") {
      if (cursor.peek(2) === "<") {
        cursor.advance(3);
        atWordStart = false;
        continue;
      }
      if (tryQueueBashHeredoc(cursor, pendingHeredocs)) {
        atWordStart = false;
        continue;
      }
    }

    if (ch === "(" && cursor.peek(1) === "(" && atWordStart) {
      cursor.advance(2);
      scanBashArithmetic(cursor);
      atWordStart = false;
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      cursor.pos++;
      atWordStart = true;
      continue;
    }

    if (ch === ")") {
      cursor.pos++;
      if (stopAtCloseParen && parenDepth === 0) {
        return;
      }
      if (parenDepth > 0) parenDepth--;
      atWordStart = false;
      continue;
    }

    if (ch === ";" || ch === "&" || ch === "|" || ch === "{") {
      cursor.pos++;
      atWordStart = true;
      continue;
    }

    cursor.pos++;
    atWordStart = false;
  }
}

export const bashScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];
    scanBashCode(cursor, spans, false);
    return spans;
  },
};

// ============================================================================
// PowerShell
// ============================================================================

const PS_COMMENT_PRECEDING_CHARS = new Set([
  ";",
  "|",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  ",",
  "=",
  "+",
  "-",
  "*",
  "/",
  "@",
  "<",
  ">",
  "!",
]);

function tryScanPowerShellHereString(cursor: SourceCursor): boolean {
  const quote = cursor.peek(1);
  if (cursor.peek() !== "@" || (quote !== '"' && quote !== "'")) {
    return false;
  }

  let p = cursor.pos + 2;
  while (p < cursor.length && isHorizontalWhitespace(cursor.source[p]!)) {
    p++;
  }
  if (p >= cursor.length || !isLineBreakChar(cursor.source[p]!)) {
    return false;
  }

  cursor.pos = p;
  cursor.skipLineEnding();

  const closer = quote + "@";
  while (!cursor.eof) {
    if (cursor.isLineStart() && cursor.startsWith(closer)) {
      cursor.advance(2);
      return true;
    }
    cursor.skipToLineEnd();
    cursor.skipLineEnding();
  }

  return true;
}

function scanPowerShellDoubleQuoted(
  cursor: SourceCursor,
  spans: CommentSpan[],
): void {
  // Cursor is on opening '"'
  cursor.pos++;

  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === "`") {
      cursor.advance(2);
      continue;
    }
    if (ch === '"') {
      cursor.pos++;
      if (cursor.peek() === '"') {
        cursor.pos++;
        continue;
      }
      return;
    }
    if (ch === "$" && cursor.peek(1) === "(") {
      cursor.advance(2);
      scanPowerShellCode(cursor, spans, true);
      continue;
    }
    cursor.pos++;
  }
}

function isPowerShellRequiresDirective(cursor: SourceCursor): boolean {
  if (!cursor.isLineStart()) {
    // Allow leading horizontal whitespace on the line before #Requires
    let p = cursor.pos - 1;
    while (p >= 0 && isHorizontalWhitespace(cursor.source[p]!)) {
      p--;
    }
    if (p >= 0 && !isLineBreakChar(cursor.source[p]!)) {
      return false;
    }
  }
  const slice = cursor.source.slice(cursor.pos, cursor.pos + 10).toLowerCase();
  if (!slice.startsWith("#requires")) {
    return false;
  }
  const after = cursor.source[cursor.pos + 9] ?? "";
  return after === "" || isHorizontalWhitespace(after);
}

function scanPowerShellCode(
  cursor: SourceCursor,
  spans: CommentSpan[],
  stopAtCloseParen: boolean,
): void {
  let parenDepth = 0;

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "`") {
      // Backtick escapes next char (e.g. `# or `" or `<)
      cursor.advance(2);
      continue;
    }

    if (ch === "<" && cursor.peek(1) === "#") {
      const span = cursor.scanBlockComment("<#", "#>");
      if (span) spans.push(span);
      continue;
    }

    if (ch === "#") {
      const prev = cursor.pos > 0 ? cursor.source[cursor.pos - 1]! : "";
      const canStartComment =
        cursor.pos === 0 ||
        isHorizontalWhitespace(prev) ||
        isLineBreakChar(prev) ||
        PS_COMMENT_PRECEDING_CHARS.has(prev);

      if (canStartComment) {
        if (isPowerShellRequiresDirective(cursor)) {
          cursor.skipToLineEnd();
          continue;
        }
        spans.push(cursor.scanLineComment(1));
        continue;
      }
      cursor.pos++;
      continue;
    }

    if (ch === "@" && (cursor.peek(1) === '"' || cursor.peek(1) === "'")) {
      if (tryScanPowerShellHereString(cursor)) {
        continue;
      }
    }

    if (ch === '"') {
      scanPowerShellDoubleQuoted(cursor, spans);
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

    if (ch === "$" && cursor.peek(1) === "{") {
      // Braced variable name such as ${my#var}
      cursor.advance(2);
      while (!cursor.eof) {
        if (cursor.peek() === "`") {
          cursor.advance(2);
          continue;
        }
        if (cursor.peek() === "}") {
          cursor.pos++;
          break;
        }
        cursor.pos++;
      }
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      cursor.pos++;
      continue;
    }

    if (ch === ")") {
      cursor.pos++;
      if (stopAtCloseParen && parenDepth === 0) {
        return;
      }
      if (parenDepth > 0) parenDepth--;
      continue;
    }

    cursor.pos++;
  }
}

export const powershellScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];
    scanPowerShellCode(cursor, spans, false);
    return spans;
  },
};

// ============================================================================
// TOML
// ============================================================================

export const tomlScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "#") {
        spans.push(cursor.scanLineComment(1));
        continue;
      }
      if (cursor.startsWith('"""')) {
        cursor.scanQuotedString('"""', {
          escapeChar: "\\",
          allowMultiline: true,
        });
        continue;
      }
      if (cursor.startsWith("'''")) {
        cursor.scanQuotedString("'''", {
          escapeChar: "",
          allowMultiline: true,
        });
        continue;
      }
      if (ch === '"') {
        cursor.scanQuotedString('"', { escapeChar: "\\" });
        continue;
      }
      if (ch === "'") {
        cursor.scanQuotedString("'", { escapeChar: "" });
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};
