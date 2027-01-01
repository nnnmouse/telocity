import type { CommentSpan, LanguageScanner } from "../types.ts";

import {
  SourceCursor,
  isAsciiAlpha,
  isAsciiDigit,
  isAsciiIdentPart,
  isAsciiIdentStart,
  isHexDigit,
  isHorizontalWhitespace,
  isLineBreakChar,
} from "../scanner.ts";

// ============================================================================
// C / C++
// ============================================================================

function tryScanCppRawString(cursor: SourceCursor): boolean {
  const start = cursor.pos;
  if (start > 0 && isAsciiIdentPart(cursor.source[start - 1]!)) {
    return false;
  }

  let p = start;
  if (cursor.source.startsWith('u8R"', p)) {
    p += 4;
  } else if (
    (cursor.source[p] === "u" ||
      cursor.source[p] === "U" ||
      cursor.source[p] === "L") &&
    cursor.source[p + 1] === "R" &&
    cursor.source[p + 2] === '"'
  ) {
    p += 3;
  } else if (cursor.source[p] === "R" && cursor.source[p + 1] === '"') {
    p += 2;
  } else {
    return false;
  }

  // d-char-sequence: up to 16 chars, excluding whitespace, '(', ')', '\'
  const delimStart = p;
  while (p < cursor.length && p - delimStart <= 16) {
    const ch = cursor.source[p]!;
    if (ch === "(") {
      const delim = cursor.source.slice(delimStart, p);
      const closer = `)${delim}"`;
      const closeIdx = cursor.source.indexOf(closer, p + 1);
      cursor.pos = closeIdx === -1 ? cursor.length : closeIdx + closer.length;
      return true;
    }
    if (
      ch === ")" ||
      ch === "\\" ||
      isHorizontalWhitespace(ch) ||
      isLineBreakChar(ch)
    ) {
      return false;
    }
    p++;
  }

  return false;
}

function scanCppNumber(cursor: SourceCursor): void {
  // Consume numeric literal including C++14 / C23 digit separators like 1'000'000 or 0xFF'AA
  cursor.pos++;
  while (!cursor.eof) {
    const ch = cursor.peek();
    if (isAsciiIdentPart(ch) || ch === ".") {
      cursor.pos++;
    } else if (ch === "'" && isHexDigit(cursor.peek(1))) {
      cursor.pos += 2;
    } else {
      break;
    }
  }
}

function scanCOrCpp(source: string): CommentSpan[] {
  const cursor = new SourceCursor(source);
  const spans: CommentSpan[] = [];

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "/" && cursor.peek(1) === "/") {
      spans.push(cursor.scanLineComment(2, true));
      continue;
    }
    if (ch === "/" && cursor.peek(1) === "*") {
      const span = cursor.scanBlockComment("/*", "*/");
      if (span) spans.push(span);
      continue;
    }
    if (
      (ch === "R" || ch === "u" || ch === "U" || ch === "L") &&
      tryScanCppRawString(cursor)
    ) {
      continue;
    }
    if (ch === '"') {
      cursor.scanQuotedString('"', { escapeChar: "\\", allowMultiline: false });
      continue;
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\", allowMultiline: false });
      continue;
    }
    if (
      isAsciiDigit(ch) &&
      (cursor.pos === 0 || !isAsciiIdentPart(cursor.source[cursor.pos - 1]!))
    ) {
      scanCppNumber(cursor);
      continue;
    }

    cursor.pos++;
  }

  return spans;
}

export const cScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan: scanCOrCpp,
};

export const cppScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan: scanCOrCpp,
};

// ============================================================================
// Java
// ============================================================================

function tryScanJavaTextBlock(cursor: SourceCursor): boolean {
  if (!cursor.startsWith('"""')) return false;
  let p = cursor.pos + 3;
  while (p < cursor.length && isHorizontalWhitespace(cursor.source[p]!)) {
    p++;
  }
  if (p >= cursor.length || !isLineBreakChar(cursor.source[p]!)) {
    return false;
  }
  cursor.pos = p;
  cursor.skipLineEnding();

  while (!cursor.eof) {
    if (cursor.peek() === "\\") {
      cursor.advance(2);
      continue;
    }
    if (cursor.startsWith('"""')) {
      cursor.advance(3);
      return true;
    }
    cursor.pos++;
  }
  return true;
}

export const javaScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (ch === '"') {
        if (!tryScanJavaTextBlock(cursor)) {
          cursor.scanQuotedString('"', { escapeChar: "\\" });
        }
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
// C#
// ============================================================================

function tryScanCSharpRawString(cursor: SourceCursor): boolean {
  const start = cursor.pos;
  let p = start;
  while (p < cursor.length && cursor.source[p] === "$") {
    p++;
  }
  const quoteStart = p;
  while (p < cursor.length && cursor.source[p] === '"') {
    p++;
  }
  const quoteCount = p - quoteStart;
  if (quoteCount < 3) {
    return false;
  }

  const closer = '"'.repeat(quoteCount);
  const closeIdx = cursor.source.indexOf(closer, p);
  cursor.pos = closeIdx === -1 ? cursor.length : closeIdx + quoteCount;
  return true;
}

function scanCSharpInterpolatedExpr(cursor: SourceCursor): void {
  // Cursor sits just after the opening '{' of an interpolation hole.
  // We balance nested expressions/strings/chars and protect format specifiers after ':'
  // without stripping comments inside the hole to remain 100% safe for format strings.
  let braceDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let ternaryDepth = 0;

  while (!cursor.eof && braceDepth > 0) {
    const ch = cursor.peek();

    if (ch === "$" || ch === "@" || ch === '"') {
      if (tryScanCSharpString(cursor)) {
        continue;
      }
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\" });
      continue;
    }
    if (ch === "/" && cursor.peek(1) === "/") {
      cursor.skipToLineEnd();
      continue;
    }
    if (ch === "/" && cursor.peek(1) === "*") {
      cursor.scanBlockComment("/*", "*/");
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
      ch === "?" &&
      braceDepth === 1 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      const next = cursor.peek(1);
      if (next === "?" || next === "." || next === "[") {
        cursor.advance(2);
      } else {
        ternaryDepth++;
        cursor.pos++;
      }
    } else if (
      ch === ":" &&
      braceDepth === 1 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      if (cursor.peek(1) === ":") {
        cursor.advance(2);
      } else if (ternaryDepth > 0) {
        ternaryDepth--;
        cursor.pos++;
      } else {
        // Format specifier runs verbatim until '}' (e.g. $"{now:yyyy//MM}")
        cursor.pos++;
        while (!cursor.eof) {
          if (cursor.peek() === "}") {
            braceDepth--;
            cursor.pos++;
            break;
          }
          cursor.pos++;
        }
      }
    } else {
      cursor.pos++;
    }
  }
}

function scanCSharpInterpolatedString(
  cursor: SourceCursor,
  verbatim: boolean,
): void {
  while (!cursor.eof) {
    const ch = cursor.peek();

    if (!verbatim && ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === '"') {
      cursor.pos++;
      if (verbatim && cursor.peek() === '"') {
        cursor.pos++;
        continue;
      }
      return;
    }
    if (ch === "{") {
      if (cursor.peek(1) === "{") {
        cursor.advance(2);
        continue;
      }
      cursor.pos++;
      scanCSharpInterpolatedExpr(cursor);
      continue;
    }
    if (ch === "}" && cursor.peek(1) === "}") {
      cursor.advance(2);
      continue;
    }
    if (!verbatim && isLineBreakChar(ch)) {
      return;
    }
    cursor.pos++;
  }
}

function tryScanCSharpString(cursor: SourceCursor): boolean {
  if (tryScanCSharpRawString(cursor)) {
    return true;
  }
  if (cursor.startsWith('$@"') || cursor.startsWith('@$"')) {
    cursor.advance(3);
    scanCSharpInterpolatedString(cursor, true);
    return true;
  }
  if (cursor.startsWith('@"')) {
    cursor.pos++; // skip '@'
    cursor.scanQuotedString('"', {
      escapeChar: "",
      doubledQuoteEscape: true,
      allowMultiline: true,
    });
    return true;
  }
  if (cursor.startsWith('$"')) {
    cursor.advance(2);
    scanCSharpInterpolatedString(cursor, false);
    return true;
  }
  if (cursor.peek() === '"') {
    cursor.scanQuotedString('"', { escapeChar: "\\" });
    return true;
  }
  return false;
}

export const csharpScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (
        (ch === "$" || ch === "@" || ch === '"') &&
        tryScanCSharpString(cursor)
      ) {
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
// JavaScript / TypeScript / JSX / TSX
// ============================================================================

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
  "export",
  "default",
  "extends",
  "as",
  "satisfies",
]);

const JS_CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function tryScanJsRegex(cursor: SourceCursor): boolean {
  const start = cursor.pos;
  if (cursor.peek() !== "/") return false;
  const next = cursor.peek(1);
  if (!next || next === "/" || next === "*" || isLineBreakChar(next)) {
    return false;
  }

  let p = start + 1;
  let inCharClass = false;

  while (p < cursor.length) {
    const ch = cursor.source[p]!;
    if (isLineBreakChar(ch)) {
      return false;
    }
    if (ch === "\\") {
      p += 2;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      p++;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      p++;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      p++;
      while (p < cursor.length && isAsciiAlpha(cursor.source[p]!)) {
        p++;
      }
      cursor.pos = p;
      return true;
    }
    p++;
  }

  return false;
}

function scanJsTemplateLiteral(
  cursor: SourceCursor,
  spans: CommentSpan[],
  isJsx: boolean,
): void {
  // Cursor is on opening '`'
  cursor.pos++;

  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === "\\") {
      cursor.advance(2);
      continue;
    }
    if (ch === "`") {
      cursor.pos++;
      return;
    }
    if (ch === "$" && cursor.peek(1) === "{") {
      cursor.advance(2);
      scanJsBlock(cursor, spans, isJsx, true);
      continue;
    }
    cursor.pos++;
  }
}

function skipJsxTypeArguments(cursor: SourceCursor): boolean {
  if (cursor.peek() !== "<") return false;
  const saved = cursor.pos;
  let depth = 0;

  while (!cursor.eof) {
    const ch = cursor.peek();
    if (ch === '"') {
      cursor.scanQuotedString('"', { escapeChar: "\\" });
      continue;
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\" });
      continue;
    }
    if (ch === "<") {
      depth++;
      cursor.pos++;
    } else if (ch === ">") {
      depth--;
      cursor.pos++;
      if (depth === 0) return true;
    } else if (ch === ";" || ch === "{") {
      cursor.pos = saved;
      return false;
    } else {
      cursor.pos++;
    }
  }

  cursor.pos = saved;
  return false;
}

function tryScanJsxElement(
  cursor: SourceCursor,
  spans: CommentSpan[],
): boolean {
  const savedPos = cursor.pos;
  const savedSpanCount = spans.length;

  if (cursor.peek() !== "<") return false;
  cursor.pos++;

  let isFragment = false;
  let tagName = "";

  if (cursor.peek() === ">") {
    isFragment = true;
    cursor.pos++;
  } else {
    if (!isAsciiIdentStart(cursor.peek())) {
      cursor.pos = savedPos;
      return false;
    }
    const nameStart = cursor.pos;
    while (!cursor.eof) {
      const ch = cursor.peek();
      if (isAsciiIdentPart(ch) || ch === "." || ch === "-" || ch === ":") {
        cursor.pos++;
      } else {
        break;
      }
    }
    tagName = cursor.source.slice(nameStart, cursor.pos);

    // Optional TS generic arguments on JSX component: <List<string> ...>
    if (cursor.peek() === "<") {
      if (!skipJsxTypeArguments(cursor)) {
        cursor.pos = savedPos;
        return false;
      }
    }

    // Immediate comma or '=' after tag name is TS generic <T,> or <T = ...>, not JSX
    const afterName = cursor.peek();
    if (afterName === "," || afterName === "=") {
      cursor.pos = savedPos;
      return false;
    }

    // Scan opening tag attributes until '>' or '/>'
    let selfClosing = false;
    let closedOpeningTag = false;

    while (!cursor.eof) {
      const ch = cursor.peek();
      if (isHorizontalWhitespace(ch) || isLineBreakChar(ch)) {
        cursor.pos++;
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (ch === "/" && cursor.peek(1) === ">") {
        cursor.advance(2);
        selfClosing = true;
        closedOpeningTag = true;
        break;
      }
      if (ch === ">") {
        cursor.pos++;
        closedOpeningTag = true;
        break;
      }
      if (ch === "{") {
        cursor.pos++;
        scanJsBlock(cursor, spans, true, true);
        continue;
      }
      if (isAsciiIdentStart(ch)) {
        const attrStart = cursor.pos;
        while (!cursor.eof) {
          const ac = cursor.peek();
          if (isAsciiIdentPart(ac) || ac === "-" || ac === ":") {
            cursor.pos++;
          } else {
            break;
          }
        }
        const attrName = cursor.source.slice(attrStart, cursor.pos);
        // Reject TS generic arrow functions like `<T extends Foo>(x: T) => ...`
        if (attrName === "extends") {
          const look = cursor.pos;
          let p = look;
          while (
            p < cursor.length &&
            (isHorizontalWhitespace(cursor.source[p]!) ||
              isLineBreakChar(cursor.source[p]!))
          ) {
            p++;
          }
          if (
            p < cursor.length &&
            cursor.source[p] !== "=" &&
            cursor.source[p] !== ">" &&
            cursor.source[p] !== "/"
          ) {
            cursor.pos = savedPos;
            spans.length = savedSpanCount;
            return false;
          }
        }

        // Optional `= value`
        let p = cursor.pos;
        while (
          p < cursor.length &&
          (isHorizontalWhitespace(cursor.source[p]!) ||
            isLineBreakChar(cursor.source[p]!))
        ) {
          p++;
        }
        if (p < cursor.length && cursor.source[p] === "=") {
          cursor.pos = p + 1;
          while (
            !cursor.eof &&
            (isHorizontalWhitespace(cursor.peek()) ||
              isLineBreakChar(cursor.peek()))
          ) {
            cursor.pos++;
          }
          const valCh = cursor.peek();
          if (valCh === '"') {
            cursor.scanQuotedString('"', {
              escapeChar: "",
              allowMultiline: true,
            });
          } else if (valCh === "'") {
            cursor.scanQuotedString("'", {
              escapeChar: "",
              allowMultiline: true,
            });
          } else if (valCh === "{") {
            cursor.pos++;
            scanJsBlock(cursor, spans, true, true);
          } else if (valCh === "<") {
            if (!tryScanJsxElement(cursor, spans)) {
              cursor.pos = savedPos;
              spans.length = savedSpanCount;
              return false;
            }
          } else {
            cursor.pos = savedPos;
            spans.length = savedSpanCount;
            return false;
          }
        }
        continue;
      }

      // Unexpected token inside JSX opening tag -> not JSX, backtrack
      cursor.pos = savedPos;
      spans.length = savedSpanCount;
      return false;
    }

    if (!closedOpeningTag) {
      cursor.pos = savedPos;
      spans.length = savedSpanCount;
      return false;
    }

    if (selfClosing) {
      return true;
    }
  }

  // Scan JSX children until matching closing tag `</tagName>` or `</>`
  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "{") {
      const braceStart = cursor.pos;
      const beforeExprSpanCount = spans.length;
      cursor.pos++;
      const closed = scanJsBlock(cursor, spans, true, true);
      if (closed && spans.length > beforeExprSpanCount) {
        const braceEnd = cursor.pos; // exclusive (past '}')
        // Check whether the JSX expression `{ ... }` contains ONLY comments & whitespace.
        // If so, remove `{ ... }` as a single span so we never emit invalid `{}` in JSX.
        let onlyComments = true;
        let checkPos = braceStart + 1;
        for (let i = beforeExprSpanCount; i < spans.length; i++) {
          const sp = spans[i]!;
          for (let k = checkPos; k < sp.start; k++) {
            const c = cursor.source[k]!;
            if (!isHorizontalWhitespace(c) && !isLineBreakChar(c)) {
              onlyComments = false;
              break;
            }
          }
          if (!onlyComments) break;
          checkPos = sp.end;
        }
        if (onlyComments) {
          for (let k = checkPos; k < braceEnd - 1; k++) {
            const c = cursor.source[k]!;
            if (!isHorizontalWhitespace(c) && !isLineBreakChar(c)) {
              onlyComments = false;
              break;
            }
          }
        }
        if (onlyComments) {
          spans.length = beforeExprSpanCount;
          spans.push({ start: braceStart, end: braceEnd, kind: "block" });
        }
      }
      continue;
    }

    if (ch === "<") {
      if (cursor.peek(1) === "/") {
        const closeStart = cursor.pos + 2;
        let p = closeStart;
        while (
          p < cursor.length &&
          (isHorizontalWhitespace(cursor.source[p]!) ||
            isLineBreakChar(cursor.source[p]!))
        ) {
          p++;
        }
        const closeNameStart = p;
        while (p < cursor.length) {
          const c = cursor.source[p]!;
          if (isAsciiIdentPart(c) || c === "." || c === "-" || c === ":") {
            p++;
          } else {
            break;
          }
        }
        const closeName = cursor.source.slice(closeNameStart, p);
        while (
          p < cursor.length &&
          (isHorizontalWhitespace(cursor.source[p]!) ||
            isLineBreakChar(cursor.source[p]!))
        ) {
          p++;
        }
        if (p < cursor.length && cursor.source[p] === ">") {
          cursor.pos = p + 1;
          if (isFragment ? closeName === "" : closeName === tagName) {
            return true;
          }
          // Mismatched closing tag: still stop to avoid consuming past parent
          return true;
        }
      } else if (tryScanJsxElement(cursor, spans)) {
        continue;
      }
    }

    // Raw JSX child text (including https://..., //, /*, quotes): untouched!
    cursor.pos++;
  }

  return true;
}

function scanJsBlock(
  cursor: SourceCursor,
  spans: CommentSpan[],
  isJsx: boolean,
  stopAtCloseBrace: boolean,
): boolean {
  let regexAllowed = true;
  let lastWord = "";
  const parenContexts: Array<"control" | "normal"> = [];
  let braceDepth = 0;

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (isHorizontalWhitespace(ch) || isLineBreakChar(ch)) {
      cursor.pos++;
      continue;
    }

    if (ch === "/" && cursor.peek(1) === "/") {
      spans.push(cursor.scanLineComment(2));
      continue;
    }

    if (ch === "/" && cursor.peek(1) === "*") {
      const span = cursor.scanBlockComment("/*", "*/");
      if (span) spans.push(span);
      continue;
    }

    if (ch === '"') {
      cursor.scanQuotedString('"', { escapeChar: "\\" });
      regexAllowed = false;
      lastWord = "";
      continue;
    }

    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\" });
      regexAllowed = false;
      lastWord = "";
      continue;
    }

    if (ch === "`") {
      scanJsTemplateLiteral(cursor, spans, isJsx);
      regexAllowed = false;
      lastWord = "";
      continue;
    }

    if (ch === "/") {
      if (regexAllowed && tryScanJsRegex(cursor)) {
        regexAllowed = false;
        lastWord = "";
        continue;
      }
      cursor.pos++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }

    if (isJsx && ch === "<" && regexAllowed) {
      if (tryScanJsxElement(cursor, spans)) {
        regexAllowed = false;
        lastWord = "";
        continue;
      }
    }

    if (isAsciiIdentStart(ch)) {
      const wordStart = cursor.pos;
      cursor.pos++;
      while (!cursor.eof && isAsciiIdentPart(cursor.peek())) {
        cursor.pos++;
      }
      const word = cursor.source.slice(wordStart, cursor.pos);
      lastWord = word;
      regexAllowed = JS_REGEX_PRECEDING_KEYWORDS.has(word);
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
      lastWord = "";
      continue;
    }

    if (ch === "(") {
      parenContexts.push(
        JS_CONTROL_PAREN_KEYWORDS.has(lastWord) ? "control" : "normal",
      );
      cursor.pos++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }

    if (ch === ")") {
      const ctx = parenContexts.pop();
      cursor.pos++;
      regexAllowed = ctx === "control";
      lastWord = "";
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      cursor.pos++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }

    if (ch === "}") {
      cursor.pos++;
      if (stopAtCloseBrace && braceDepth === 0) {
        return true;
      }
      if (braceDepth > 0) braceDepth--;
      regexAllowed = true;
      lastWord = "";
      continue;
    }

    if (ch === "]") {
      cursor.pos++;
      regexAllowed = false;
      lastWord = "";
      continue;
    }

    if (
      (ch === "+" && cursor.peek(1) === "+") ||
      (ch === "-" && cursor.peek(1) === "-")
    ) {
      cursor.advance(2);
      regexAllowed = false;
      lastWord = "";
      continue;
    }

    cursor.pos++;
    regexAllowed = true;
    lastWord = "";
  }

  return false;
}

function createJsScanner(isJsx: boolean): LanguageScanner {
  return {
    multilineBlockCommentIsNewline: true,
    scan(source: string): CommentSpan[] {
      const cursor = new SourceCursor(source);
      cursor.skipShebang();
      const spans: CommentSpan[] = [];
      scanJsBlock(cursor, spans, isJsx, false);
      return spans;
    },
  };
}

export const javascriptScanner: LanguageScanner = createJsScanner(false);
export const typescriptScanner: LanguageScanner = createJsScanner(false);
export const jsxScanner: LanguageScanner = createJsScanner(true);
export const tsxScanner: LanguageScanner = createJsScanner(true);

// ============================================================================
// Rust
// ============================================================================

function tryScanRustRawString(cursor: SourceCursor): boolean {
  const start = cursor.pos;
  if (start > 0 && isAsciiIdentPart(cursor.source[start - 1]!)) {
    return false;
  }

  let p = start;
  if (
    (cursor.source[p] === "b" || cursor.source[p] === "c") &&
    cursor.source[p + 1] === "r"
  ) {
    p += 2;
  } else if (cursor.source[p] === "r") {
    p += 1;
  } else {
    return false;
  }

  let hashCount = 0;
  while (p < cursor.length && cursor.source[p] === "#") {
    hashCount++;
    p++;
  }

  if (cursor.source[p] !== '"') {
    return false;
  }
  p++;

  const closer = '"' + "#".repeat(hashCount);
  const closeIdx = cursor.source.indexOf(closer, p);
  cursor.pos = closeIdx === -1 ? cursor.length : closeIdx + closer.length;
  return true;
}

function scanRustQuoteOrLifetime(cursor: SourceCursor): void {
  // Cursor is on '\''
  const next = cursor.peek(1);
  if (!next || isLineBreakChar(next)) {
    cursor.pos++;
    return;
  }

  if (next === "\\") {
    // Escaped char/byte literal: '\'', '\\', '\n', '\x7f', '\u{1F600}'
    let p = cursor.pos + 2;
    if (p < cursor.length) p++;
    while (p < cursor.length && !isLineBreakChar(cursor.source[p]!)) {
      if (cursor.source[p] === "'") {
        cursor.pos = p + 1;
        return;
      }
      p++;
    }
    cursor.pos++;
    return;
  }

  // Single Unicode scalar value char literal: 'a', '/', '"', '🦀'
  const cp = cursor.source.codePointAt(cursor.pos + 1);
  if (cp !== undefined) {
    const charLen = cp > 0xffff ? 2 : 1;
    if (cursor.source[cursor.pos + 1 + charLen] === "'") {
      cursor.pos = cursor.pos + 1 + charLen + 1;
      return;
    }
  }

  // Otherwise it is a lifetime ('a, 'static, '_) or loop label ('outer): consume only '\''
  cursor.pos++;
}

export const rustScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanNestedBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (
        (ch === "r" || ch === "b" || ch === "c") &&
        tryScanRustRawString(cursor)
      ) {
        continue;
      }
      if (ch === '"') {
        cursor.scanQuotedString('"', {
          escapeChar: "\\",
          allowMultiline: true,
        });
        continue;
      }
      if (ch === "'") {
        scanRustQuoteOrLifetime(cursor);
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};

// ============================================================================
// Zig (NO /* ... */ block comments; has \\ multiline strings)
// ============================================================================

export const zigScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "\\" && cursor.peek(1) === "\\") {
        // Zig multiline string literal runs raw until end of line
        cursor.skipToLineEnd();
        continue;
      }
      if (ch === '"') {
        // Also covers @"quoted identifier"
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
// Go
// ============================================================================

export const goScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: true,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (ch === "`") {
        cursor.scanQuotedString("`", { escapeChar: "", allowMultiline: true });
        continue;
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
// Kotlin
// ============================================================================

function scanKotlinTemplateBlock(
  cursor: SourceCursor,
  spans: CommentSpan[],
  stopAtCloseBrace: boolean,
): void {
  let braceDepth = 0;

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "/" && cursor.peek(1) === "/") {
      spans.push(cursor.scanLineComment(2));
      continue;
    }
    if (ch === "/" && cursor.peek(1) === "*") {
      const span = cursor.scanNestedBlockComment("/*", "*/");
      if (span) spans.push(span);
      continue;
    }
    if (cursor.startsWith('"""')) {
      cursor.advance(3);
      while (!cursor.eof) {
        if (cursor.startsWith('"""')) {
          cursor.advance(3);
          break;
        }
        if (cursor.peek() === "$" && cursor.peek(1) === "{") {
          cursor.advance(2);
          scanKotlinTemplateBlock(cursor, spans, true);
          continue;
        }
        cursor.pos++;
      }
      continue;
    }
    if (ch === '"') {
      cursor.pos++;
      while (!cursor.eof) {
        const sc = cursor.peek();
        if (sc === "\\") {
          cursor.advance(2);
          continue;
        }
        if (sc === '"') {
          cursor.pos++;
          break;
        }
        if (sc === "$" && cursor.peek(1) === "{") {
          cursor.advance(2);
          scanKotlinTemplateBlock(cursor, spans, true);
          continue;
        }
        if (isLineBreakChar(sc)) {
          break;
        }
        cursor.pos++;
      }
      continue;
    }
    if (ch === "'") {
      cursor.scanQuotedString("'", { escapeChar: "\\" });
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      cursor.pos++;
      continue;
    }
    if (ch === "}") {
      cursor.pos++;
      if (stopAtCloseBrace && braceDepth === 0) {
        return;
      }
      if (braceDepth > 0) braceDepth--;
      continue;
    }

    cursor.pos++;
  }
}

export const kotlinScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: true,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];
    scanKotlinTemplateBlock(cursor, spans, false);
    return spans;
  },
};

// ============================================================================
// Swift
// ============================================================================

function scanSwiftString(
  cursor: SourceCursor,
  spans: CommentSpan[],
  hashCount: number,
  triple: boolean,
): void {
  const quoteClose = (triple ? '"""' : '"') + "#".repeat(hashCount);
  const escPrefix = "\\" + "#".repeat(hashCount);
  const interpPrefix = escPrefix + "(";

  while (!cursor.eof) {
    if (cursor.startsWith(interpPrefix)) {
      cursor.advance(interpPrefix.length);
      scanSwiftCode(cursor, spans, true);
      continue;
    }
    if (cursor.startsWith(escPrefix)) {
      cursor.advance(escPrefix.length + 1);
      continue;
    }
    if (cursor.startsWith(quoteClose)) {
      cursor.advance(quoteClose.length);
      return;
    }
    if (!triple && isLineBreakChar(cursor.peek())) {
      return;
    }
    cursor.pos++;
  }
}

function scanSwiftCode(
  cursor: SourceCursor,
  spans: CommentSpan[],
  stopAtCloseParen: boolean,
): void {
  let parenDepth = 0;

  while (!cursor.eof) {
    const ch = cursor.peek();

    if (ch === "/" && cursor.peek(1) === "/") {
      spans.push(cursor.scanLineComment(2));
      continue;
    }
    if (ch === "/" && cursor.peek(1) === "*") {
      const span = cursor.scanNestedBlockComment("/*", "*/");
      if (span) spans.push(span);
      continue;
    }
    if (ch === "#") {
      let p = cursor.pos;
      while (p < cursor.length && cursor.source[p] === "#") p++;
      const hashCount = p - cursor.pos;
      if (cursor.source.startsWith('"""', p)) {
        cursor.pos = p + 3;
        scanSwiftString(cursor, spans, hashCount, true);
        continue;
      }
      if (cursor.source[p] === '"') {
        cursor.pos = p + 1;
        scanSwiftString(cursor, spans, hashCount, false);
        continue;
      }
    }
    if (cursor.startsWith('"""')) {
      cursor.advance(3);
      scanSwiftString(cursor, spans, 0, true);
      continue;
    }
    if (ch === '"') {
      cursor.pos++;
      scanSwiftString(cursor, spans, 0, false);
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

export const swiftScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: true,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];
    scanSwiftCode(cursor, spans, false);
    return spans;
  },
};

// ============================================================================
// Scala
// ============================================================================

export const scalaScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: true,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    cursor.skipShebang();
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanNestedBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (cursor.startsWith('"""')) {
        cursor.scanQuotedString('"""', {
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
        scanRustQuoteOrLifetime(cursor);
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};

// ============================================================================
// CSS & JSONC
// ============================================================================

export const cssScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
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

export const jsoncScanner: LanguageScanner = {
  multilineBlockCommentIsNewline: false,
  scan(source: string): CommentSpan[] {
    const cursor = new SourceCursor(source);
    const spans: CommentSpan[] = [];

    while (!cursor.eof) {
      const ch = cursor.peek();

      if (ch === "/" && cursor.peek(1) === "/") {
        spans.push(cursor.scanLineComment(2));
        continue;
      }
      if (ch === "/" && cursor.peek(1) === "*") {
        const span = cursor.scanBlockComment("/*", "*/");
        if (span) spans.push(span);
        continue;
      }
      if (ch === '"') {
        cursor.scanQuotedString('"', { escapeChar: "\\" });
        continue;
      }

      cursor.pos++;
    }

    return spans;
  },
};
