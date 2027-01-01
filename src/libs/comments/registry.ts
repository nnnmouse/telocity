import path from "node:path";

import type { CommentLanguage, LanguageScanner } from "./types.ts";

import {
  cScanner,
  cppScanner,
  csharpScanner,
  cssScanner,
  goScanner,
  javaScanner,
  javascriptScanner,
  jsoncScanner,
  jsxScanner,
  kotlinScanner,
  rustScanner,
  scalaScanner,
  swiftScanner,
  tsxScanner,
  typescriptScanner,
  zigScanner,
} from "./languages/cLike.ts";
import {
  bashScanner,
  powershellScanner,
  pythonScanner,
  rubyScanner,
  tomlScanner,
} from "./languages/hashLike.ts";
import {
  clojureScanner,
  elispScanner,
  lispScanner,
  luaScanner,
  schemeScanner,
  sqlScanner,
} from "./languages/lispLike.ts";

const SCANNERS: Record<CommentLanguage, LanguageScanner> = {
  c: cScanner,
  cpp: cppScanner,
  java: javaScanner,
  csharp: csharpScanner,
  javascript: javascriptScanner,
  typescript: typescriptScanner,
  jsx: jsxScanner,
  tsx: tsxScanner,
  rust: rustScanner,
  python: pythonScanner,
  ruby: rubyScanner,
  bash: bashScanner,
  powershell: powershellScanner,
  scheme: schemeScanner,
  lisp: lispScanner,
  elisp: elispScanner,
  clojure: clojureScanner,
  zig: zigScanner,
  go: goScanner,
  kotlin: kotlinScanner,
  swift: swiftScanner,
  scala: scalaScanner,
  lua: luaScanner,
  sql: sqlScanner,
  toml: tomlScanner,
  css: cssScanner,
  jsonc: jsoncScanner,
};

export const SUPPORTED_COMMENT_LANGUAGES: readonly CommentLanguage[] =
  Object.keys(SCANNERS) as CommentLanguage[];

const ALIAS_MAP = new Map<string, CommentLanguage>([
  // C
  ["c", "c"],
  ["h", "c"],
  // C++
  ["cpp", "cpp"],
  ["c++", "cpp"],
  ["cc", "cpp"],
  ["cxx", "cpp"],
  ["hpp", "cpp"],
  ["hh", "cpp"],
  ["hxx", "cpp"],
  ["h++", "cpp"],
  ["ipp", "cpp"],
  ["tpp", "cpp"],
  ["inl", "cpp"],
  ["ixx", "cpp"],
  ["cppm", "cpp"],
  ["cplusplus", "cpp"],
  // Java
  ["java", "java"],
  // C#
  ["csharp", "csharp"],
  ["c#", "csharp"],
  ["cs", "csharp"],
  ["csx", "csharp"],
  // JavaScript / JSX
  ["javascript", "javascript"],
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["node", "javascript"],
  ["jsx", "jsx"],
  // TypeScript / TSX
  ["typescript", "typescript"],
  ["ts", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["tsx", "tsx"],
  // Rust
  ["rust", "rust"],
  ["rs", "rust"],
  // Python
  ["python", "python"],
  ["py", "python"],
  ["py3", "python"],
  ["python3", "python"],
  ["pyw", "python"],
  ["pyi", "python"],
  // Ruby
  ["ruby", "ruby"],
  ["rb", "ruby"],
  ["rake", "ruby"],
  ["gemspec", "ruby"],
  // Bash / Shell
  ["bash", "bash"],
  ["sh", "bash"],
  ["shell", "bash"],
  ["zsh", "bash"],
  ["ksh", "bash"],
  ["ash", "bash"],
  ["dash", "bash"],
  // PowerShell
  ["powershell", "powershell"],
  ["pwsh", "powershell"],
  ["ps1", "powershell"],
  ["psm1", "powershell"],
  ["psd1", "powershell"],
  // Scheme
  ["scheme", "scheme"],
  ["scm", "scheme"],
  ["ss", "scheme"],
  ["sls", "scheme"],
  ["sld", "scheme"],
  ["racket", "scheme"],
  ["rkt", "scheme"],
  ["guile", "scheme"],
  // Common Lisp
  ["lisp", "lisp"],
  ["commonlisp", "lisp"],
  ["common-lisp", "lisp"],
  ["lsp", "lisp"],
  ["asd", "lisp"],
  // Emacs Lisp
  ["elisp", "elisp"],
  ["emacs-lisp", "elisp"],
  ["emacslisp", "elisp"],
  ["el", "elisp"],
  // Clojure
  ["clojure", "clojure"],
  ["clj", "clojure"],
  ["cljs", "clojure"],
  ["cljc", "clojure"],
  ["edn", "clojure"],
  ["babashka", "clojure"],
  ["bb", "clojure"],
  // Zig
  ["zig", "zig"],
  ["zon", "zig"],
  // Go
  ["go", "go"],
  ["golang", "go"],
  // Kotlin
  ["kotlin", "kotlin"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  // Swift
  ["swift", "swift"],
  // Scala
  ["scala", "scala"],
  ["sc", "scala"],
  // Lua
  ["lua", "lua"],
  // SQL
  ["sql", "sql"],
  ["psql", "sql"],
  ["plsql", "sql"],
  ["mysql", "sql"],
  ["sqlite", "sql"],
  // TOML
  ["toml", "toml"],
  // CSS
  ["css", "css"],
  // JSONC
  ["jsonc", "jsonc"],
]);

const EXTENSION_MAP = new Map<string, CommentLanguage>([
  [".c", "c"],
  [".h", "c"],
  [".cpp", "cpp"],
  [".cc", "cpp"],
  [".cxx", "cpp"],
  [".c++", "cpp"],
  [".hpp", "cpp"],
  [".hh", "cpp"],
  [".hxx", "cpp"],
  [".h++", "cpp"],
  [".ipp", "cpp"],
  [".tpp", "cpp"],
  [".inl", "cpp"],
  [".ixx", "cpp"],
  [".cppm", "cpp"],
  [".java", "java"],
  [".cs", "csharp"],
  [".csx", "csharp"],
  [".js", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".jsx", "jsx"],
  [".ts", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".tsx", "tsx"],
  [".rs", "rust"],
  [".py", "python"],
  [".pyw", "python"],
  [".pyi", "python"],
  [".rb", "ruby"],
  [".rake", "ruby"],
  [".gemspec", "ruby"],
  [".sh", "bash"],
  [".bash", "bash"],
  [".zsh", "bash"],
  [".ksh", "bash"],
  [".ash", "bash"],
  [".dash", "bash"],
  [".ps1", "powershell"],
  [".psm1", "powershell"],
  [".psd1", "powershell"],
  [".scm", "scheme"],
  [".ss", "scheme"],
  [".sls", "scheme"],
  [".sld", "scheme"],
  [".rkt", "scheme"],
  [".lisp", "lisp"],
  [".lsp", "lisp"],
  [".asd", "lisp"],
  [".el", "elisp"],
  [".clj", "clojure"],
  [".cljs", "clojure"],
  [".cljc", "clojure"],
  [".edn", "clojure"],
  [".zig", "zig"],
  [".zon", "zig"],
  [".go", "go"],
  [".kt", "kotlin"],
  [".kts", "kotlin"],
  [".swift", "swift"],
  [".scala", "scala"],
  [".sc", "scala"],
  [".lua", "lua"],
  [".sql", "sql"],
  [".toml", "toml"],
  [".css", "css"],
  [".jsonc", "jsonc"],
]);

const FILENAME_MAP = new Map<string, CommentLanguage>([
  ["rakefile", "ruby"],
  ["gemfile", "ruby"],
  ["guardfile", "ruby"],
  ["podfile", "ruby"],
  ["vagrantfile", "ruby"],
  ["fastfile", "ruby"],
  ["appfile", "ruby"],
  ["brewfile", "ruby"],
  [".bashrc", "bash"],
  [".bash_profile", "bash"],
  [".bash_logout", "bash"],
  [".zshrc", "bash"],
  [".zprofile", "bash"],
  [".zshenv", "bash"],
  [".profile", "bash"],
  [".kshrc", "bash"],
]);

const SHEBANG_MAP = new Map<string, CommentLanguage>([
  ["sh", "bash"],
  ["bash", "bash"],
  ["zsh", "bash"],
  ["ksh", "bash"],
  ["ash", "bash"],
  ["dash", "bash"],
  ["python", "python"],
  ["python2", "python"],
  ["python3", "python"],
  ["pypy", "python"],
  ["pypy3", "python"],
  ["ruby", "ruby"],
  ["jruby", "ruby"],
  ["node", "javascript"],
  ["nodejs", "javascript"],
  ["deno", "typescript"],
  ["bun", "typescript"],
  ["tsx", "typescript"],
  ["ts-node", "typescript"],
  ["pwsh", "powershell"],
  ["powershell", "powershell"],
  ["racket", "scheme"],
  ["guile", "scheme"],
  ["scheme", "scheme"],
  ["csi", "scheme"],
  ["gosh", "scheme"],
  ["chez", "scheme"],
  ["mit-scheme", "scheme"],
  ["sbcl", "lisp"],
  ["clisp", "lisp"],
  ["ccl", "lisp"],
  ["ecl", "lisp"],
  ["abcl", "lisp"],
  ["bb", "clojure"],
  ["clojure", "clojure"],
  ["lua", "lua"],
  ["luajit", "lua"],
  ["swift", "swift"],
  ["kotlin", "kotlin"],
  ["kscript", "kotlin"],
  ["scala", "scala"],
  ["scala-cli", "scala"],
]);

export function getScannerForLanguage(
  language: CommentLanguage,
): LanguageScanner {
  return SCANNERS[language];
}

/**
 * Returns the supported languages in `SCANNERS` declaration order. That order
 * is user-visible: `strip -l` completions and the unsupported-language error
 * list follow it, so append new languages instead of reordering.
 */
export function getSupportedCommentLanguages(): readonly CommentLanguage[] {
  return SUPPORTED_COMMENT_LANGUAGES;
}

/**
 * Normalizes an explicit language token (trimmed, lowercased, leading dots
 * stripped) through `ALIAS_MAP`, which covers canonical names, extensions, and
 * common spellings (`ts`, `.py`, `c++`, `emacs-lisp`). Unknown input returns
 * `null`; nothing is guessed from the value.
 */
export function resolveLanguageAlias(input: string): CommentLanguage | null {
  const normalized = input.trim().toLowerCase().replace(/^\.+/, "");
  if (!normalized) return null;
  return ALIAS_MAP.get(normalized) ?? null;
}

/**
 * Detects a language from a path: filename table first (`Rakefile`,
 * `.bashrc`), then the lowercased extension. Matching is exact and ambiguous
 * extensions resolve one way (`.h` is C, `.mts` is TypeScript); unknown paths
 * return `null`.
 */
export function detectLanguageFromFilePath(
  filePath: string,
): CommentLanguage | null {
  const trimmed = filePath.trim();
  if (!trimmed) return null;

  const base = path.basename(trimmed).toLowerCase();
  const byName = FILENAME_MAP.get(base);
  if (byName) return byName;

  const ext = path.extname(base).toLowerCase();
  if (!ext) return null;
  return EXTENSION_MAP.get(ext) ?? null;
}

/**
 * Detects a language from a first-line shebang.
 *
 * Only a literal `#!` at the start of the content is recognized (no BOM or
 * leading blank-line tolerance). `env` indirection is followed, skipping
 * `-S`-style flags and `NAME=value` arguments; the interpreter basename is
 * lowercased, an `.exe` suffix dropped, and a trailing version (`python3.12`,
 * `lua5.4`) stripped before the `SHEBANG_MAP` lookup.
 */
export function detectLanguageFromShebang(
  content: string,
): CommentLanguage | null {
  if (!content.startsWith("#!")) return null;
  let end = content.indexOf("\n");
  if (end === -1) end = content.length;
  const line = content.slice(2, end).replace(/\r$/, "").trim();
  if (!line) return null;

  const tokens = line.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  let interpreter = path.posix.basename(tokens[0]!.replace(/\\/g, "/"));
  if (interpreter === "env") {
    interpreter = "";
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith("-") || tok.includes("=")) {
        continue;
      }
      interpreter = path.posix.basename(tok.replace(/\\/g, "/"));
      break;
    }
  }

  if (!interpreter) return null;
  const lower = interpreter.toLowerCase().replace(/\.exe$/, "");

  const direct = SHEBANG_MAP.get(lower);
  if (direct) return direct;

  // Handle versioned interpreter names like python3.12, ruby3.3, lua5.4, bash5
  const strippedVersion = lower.replace(/[0-9]+(?:\.[0-9]+)*$/, "");
  return SHEBANG_MAP.get(strippedVersion) ?? null;
}

/**
 * Resolves the language for comment stripping: explicit `language` first, then
 * file path, then a shebang.
 *
 * An explicit but unknown language short-circuits to `null`: it suppresses the
 * file-path and shebang fallbacks, so callers strip nothing. The CLI validates
 * `-l` up front; library callers treat `null` as "leave the source untouched".
 */
export function resolveCommentLanguage(input: {
  language?: string;
  filePath?: string;
  content?: string;
}): CommentLanguage | null {
  if (input.language !== undefined && input.language.trim() !== "") {
    return resolveLanguageAlias(input.language);
  }
  if (input.filePath) {
    const byPath = detectLanguageFromFilePath(input.filePath);
    if (byPath) return byPath;
  }
  if (input.content) {
    const byShebang = detectLanguageFromShebang(input.content);
    if (byShebang) return byShebang;
  }
  return null;
}
