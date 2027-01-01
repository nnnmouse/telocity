/**
 * Comment-stripping contract, pinned as exact input/output strings grouped by
 * language family: alias/path/shebang resolution, each scanner's lexical
 * exclusions, and the reconstructor's line-ending and blank-line rules.
 *
 * Multi-line fixtures close their arrays with `""`, so the joined source and
 * expected text keep a trailing newline. Text assertions are exact `toBe`
 * matches, not substrings. Cases mix `filePath` selection with an explicit
 * `language`; the fail-safe cases expect the whole input back unchanged.
 *
 * The file is read-only and does not boot app state, so it runs in the shared
 * Vitest project.
 */
import { transformSync } from "esbuild";
import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

import {
  detectLanguageFromFilePath,
  detectLanguageFromShebang,
  getSupportedCommentLanguages,
  resolveCommentLanguage,
  resolveLanguageAlias,
  stripComments,
  stripCommentsWithInfo,
} from "../../src/libs/comments/index.ts";

describe("Comment stripping library", () => {
  describe("Language resolution & safety", () => {
    test("resolves all required languages via canonical names, aliases, and extensions", () => {
      const cases: Array<[string, string]> = [
        ["c", "c"],
        [".h", "c"],
        ["cpp", "cpp"],
        ["c++", "cpp"],
        [".hpp", "cpp"],
        ["java", "java"],
        ["csharp", "csharp"],
        ["c#", "csharp"],
        ["cs", "csharp"],
        ["ruby", "ruby"],
        ["rb", "ruby"],
        ["python", "python"],
        ["py", "python"],
        ["javascript", "javascript"],
        ["js", "javascript"],
        ["mjs", "javascript"],
        ["jsx", "jsx"],
        ["typescript", "typescript"],
        ["ts", "typescript"],
        ["tsx", "tsx"],
        ["rust", "rust"],
        ["rs", "rust"],
        ["bash", "bash"],
        ["sh", "bash"],
        ["zsh", "bash"],
        ["powershell", "powershell"],
        ["pwsh", "powershell"],
        ["ps1", "powershell"],
        ["scheme", "scheme"],
        ["scm", "scheme"],
        ["rkt", "scheme"],
        ["lisp", "lisp"],
        ["common-lisp", "lisp"],
        ["elisp", "elisp"],
        ["clojure", "clojure"],
        ["clj", "clojure"],
        ["zig", "zig"],
      ];

      for (const [input, expected] of cases) {
        expect(resolveLanguageAlias(input)).toBe(expected);
      }
      // A floor, not the registry: adding a language needs no update here.
      expect(getSupportedCommentLanguages().length).toBeGreaterThanOrEqual(14);
    });

    test("detects languages from file paths and special filenames without risky collisions", () => {
      expect(detectLanguageFromFilePath("src/main.ts")).toBe("typescript");
      expect(detectLanguageFromFilePath("src/App.tsx")).toBe("tsx");
      expect(detectLanguageFromFilePath("/repo/Rakefile")).toBe("ruby");
      expect(detectLanguageFromFilePath("/home/user/.bashrc")).toBe("bash");
      expect(detectLanguageFromFilePath("module.psm1")).toBe("powershell");
      expect(detectLanguageFromFilePath("build.zig")).toBe("zig");

      // Non-code or ambiguous extensions must NOT be guessed
      expect(detectLanguageFromFilePath("notes.txt")).toBeNull();
      expect(detectLanguageFromFilePath("README.md")).toBeNull();
      expect(detectLanguageFromFilePath("data.json")).toBeNull();
      expect(detectLanguageFromFilePath("kernel.cl")).toBeNull();
      expect(detectLanguageFromFilePath("doc.ps")).toBeNull();
    });

    test("detects languages from line-1 shebangs", () => {
      expect(detectLanguageFromShebang("#!/bin/bash\necho hi")).toBe("bash");
      expect(
        detectLanguageFromShebang("#!/usr/bin/env python3.12\nx = 1"),
      ).toBe("python");
      expect(
        detectLanguageFromShebang("#!/usr/bin/env node\nconst x = 1;"),
      ).toBe("javascript");
      expect(
        detectLanguageFromShebang("#!/usr/bin/env -S deno run\nconst x = 1;"),
      ).toBe("typescript");
      expect(detectLanguageFromShebang("#!/usr/bin/env ruby\nputs 1")).toBe(
        "ruby",
      );
      expect(detectLanguageFromShebang("#!/usr/bin/env pwsh\n$x = 1")).toBe(
        "powershell",
      );
      expect(detectLanguageFromShebang("#!/usr/bin/env bb\n(+ 1 2)")).toBe(
        "clojure",
      );
      expect(detectLanguageFromShebang("#!/usr/bin/env guile\n(+ 1 2)")).toBe(
        "scheme",
      );
      expect(detectLanguageFromShebang("plain text")).toBeNull();
    });

    test("leaves unrecognized files completely untouched", () => {
      const text =
        "# Heading\nSee https://example.com // keep\n; keep\n/* keep */\n";
      const result = stripCommentsWithInfo(text, { filePath: "notes.txt" });
      expect(result.language).toBeNull();
      expect(result.strippedCount).toBe(0);
      expect(result.text).toBe(text);

      expect(
        resolveCommentLanguage({ filePath: "README.md", content: text }),
      ).toBeNull();
    });
  });

  describe("C and C++", () => {
    test("strips C line/block comments safely while protecting strings, chars, and preprocessor", () => {
      const src = [
        "#include <stdio.h>",
        "/* Header comment",
        "   spanning lines */",
        "int main(void) {",
        "  // standalone comment",
        '  const char *url = "https://example.com/*not*/"; // trailing comment',
        "  char slash = '/';",
        "  char quote = '\\'';",
        "  int/*inline*/x = 1 +/*sep*/+ 2;",
        "  return x;",
        "}",
        "",
      ].join("\n");

      const expected = [
        "#include <stdio.h>",
        "int main(void) {",
        '  const char *url = "https://example.com/*not*/";',
        "  char slash = '/';",
        "  char quote = '\\'';",
        "  int x = 1 + + 2;",
        "  return x;",
        "}",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "main.c" })).toBe(expected);
    });

    test("handles C/C++ backslash-spliced line comments and multi-line macro block comments", () => {
      const src = [
        "#define SUM 1 /*",
        "  multiline macro comment",
        "*/ + 2",
        "int a = 1; // spliced comment \\",
        "still in comment",
        "int b = 2;",
        "",
      ].join("\n");

      const expected = [
        "#define SUM 1 + 2",
        "int a = 1;",
        "int b = 2;",
        "",
      ].join("\n");

      expect(stripComments(src, { language: "c" })).toBe(expected);
    });

    test("handles C++ raw strings and numeric digit separators", () => {
      const src = [
        'const char* r1 = R"(https://a.b /* not */ \\" // not)"; // strip me',
        'const char* r2 = R"END( ) " // not a comment )END";',
        'const auto u8s = u8R"tag(/* keep */)tag"; /* strip */',
        "int big = 1'000'000; // strip after digit separator",
        "int hex = 0xDE'AD'BE'EF; /* strip */",
        "switch (c) { case 1:'/' : break; }",
        "",
      ].join("\n");

      const expected = [
        'const char* r1 = R"(https://a.b /* not */ \\" // not)";',
        'const char* r2 = R"END( ) " // not a comment )END";',
        'const auto u8s = u8R"tag(/* keep */)tag";',
        "int big = 1'000'000;",
        "int hex = 0xDE'AD'BE'EF;",
        "switch (c) { case 1:'/' : break; }",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "app.cpp" })).toBe(expected);
    });

    test("fail-safe: does not delete rest of file on unterminated block comment", () => {
      const src = "int x = 1;\n/* unterminated\nint y = 2;\n";
      expect(stripComments(src, { language: "c" })).toBe(src);
    });
  });

  describe("Java", () => {
    test("strips comments while preserving Java 15+ text blocks and strings", () => {
      const src = [
        "/** Javadoc comment */",
        "class Demo {",
        "  // line comment",
        '  String s = "http://example.com /* keep */";',
        '  String block = """',
        "    // not a comment inside text block",
        "    /* also not a comment */",
        '    \\"\\"\\" still inside',
        '    """; // real comment',
        "  char c = '/';",
        "}",
        "",
      ].join("\n");

      const expected = [
        "class Demo {",
        '  String s = "http://example.com /* keep */";',
        '  String block = """',
        "    // not a comment inside text block",
        "    /* also not a comment */",
        '    \\"\\"\\" still inside',
        '    """;',
        "  char c = '/';",
        "}",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "Demo.java" })).toBe(expected);
    });
  });

  describe("C#", () => {
    test("handles verbatim, interpolated, format specifiers, and C# 11 raw strings", () => {
      const src = [
        "/// <summary>XML doc</summary>",
        'var p = @"C:\\temp\\"; // real comment after trailing backslash',
        'var v = @"say ""// not a comment"""; // real',
        'var i = $"hello {"// not a comment"} world"; // real',
        'var iv = $@"C:\\dir\\{name} ""/* not */"""; /* block */',
        'var fmt = $"{now:yyyy//MM/dd}"; // real after format spec',
        'var tern = $"{(ok ? "//" : "/*")}"; // real after ternary',
        'var raw = """',
        "  // not a comment",
        "  /* not a comment */",
        '  """; // real after raw',
        'var iraw = $$"""{{x}} // not a comment"""; // real',
        "",
      ].join("\n");

      const expected = [
        'var p = @"C:\\temp\\";',
        'var v = @"say ""// not a comment""";',
        'var i = $"hello {"// not a comment"} world";',
        'var iv = $@"C:\\dir\\{name} ""/* not */""";',
        'var fmt = $"{now:yyyy//MM/dd}";',
        'var tern = $"{(ok ? "//" : "/*")}";',
        'var raw = """',
        "  // not a comment",
        "  /* not a comment */",
        '  """;',
        'var iraw = $$"""{{x}} // not a comment""";',
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "Program.cs" })).toBe(expected);
    });
  });

  describe("JavaScript, TypeScript, JSX, and TSX", () => {
    test("preserves shebang, regex literals, template literals, division, and ASI line breaks", () => {
      const src = [
        "#!/usr/bin/env node",
        "// module comment",
        'const url = "https://example.com/a/*b*/"; // trailing',
        "const re1 = /https?:\\/\\/[^/]+/g; // after regex",
        "const re2 = /[/]\\/\\*not\\*\\//i;",
        "if (ok) /a\\/\\/b/.test(url);",
        "const ratio = (a + b) / 2; // division after paren",
        "const avg = sum() / count; // division after call",
        'const tpl = `hello ${/* strip */ "/* keep */" + `inner // keep`} // keep`;',
        "function f() {",
        "  return /*",
        "    ASI newline must be preserved",
        "  */ 42;",
        "}",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env node",
        'const url = "https://example.com/a/*b*/";',
        "const re1 = /https?:\\/\\/[^/]+/g;",
        "const re2 = /[/]\\/\\*not\\*\\//i;",
        "if (ok) /a\\/\\/b/.test(url);",
        "const ratio = (a + b) / 2;",
        "const avg = sum() / count;",
        'const tpl = `hello ${ "/* keep */" + `inner // keep`} // keep`;',
        "function f() {",
        "  return",
        "42;",
        "}",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "index.ts" })).toBe(expected);
      expect(
        stripComments("const z = a -/*c*/ -b;\n", { language: "js" }),
      ).toBe("const z = a - -b;\n");
    });

    test("protects JSX/TSX child text and removes comment-only JSX braces cleanly", () => {
      const src = [
        "const id = <T,>(x: T): T => x; // generic arrow",
        "const ext = <T extends string>(x: T) => x; // constrained generic",
        "export function View() {",
        "  // component comment",
        "  return (",
        '    <div /* attr comment */ title="https://example.com">',
        "      Visit https://example.com /* literal jsx text */",
        "      {/* jsx comment */}",
        "      {value /* keep expr */}",
        "      <>",
        "        // literal text inside fragment",
        "        {/* strip fragment comment */}",
        "      </>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n");

      const expected = [
        "const id = <T,>(x: T): T => x;",
        "const ext = <T extends string>(x: T) => x;",
        "export function View() {",
        "  return (",
        '    <div title="https://example.com">',
        "      Visit https://example.com /* literal jsx text */",
        "      {value }",
        "      <>",
        "        // literal text inside fragment",
        "      </>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "View.tsx" })).toBe(expected);
    });
  });

  describe("Rust", () => {
    test("handles nested block comments, raw strings, lifetimes, char literals, and attributes", () => {
      const src = [
        "#![allow(unused)]",
        "/// doc comment",
        "/* outer /* inner */ still comment */",
        "fn greet<'a>(name: &'a str) -> char {",
        '    let raw = r#"// not a comment /* also not */"#; // real',
        '    let bytes = br##"quote "# still raw // not"##;',
        "    let c1 = '/';",
        "    let c2 = '\\'';",
        "    let emoji = '🦀'; // unicode char",
        "    c1",
        "}",
        "",
      ].join("\n");

      const expected = [
        "#![allow(unused)]",
        "fn greet<'a>(name: &'a str) -> char {",
        '    let raw = r#"// not a comment /* also not */"#;',
        '    let bytes = br##"quote "# still raw // not"##;',
        "    let c1 = '/';",
        "    let c2 = '\\'';",
        "    let emoji = '🦀';",
        "    c1",
        "}",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "lib.rs" })).toBe(expected);
    });

    test("fail-safe on unterminated nested block comment in Rust", () => {
      const src = "let x = 1;\n/* outer /* inner */\nlet y = 2;\n";
      expect(stripComments(src, { language: "rust" })).toBe(src);
    });
  });

  describe("Python", () => {
    test("preserves shebang, docstrings, raw strings, and f-string format specifiers", () => {
      const src = [
        "#!/usr/bin/env python3",
        "# top comment",
        "def greet(d, x):",
        '    """Docstring with # not a comment."""',
        '    s = "http://example.com#anchor"  # trailing comment',
        '    r1 = r"escaped \\" # still inside raw"',
        '    r2 = r"ends with backslash \\\\"  # real comment',
        '    f1 = f"val={d["# keep"]} hex={x:#x}"  # real after f-string',
        "    return s",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env python3",
        "def greet(d, x):",
        '    """Docstring with # not a comment."""',
        '    s = "http://example.com#anchor"',
        '    r1 = r"escaped \\" # still inside raw"',
        '    r2 = r"ends with backslash \\\\"',
        '    f1 = f"val={d["# keep"]} hex={x:#x}"',
        "    return s",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "script.py" })).toBe(expected);
    });
  });

  describe("Ruby", () => {
    test("handles =begin/=end, interpolation, percent literals, char literals, globals, regex, and heredocs", () => {
      const src = [
        "#!/usr/bin/env ruby",
        "=begin",
        "Embedded block documentation",
        "=end",
        "# line comment",
        's = "hello #{"# not a comment"} world" # trailing',
        "c = ?# # char literal hash",
        'g = $" # global loaded features',
        "p1 = %q(a (b # not) c) # nested percent literal",
        "p2 = %q#hello world# # hash-delimited percent literal",
        "re = %r{foo/bar # not}i # percent regex",
        "puts /foo#bar/ # regex arg",
        "x %= 2 # modulo assign",
        "arr<<elem # append not heredoc",
        "doc = <<~'SQL'",
        "  # inside heredoc is NOT a comment",
        "  SELECT 1;",
        "SQL",
        "puts doc # done",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env ruby",
        's = "hello #{"# not a comment"} world"',
        "c = ?#",
        'g = $"',
        "p1 = %q(a (b # not) c)",
        "p2 = %q#hello world#",
        "re = %r{foo/bar # not}i",
        "puts /foo#bar/",
        "x %= 2",
        "arr<<elem",
        "doc = <<~'SQL'",
        "  # inside heredoc is NOT a comment",
        "  SELECT 1;",
        "SQL",
        "puts doc",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "app.rb" })).toBe(expected);
    });
  });

  describe("Bash / Shell", () => {
    test("respects shell word-boundary # rules, expansions, quotes, arithmetic, and heredocs", () => {
      const src = [
        "#!/usr/bin/env bash",
        "# full-line comment",
        "echo foo#bar # trailing comment",
        "url=https://example.com#section",
        "echo $# ${#url} ${url##*/} # parameter expansions",
        "n=$(( (1 + 2) + 16#ff )) # arithmetic base literal",
        'echo "\\# escaped" \\#also_escaped # comment',
        "single='# not a comment'",
        "ansi=$'it\\'s # not a comment'",
        'nested="$(echo "# not a comment")" # after subshell',
        "sub=$(",
        "  # comment inside command substitution",
        '  echo "# keep"',
        ")",
        'grep "# keep" <<< "# here-string" # after here-string',
        "cat <<-'EOF'",
        "	# not a comment inside heredoc",
        "	EOF",
        "echo done # end",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env bash",
        "echo foo#bar",
        "url=https://example.com#section",
        "echo $# ${#url} ${url##*/}",
        "n=$(( (1 + 2) + 16#ff ))",
        'echo "\\# escaped" \\#also_escaped',
        "single='# not a comment'",
        "ansi=$'it\\'s # not a comment'",
        'nested="$(echo "# not a comment")"',
        "sub=$(",
        '  echo "# keep"',
        ")",
        'grep "# keep" <<< "# here-string"',
        "cat <<-'EOF'",
        "	# not a comment inside heredoc",
        "	EOF",
        "echo done",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "deploy.sh" })).toBe(expected);
    });
  });

  describe("PowerShell", () => {
    test("handles <# #>, #Requires, backtick escapes, here-strings, doubled quotes, and braced vars", () => {
      const src = [
        "#!/usr/bin/env pwsh",
        "#Requires -Version 7.0",
        "<#",
        "  Block comment",
        "#>",
        "# standalone comment",
        '$path = "C:\\temp\\" # backslash is NOT escape',
        '$dq = "say `"# not`" and ""# not""" # after dq',
        '$sub = "val $("not # comment")" # after subexpr',
        "$sq = 'it''s # not\\' # after sq",
        "${my#var} = 1 # braced var",
        "Write-Host `#notcomment http://example.com#frag # trailing",
        "$sum = 1 <#",
        "  multiline inline block comment",
        "#> + 2",
        "$here = @'",
        "# not a comment in here-string",
        "'@",
        '$here2 = @"',
        "# also not a comment",
        '"@',
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env pwsh",
        "#Requires -Version 7.0",
        '$path = "C:\\temp\\"',
        '$dq = "say `"# not`" and ""# not"""',
        '$sub = "val $("not # comment")"',
        "$sq = 'it''s # not\\'",
        "${my#var} = 1",
        "Write-Host `#notcomment http://example.com#frag",
        "$sum = 1 + 2",
        "$here = @'",
        "# not a comment in here-string",
        "'@",
        '$here2 = @"',
        "# also not a comment",
        '"@',
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "build.ps1" })).toBe(expected);
    });
  });

  describe("Scheme, Common Lisp, Emacs Lisp, and Clojure", () => {
    test("Scheme: strips ; and nested #| |# while protecting strings, pipe symbols, and #\\ chars", () => {
      const src = [
        "#!/usr/bin/env guile",
        "#| outer #| inner |# still comment |#",
        "; line comment",
        '(define s "; not #| not |#") ; trailing',
        "(define sym '|pipe ; #\\| symbol|)",
        '(define chars (list #\\; #\\" #\\| #\\\\ #\\space)) ; chars',
        "(null? chars) ; predicate ending in ?",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env guile",
        '(define s "; not #| not |#")',
        "(define sym '|pipe ; #\\| symbol|)",
        '(define chars (list #\\; #\\" #\\| #\\\\ #\\space))',
        "(null? chars)",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "lib.scm" })).toBe(expected);
    });

    test("Common Lisp: handles single-escape \\ in symbols", () => {
      const src = [
        "#| block |#",
        "(defparameter foo\\;bar #\\;) ; real comment",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "app.lisp" })).toBe(
        "(defparameter foo\\;bar #\\;)\n",
      );
    });

    test("Emacs Lisp: handles ? char literals and does not strip #| |#", () => {
      const src = [
        ";; elisp comment",
        '(list ?; ?" ?\\; ?\\C-x) ; trailing',
        '(message "; keep")',
        "",
      ].join("\n");

      const expected = [
        '(list ?; ?" ?\\; ?\\C-x)',
        '(message "; keep")',
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "init.el" })).toBe(expected);
    });

    test('Clojure: strips ; while protecting #"regex", \\chars, and (comment ...)', () => {
      const src = [
        "#!/usr/bin/env bb",
        ";; clojure comment",
        '(def re #"foo;bar \\"baz\\"") ; trailing',
        '(def chars [\\; \\" \\\\ \\newline]) ; chars',
        "(def keep (comment not-a-lexical-comment))",
        "",
      ].join("\n");

      const expected = [
        "#!/usr/bin/env bb",
        '(def re #"foo;bar \\"baz\\"")',
        '(def chars [\\; \\" \\\\ \\newline])',
        "(def keep (comment not-a-lexical-comment))",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "core.clj" })).toBe(expected);
    });
  });

  describe("Zig", () => {
    test('strips // only, never /* */, and preserves \\\\ multiline strings and @"..." identifiers', () => {
      const src = [
        "/// doc comment",
        'const std = @import("std"); // import',
        "const multi =",
        "    \\\\hello // not a comment",
        "    \\\\world",
        ";",
        'const @"ident // keep" = "/* keep */ // keep";',
        "const c = '/';",
        "",
      ].join("\n");

      const expected = [
        'const std = @import("std");',
        "const multi =",
        "    \\\\hello // not a comment",
        "    \\\\world",
        ";",
        'const @"ident // keep" = "/* keep */ // keep";',
        "const c = '/';",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "main.zig" })).toBe(expected);
    });
  });

  describe("Additional supported languages", () => {
    test("Go preserves raw backtick strings and ASI newlines", () => {
      const src = [
        "package main",
        "// comment",
        "const raw = `// not comment\n/* not comment */` // strip",
        "func f() int { return /*\n*/ 1 }",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "main.go" })).toBe(
        "package main\nconst raw = `// not comment\n/* not comment */`\nfunc f() int { return\n1 }\n",
      );
    });

    test("Lua handles long bracket comments and long bracket strings", () => {
      const src = [
        "--[=[ long",
        "comment ]=]",
        "local s = [==[ -- not a comment ]==] -- trailing",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "init.lua" })).toBe(
        "local s = [==[ -- not a comment ]==]\n",
      );
    });

    test("SQL handles --, nested /* */, doubled quotes, and dollar quoting", () => {
      const src = [
        "-- header",
        "/* outer /* inner */ end */",
        "SELECT 'it''s -- not', $tag$/* not */ -- not$tag$ FROM t; -- trailing",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "query.sql" })).toBe(
        "SELECT 'it''s -- not', $tag$/* not */ -- not$tag$ FROM t;\n",
      );
    });

    test("CSS strips /* */ only and preserves unquoted url(https://...)", () => {
      const src = [
        "/* banner */",
        ".bg { background: url(https://example.com/a.png); /* inline */ }",
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "style.css" })).toBe(
        ".bg { background: url(https://example.com/a.png); }\n",
      );
    });

    test("TOML handles # comments and literal vs basic multiline strings", () => {
      const src = [
        "# config",
        "a = '''# literal \\''' # trailing",
        'b = """# basic""" # trailing',
        "",
      ].join("\n");

      expect(stripComments(src, { filePath: "config.toml" })).toBe(
        "a = '''# literal \\'''\nb = \"\"\"# basic\"\"\"\n",
      );
    });

    test("Kotlin, Swift, Scala, and JSONC strip comments safely", () => {
      expect(
        stripComments(
          '/* /* nested */ */\nval s = """// not""" + "${"// not"}" // strip\n',
          { filePath: "Main.kt" },
        ),
      ).toBe('val s = """// not""" + "${"// not"}"\n');

      expect(
        stripComments(
          '/* /* nested */ */\nlet s = #"// not \\#(x)"# // strip\n',
          { filePath: "Main.swift" },
        ),
      ).toBe('let s = #"// not \\#(x)"#\n');

      expect(
        stripComments(
          '/* /* nested */ */\nval sym = \'foo // strip\nval raw = """// not"""\n',
          { filePath: "Main.scala" },
        ),
      ).toBe('val sym = \'foo\nval raw = """// not"""\n');

      expect(
        stripComments('{\n  // comment\n  "url": "https://a.b" /* c */\n}\n', {
          filePath: "settings.jsonc",
        }),
      ).toBe('{\n  "url": "https://a.b"\n}\n');
    });
  });

  describe("Reconstructor line-ending and whitespace invariants", () => {
    test("preserves CRLF line endings and existing non-comment blank lines", () => {
      const src =
        "const a = 1;\r\n\r\n// removed line\r\nconst b = 2; // trail\r\n";
      const expected = "const a = 1;\r\n\r\nconst b = 2;\r\n";
      expect(stripComments(src, { language: "js" })).toBe(expected);
    });

    test("handles comment-only input, empty input, and adjacent inline block comments", () => {
      expect(stripComments("", { language: "ts" })).toBe("");
      expect(stripComments("// only comment", { language: "ts" })).toBe("");
      expect(stripComments("a/*c1*//*c2*/b;\n", { language: "c" })).toBe(
        "a b;\n",
      );
      expect(stripComments("  /* lead */ return 0;\n", { language: "c" })).toBe(
        "  return 0;\n",
      );
    });
  });

  /**
   * Real-source smoke test over fixed repo-relative paths, so it assumes the
   * suite runs from the repository root. esbuild only parses the stripped text
   * and a second strip must be a fixed point: syntax and idempotency, not
   * semantic preservation.
   */
  describe("Real-world codebase stress test", () => {
    test("strips comments from complex project TypeScript files while preserving valid syntax", async () => {
      const files = [
        "src/libs/comments/languages/cLike.ts",
        "src/libs/comments/languages/hashLike.ts",
        "src/libs/comments/languages/lispLike.ts",
        "src/libs/comments/reconstruct.ts",
        "src/libs/LLM/LLMOutputStreamer.ts",
        "src/libs/LLM/LLMIOutils.ts",
        "src/commands/txt/mergecommand.ts",
        "src/commands/txt/stripcommand.ts",
      ];

      for (const filePath of files) {
        const original = await readFile(filePath, "utf-8");
        const result = stripCommentsWithInfo(original, { filePath });
        expect(result.language).toBe("typescript");
        // Must compile cleanly with esbuild's TypeScript parser after stripping comments
        expect(() =>
          transformSync(result.text, { loader: "ts", sourcefile: filePath }),
        ).not.toThrow();
        // Stripping twice must be idempotent
        expect(stripComments(result.text, { filePath })).toBe(result.text);
      }
    });
  });
});
