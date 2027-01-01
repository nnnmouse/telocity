/* ⚠ MUST READ BEFORE EDITING ⚠
 * ARCHITECTURE AND DEVELOPMENT GUIDELINES FOR THE WEB COMPONENT PAGINATED READER
 *
 * 1. COMPONENT-DRIVEN ORCHESTRATION (paginatedreader.ts):
 *    Constructs the base HTML document. It bootstraps the entire application using a single
 *    unified root Custom Element: <telocity-reader></telocity-reader>.
 *
 * 2. SHADOW DOM STYLE ENCAPSULATION (paginatedreader.css.ts & Components):
 *    - Global Styles (paginatedreader.css.ts): Declares root CSS variables (themes, color tokens,
 *      and global layout parameters) that naturally cascade across shadow boundaries.
 *    - Scoped Styles: Component-specific layouts (e.g., buttons, inputs, modal containers) are
 *      encapsulated within each element's shadow root style block to prevent style pollution.
 *
 * 3. CLIENT-SIDE ARCHITECTURE (readerClient.js):
 *    Divided into five native, decoupled custom elements that communicate via standard DOM events:
 *    - <telocity-reader>: Main orchestrator, manages state (active book data) and DB transactions.
 *    - <telocity-header>: Hosts document title, font size selectors, theme toggling, and triple-tap recalc.
 *    - <telocity-viewport>: The binary-search pagination layout engine and sliding virtual pages.
 *    - <telocity-navigation>: Hosts prev/next actions, P/L input processing, and status text targets.
 *    - <telocity-library>: Modal overlay displaying local IndexedDB storage, manual imports, and CLI sync.
 *
 * PRACTICES AND DEVELOPER REQUIREMENTS:
 *
 * - EVENT-DRIVEN COMMUNICATION:
 *   Components must remain strictly decoupled. State flows downward from `<telocity-reader>` via properties
 *   and attributes. Actions and changes flow upward from child components using standard custom events
 *   with `{ bubbles: true, composed: true }` to traverse shadow boundaries.
 *
 * - BUILD SYSTEM COPY TASK:
 *   Because 'paginatedreader.ts' relies on runtime filesystem resolution (via fs.readFile)
 *   to load the client script, 'readerClient.js' must reside alongside the executable at runtime.
 *   The build script ('build.ts') automatically copies 'readerClient.js' from the source directory
 *   into 'dist/readerClient.js' upon compilation. Update the copy paths in 'build.ts' if files are moved.
 *
 * - RUNTIME DEPENDENCY INJECTION:
 *   Several utilities maintained in CLI modules (e.g., stripGarbageNewLines) are injected dynamically.
 *   The file 'readerClient.js' declares placeholder assignments paired with injection target comments:
 *     let stripGarbageNewLines = null; // [INJECT_STRIP_GARBAGE]
 *   These markers must remain unchanged to ensure that 'preprocessPaginator' can execute string
 *   substitutions successfully.
 *
 * - SAFE DATA BOUNDARIES (STATE PASSING):
 *   To pass structured server data securely to the client without causing document format or
 *   parsing exceptions, data must be serialized as JSON into a non-executable script container:
 *     <script id="page-data-container" type="application/json">
 *   The client script can then access and compile this block at runtime using JSON.parse().
 */
import fs from "node:fs/promises";
import path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

import type { LanguageStrings } from "../types/index.ts";

import { fastHash, resolveAsset } from "../core/context.ts";
import { isJsonl, extractText } from "../LLM/LLMIOutils.ts";
import {
  stripMarkdownFormatting,
  parseBlocks,
  tokenizeInline,
} from "../LLM/LLMOutputStreamer.ts";
import { stripGarbageNewLines } from "../LLM/TextUtils.ts";
import { readerStyles } from "./paginatedreader.css.ts";
import {
  bindTransactionSettlement,
  buildPaginationCacheKey,
  classifyCurrentBookPayload,
  contentFingerprint,
  createWordSegmenter,
  needsBookRefresh,
  pickStaleBookIds,
  resolveResumeOffset,
} from "./readerCore.ts";

export interface PaginatorOptions {
  pageData: LanguageStrings["m"]["c"]["rd"];
  lang?: string;
  isCli?: boolean;
  hasActiveBook?: boolean;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let cachedReaderScript: string | null = null;

async function loadReaderScript(): Promise<string> {
  if (cachedReaderScript !== null) {
    return cachedReaderScript;
  }

  if (isSea()) {
    cachedReaderScript = (await resolveAsset(
      "readerClient.js",
      "utf8",
    )) as string;
  } else {
    cachedReaderScript = await fs.readFile(
      path.join(__dirname, "readerClient.js"),
      "utf-8",
    );
  }
  return cachedReaderScript;
}

/**
 * Guesses reading direction from a sample of the first 4096 characters,
 * counting letters up to 200; markup and other non-letters are skipped, so a
 * long ASCII header can end the sample before the body is seen. Arabic,
 * Hebrew, Syriac, Thaana, and Nko count as RTL; all other
 * scripts (including CJK) count as LTR, and ties default to LTR. The reader
 * client uses the result for page `dir`, swipe/scroll direction, and search
 * navigation, so it is injected into the client and must stay self-contained.
 */
export function detectContentDirection(text: string): "ltr" | "rtl" {
  if (!text) return "ltr";
  const sample = text.slice(0, 4096);
  const rtlRe =
    /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
  const letterRe = /\p{Letter}/u;
  let rtlCount = 0;
  let ltrCount = 0;

  for (const ch of sample) {
    if (!letterRe.test(ch)) continue;
    if (rtlRe.test(ch)) {
      rtlCount++;
    } else {
      ltrCount++;
    }
    if (rtlCount + ltrCount >= 200) break;
  }

  return rtlCount > ltrCount ? "rtl" : "ltr";
}

/**
 * Replaces the `[INJECT_*]` stub lines in the inlined client script with
 * serialized implementations of the CLI helpers.
 *
 * Must run on the HTML returned by `txtBookPaginator`; the stubs live in
 * `readerClient.js`. Each substitution matches exact marker text, so a drifted
 * stub silently leaves its `null` fallback in place and the client loses that
 * helper. The strip-markdown marker also injects the `tokenizeInline` and
 * `parseBlocks` dependencies. Injected helpers are serialized with
 * `.toString()` and must stay free of imports and closures. The pure helpers
 * in `readerCore.ts` are injected the same way.
 */
export function preprocessPaginator(html: string): string {
  return html
    .replace(
      "let stripGarbageNewLines = null; // [INJECT_STRIP_GARBAGE]",
      `const stripGarbageNewLines = (${stripGarbageNewLines.toString()});`,
    )
    .replace(
      "let isJsonl = null; // [INJECT_IS_JSONL]",
      `const isJsonl = (${isJsonl.toString()});`,
    )
    .replace(
      "let extractText = null; // [INJECT_EXTRACT_TEXT]",
      `const extractText = (${extractText.toString()});`,
    )
    .replace(
      "let fastHash = null; // [INJECT_FAST_HASH]",
      `const fastHash = (${fastHash.toString()});`,
    )
    .replace(
      "let stripMarkdownFormatting = null; // [INJECT_STRIP_MARKDOWN]",
      `const tokenizeInline = (${tokenizeInline.toString()});
       const parseBlocks = (${parseBlocks.toString()});
       const stripMarkdownFormatting = (${stripMarkdownFormatting.toString()});`,
    )
    .replace(
      "let detectContentDirection = null; // [INJECT_DETECT_DIRECTION]",
      `const detectContentDirection = (${detectContentDirection.toString()});`,
    )
    .replace(
      "let contentFingerprint = null; // [INJECT_CONTENT_FINGERPRINT]",
      `const contentFingerprint = (${contentFingerprint.toString()});`,
    )
    .replace(
      "let buildPaginationCacheKey = null; // [INJECT_PAGINATION_CACHE_KEY]",
      `const buildPaginationCacheKey = (${buildPaginationCacheKey.toString()});`,
    )
    .replace(
      "let needsBookRefresh = null; // [INJECT_NEEDS_BOOK_REFRESH]",
      `const needsBookRefresh = (${needsBookRefresh.toString()});`,
    )
    .replace(
      "let pickStaleBookIds = null; // [INJECT_PICK_STALE_BOOKS]",
      `const pickStaleBookIds = (${pickStaleBookIds.toString()});`,
    )
    .replace(
      "let bindTransactionSettlement = null; // [INJECT_TX_SETTLEMENT]",
      `const bindTransactionSettlement = (${bindTransactionSettlement.toString()});`,
    )
    .replace(
      "let createWordSegmenter = null; // [INJECT_WORD_SEGMENTER]",
      `const createWordSegmenter = (${createWordSegmenter.toString()});`,
    )
    .replace(
      "let classifyCurrentBookPayload = null; // [INJECT_CURRENT_BOOK_PAYLOAD]",
      `const classifyCurrentBookPayload = (${classifyCurrentBookPayload.toString()});`,
    )
    .replace(
      "let resolveResumeOffset = null; // [INJECT_RESUME_OFFSET]",
      `const resolveResumeOffset = (${resolveResumeOffset.toString()});`,
    );
}

/**
 * Builds the reader page shell: the `<telocity-reader>` boot element, the
 * stylesheet, an i18n `pageData` JSON container, and the inlined client script.
 *
 * `pageData` holds UI strings only; book text is fetched from `/api/current`
 * (`rdcommand`) and cached in IndexedDB by the client. `isCli` shows the
 * library's CLI-sync section, and `hasActiveBook` lets a `?cli=true` boot load
 * the file immediately. The client script is cached per process, so edits to
 * `readerClient.js` need a restart or rebuild to appear. The returned HTML
 * still contains `[INJECT_*]` stubs until `preprocessPaginator` runs.
 */
export async function txtBookPaginator({
  pageData,
  lang = "en",
  isCli = false,
  hasActiveBook = false,
}: PaginatorOptions): Promise<string> {
  const readerScript = await loadReaderScript();

  const pageDataJSON = JSON.stringify({
    ...pageData,
    hasActiveBook,
    isCli,
  });
  return /* HTML */ `
    <!DOCTYPE html>
    <html lang="${lang}" data-theme="light">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title id="book-title">${pageData.title}</title>
        <link
          rel="icon"
          type="image/svg+xml"
          href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cstyle%3Epath %7B fill: none; stroke: %231f1f1f; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; %7D @media (prefers-color-scheme: dark) %7B path %7B stroke: %23f8f8f2; %7D %7D%3C/style%3E%3Cpath d='M12 21c-1.12-1.37-2.91-2-5.5-2H2v-14h4.5c2.11 0 3.89.63 5.5 2 1.61-1.37 3.39-2 5.5-2H22v14h-4.5c-2.59 0-4.38.63-5.5 2z'/%3E%3C/svg%3E"
        />
        <style>
          ${readerStyles}
        </style>
      </head>
      <body>
        <telocity-reader></telocity-reader>

        <!-- Safe Server-to-Client Data Containers -->
        <script id="page-data-container" type="application/json">
          ${pageDataJSON}
        </script>
        <script>
          ${readerScript};
        </script>
      </body>
    </html>
  `;
}
