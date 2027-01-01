import type {
  CommentLanguage,
  CommentSpan,
  CommentStripOptions,
  CommentStripResult,
} from "./types.ts";

import { removeCommentSpans } from "./reconstruct.ts";
import {
  SUPPORTED_COMMENT_LANGUAGES,
  detectLanguageFromFilePath,
  detectLanguageFromShebang,
  getScannerForLanguage,
  getSupportedCommentLanguages,
  resolveCommentLanguage,
  resolveLanguageAlias,
} from "./registry.ts";

export type {
  CommentLanguage,
  CommentSpan,
  CommentStripOptions,
  CommentStripResult,
  LanguageScanner,
} from "./types.ts";

export {
  SUPPORTED_COMMENT_LANGUAGES,
  detectLanguageFromFilePath,
  detectLanguageFromShebang,
  getSupportedCommentLanguages,
  removeCommentSpans,
  resolveCommentLanguage,
  resolveLanguageAlias,
};

/**
 * Scans `source` for comment spans using the language-specific lexical scanner.
 */
export function scanComments(
  source: string,
  language: CommentLanguage,
): CommentSpan[] {
  if (source.length === 0) return [];
  const scanner = getScannerForLanguage(language);
  return scanner.scan(source);
}

/**
 * Strips comments from `source` and returns both the stripped output and metadata.
 *
 * Safety invariant: if no supported language can be resolved from `options.language`,
 * `options.filePath`, or a line-1 shebang, `source` is returned completely untouched.
 */
export function stripCommentsWithInfo(
  source: string,
  options: CommentStripOptions = {},
): CommentStripResult {
  const language = resolveCommentLanguage({
    language: options.language,
    filePath: options.filePath,
    content: source,
  });

  if (!language || source.length === 0) {
    return {
      text: source,
      language,
      strippedCount: 0,
    };
  }

  const scanner = getScannerForLanguage(language);
  const spans = scanner.scan(source);
  if (spans.length === 0) {
    return {
      text: source,
      language,
      strippedCount: 0,
    };
  }

  const text = removeCommentSpans(source, spans, {
    multilineBlockCommentIsNewline: scanner.multilineBlockCommentIsNewline,
  });

  return {
    text,
    language,
    strippedCount: spans.length,
  };
}

/**
 * Strips comments from `source` when its language is recognized, returning
 * the original text unmodified if the language is unsupported or unknown.
 */
export function stripComments(
  source: string,
  options: CommentStripOptions = {},
): string {
  return stripCommentsWithInfo(source, options).text;
}
