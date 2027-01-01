/**
 * Pins RTL detection (letter majority over a capped sample, ties LTR) and the
 * reader-shell injection. The third case is a smoke test over the inlined
 * `readerClient.js` text: it pins asset markers and injection completeness,
 * not rendered behavior (the client has no DOM harness).
 */
import { describe, expect, test } from "vitest";

import { enUS } from "../../src/cmap.ts";
import {
  detectContentDirection,
  preprocessPaginator,
  txtBookPaginator,
} from "../../src/libs/paginatedreader/paginatedreader.ts";

describe("paginatedreader RTL support", () => {
  test("detectContentDirection identifies RTL and LTR scripts accurately", () => {
    expect(detectContentDirection("مرحبا بكم في هذا الكتاب العربي.")).toBe(
      "rtl",
    );
    expect(detectContentDirection("שלום עולם, זהו ספר בעברית.")).toBe("rtl");
    expect(detectContentDirection("این یک متن فارسی برای آزمایش است.")).toBe(
      "rtl",
    );
    expect(
      detectContentDirection("Hello world, this is an English book."),
    ).toBe("ltr");
    expect(detectContentDirection("你好，世界。这是一本中文书。")).toBe("ltr");
    expect(detectContentDirection("")).toBe("ltr");
    expect(detectContentDirection("12345 — ... !?")).toBe("ltr");
  });

  test("detectContentDirection handles mixed headers and quotes via letter majority", () => {
    const rtlWithAsciiHeader =
      "Chapter 1\n\nفي بداية القصة كان الجو هادئاً وجميلاً في المدينة القديمة.";
    expect(detectContentDirection(rtlWithAsciiHeader)).toBe("rtl");

    const ltrWithArabicQuote =
      "The Arabic word «مرحبا» means hello, and appears frequently in everyday greetings across the region.";
    expect(detectContentDirection(ltrWithArabicQuote)).toBe("ltr");
  });

  test("txtBookPaginator sets lang and preprocessPaginator injects detectContentDirection", async () => {
    const raw = await txtBookPaginator({
      pageData: enUS.m.c.rd,
      lang: "fr-FR",
    });
    const html = preprocessPaginator(raw);

    expect(html).toContain('<html lang="fr-FR" data-theme="light">');
    expect(html).not.toContain("[INJECT_DETECT_DIRECTION]");
    expect(html).toContain("const detectContentDirection = (");
    expect(html).not.toContain("font-variant-ligatures: none");
    expect(html).toContain('id="search-bar"');
    expect(html).toContain('id="search-input"');
    expect(html).toContain('id="search-toggle"');
    expect(html).toContain('enterkeyhint="search"');
    expect(html).toContain('autocomplete="off"');
    expect(html).toContain('autocapitalize="off"');
    expect(html).toContain("goToOffset(");
    expect(html).toContain("schedulePendingResizeRepaginate(");
    expect(html).toContain("updateSearchDirUI(");
    expect(html).not.toContain("calc(100% - 150px)");
    expect(html).not.toContain("calc(100% - 250px)");
    // Every `[INJECT_*]` stub must be substituted; a drifted marker silently
    // leaves a null helper behind in the browser.
    expect(html).not.toContain("// [INJECT_");
    expect(html).toContain("const contentFingerprint = (");
    expect(html).toContain("contentFingerprint(fullText, fastHash)");
    expect(html).toContain("const buildPaginationCacheKey = (");
    expect(html).toContain("const needsBookRefresh = (");
    expect(html).toContain("const pickStaleBookIds = (");
    expect(html).toContain("const bindTransactionSettlement = (");
    expect(html).toContain("const createWordSegmenter = (");
    expect(html).toContain("const classifyCurrentBookPayload = (");
    expect(html).toContain("const resolveResumeOffset = (");
    // Host-provided book titles are rendered as text, never as markup.
    expect(html).not.toContain("info.innerHTML");
    // The unload paths that flush the debounced reading position.
    expect(html).toContain('addEventListener("pagehide"');
    expect(html).toContain('addEventListener("visibilitychange"');
    // Metadata saves snapshot the active book instead of reading live fields.
    expect(html).toContain("this.pendingMetaSave");
    expect(html).toContain("this.cancelPendingMetadata()");
  });
});
