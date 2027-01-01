/**
 * Pins the pure reader-core decisions: content identity for cache keys, the
 * stale-library cutoff, IndexedDB settlement on abort/error, `/api/current`
 * classification, EOF-safe segmenter detection, and resume offsets.
 *
 * These helpers are serialized into the browser client by
 * `preprocessPaginator`, so the tests also hold the injection contract: every
 * function must stay self-contained and DOM-free.
 */
import { describe, expect, test, vi } from "vitest";

import type {
  TransactionSettlementTarget,
  WordSegmenterLike,
} from "../../src/libs/paginatedreader/readerCore.ts";

import { fastHash } from "../../src/libs/core/context.ts";
import {
  LIBRARY_MAX_AGE_MS,
  bindTransactionSettlement,
  buildPaginationCacheKey,
  classifyCurrentBookPayload,
  contentFingerprint,
  createWordSegmenter,
  needsBookRefresh,
  pickStaleBookIds,
  resolveResumeOffset,
} from "../../src/libs/paginatedreader/readerCore.ts";

class FakeSegmenter implements WordSegmenterLike {
  public readonly granularity: string | undefined;

  public constructor(
    _locales?: string | string[],
    options?: { granularity: string },
  ) {
    this.granularity = options?.granularity;
  }

  public segment(): Iterable<{ index: number; segment: string }> {
    return [];
  }
}

class ThrowingSegmenter implements WordSegmenterLike {
  public constructor() {
    throw new Error("unsupported engine");
  }

  public segment(): Iterable<{ index: number; segment: string }> {
    return [];
  }
}

function fakeTransaction(
  error: { name: string; message: string } | null = null,
): TransactionSettlementTarget {
  return { error, oncomplete: null, onabort: null, onerror: null };
}

describe("reader core helpers", () => {
  test("contentFingerprint distinguishes same-length edits", () => {
    expect(contentFingerprint("hello", fastHash)).toBe(
      contentFingerprint("hello", fastHash),
    );
    expect(contentFingerprint("hello", fastHash)).not.toBe(
      contentFingerprint("hellO", fastHash),
    );
    expect(contentFingerprint("abc", fastHash)).toContain("3:");
    expect(
      buildPaginationCacheKey(
        "book",
        contentFingerprint("hello", fastHash),
        "L",
      ),
    ).not.toBe(
      buildPaginationCacheKey(
        "book",
        contentFingerprint("hellO", fastHash),
        "L",
      ),
    );
    expect(buildPaginationCacheKey("book", "5:abc", "800x600_1_ltr")).toBe(
      "book_5:abc_800x600_1_ltr",
    );
  });

  test("every serialized helper runs standalone without module closures", () => {
    const hydrate = <T extends (...args: never[]) => unknown>(fn: T): T =>
      // Evaluated with no module scope, matching `preprocessPaginator` injection.
      new Function(`return (${fn.toString()});`)() as T;

    expect(hydrate(contentFingerprint)("abc", (s) => `h(${s})`)).toBe(
      "3:h(abc)",
    );
    expect(hydrate(buildPaginationCacheKey)("b", "3:h", "L")).toBe("b_3:h_L");
    expect(hydrate(needsBookRefresh)({ content: "a" }, "b")).toBe(true);
    expect(
      hydrate(pickStaleBookIds)([{ bookId: "x", timestamp: 0 }], [], 1000, 10),
    ).toEqual(["x"]);
    const tx = fakeTransaction();
    const resolve = vi.fn();
    hydrate(bindTransactionSettlement)(tx, resolve, vi.fn());
    tx.oncomplete?.();
    expect(resolve).toHaveBeenCalledOnce();
    expect(hydrate(createWordSegmenter)(undefined)).toBeNull();
    expect(hydrate(classifyCurrentBookPayload)({ active: false })).toEqual({
      active: false,
    });
    expect(hydrate(resolveResumeOffset)({ lastCharacterOffset: 42 })).toBe(42);
  });

  test("needsBookRefresh compares the full text, never its length", () => {
    expect(needsBookRefresh(null, "hello")).toBe(true);
    expect(needsBookRefresh({ content: "hello" }, "hello")).toBe(false);
    expect(needsBookRefresh({ content: "hello" }, "hellO")).toBe(true);
    expect(needsBookRefresh({}, "hello")).toBe(true);
  });

  test("pickStaleBookIds uses the newest access time and keeps the boundary", () => {
    const now = 1_800_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const books = [
      { bookId: "old", timestamp: now - 31 * day },
      { bookId: "touched", timestamp: now - 31 * day },
      { bookId: "recent", timestamp: now - day },
      { bookId: "boundary", timestamp: now - LIBRARY_MAX_AGE_MS },
      { bookId: "untimed" },
    ];
    const metadata = [
      { bookId: "touched", lastUpdated: now - day },
      { bookId: "old", lastUpdated: now - 40 * day },
    ];

    expect(pickStaleBookIds(books, metadata, now)).toEqual(["old", "untimed"]);
    expect(pickStaleBookIds(books, metadata, now, 60 * day)).toEqual([
      "untimed",
    ]);
  });

  test("bindTransactionSettlement resolves on complete and rejects on abort/error", () => {
    const completed = fakeTransaction();
    const resolve = vi.fn();
    bindTransactionSettlement(completed, resolve, vi.fn());
    completed.oncomplete?.();
    expect(resolve).toHaveBeenCalledOnce();

    const aborted = fakeTransaction({
      name: "QuotaExceededError",
      message: "quota",
    });
    const reject = vi.fn();
    bindTransactionSettlement(aborted, vi.fn(), reject);
    aborted.onabort?.();
    expect(reject).toHaveBeenCalledWith({
      name: "QuotaExceededError",
      message: "quota",
    });

    const failed = fakeTransaction(null);
    const failedReject = vi.fn();
    bindTransactionSettlement(failed, vi.fn(), failedReject);
    failed.onerror?.();
    expect(failedReject).toHaveBeenCalledOnce();
    expect(failedReject.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  test("classifyCurrentBookPayload rejects the library-mode 200 response", () => {
    expect(classifyCurrentBookPayload({ active: false })).toEqual({
      active: false,
    });
    expect(classifyCurrentBookPayload(null)).toEqual({ active: false });
    expect(classifyCurrentBookPayload({ content: "hi" })).toEqual({
      active: false,
    });
    expect(classifyCurrentBookPayload({ bookId: "id", content: "hi" })).toEqual(
      {
        active: true,
        bookId: "id",
        title: "id",
        content: "hi",
      },
    );
    expect(
      classifyCurrentBookPayload({
        active: true,
        bookId: "id",
        title: "Book",
        content: "hi",
      }),
    ).toEqual({ active: true, bookId: "id", title: "Book", content: "hi" });
  });

  test("createWordSegmenter feature-detects and never throws", () => {
    expect(createWordSegmenter(undefined)).toBeNull();
    expect(createWordSegmenter({})).toBeNull();
    expect(createWordSegmenter({ Segmenter: FakeSegmenter })).toBeInstanceOf(
      FakeSegmenter,
    );
    expect(createWordSegmenter({ Segmenter: ThrowingSegmenter })).toBeNull();
  });

  test("resolveResumeOffset drops the fabricated page-size guess", () => {
    expect(resolveResumeOffset({ lastCharacterOffset: 1234 })).toBe(1234);
    expect(resolveResumeOffset({})).toBe(0);
    expect(resolveResumeOffset(null)).toBe(0);
    expect(resolveResumeOffset({ lastCharacterOffset: -5 })).toBe(0);
    expect(resolveResumeOffset({ lastCharacterOffset: Number.NaN })).toBe(0);
  });
});
