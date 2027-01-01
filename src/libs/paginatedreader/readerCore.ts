/**
 * Pure decision helpers for the reader client.
 *
 * `readerClient.js` ships verbatim as a classic inline script, so it cannot
 * import modules. `preprocessPaginator` injects every helper below with
 * `.toString()`, exactly like `fastHash`; each function must therefore stay
 * self-contained (no imports, no closures over module state) and free of DOM
 * and IndexedDB APIs. This module is unit-tested in Node because the reader
 * client itself has no DOM/IndexedDB harness.
 */

/**
 * A browser library entry older than this is pruned on boot. The reader is a
 * convenience library, not an archive: origin quota is the only other bound,
 * and eviction would take the reading progress with it.
 */
export const LIBRARY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface BookRecordLike {
  bookId: string;
  content?: string;
  timestamp?: number;
}

export interface MetadataRecordLike {
  bookId: string;
  lastUpdated?: number;
}

export type ClassifiedCurrentBook =
  | { active: true; bookId: string; title: string; content: string }
  | { active: false };

/**
 * Stable content identity used in pagination cache keys. Length alone is not
 * enough: a same-length edit must miss the cache instead of reusing page
 * breaks laid out for the old text.
 */
export function contentFingerprint(
  text: string,
  hashFn: (value: string) => string,
): string {
  return text.length + ":" + hashFn(text);
}

/**
 * Pages are keyed by content identity plus layout, so every distinct text and
 * layout gets its own break array. Old length-based keys are simply orphaned
 * until the three-per-book eviction removes them.
 */
export function buildPaginationCacheKey(
  bookId: string,
  fingerprint: string,
  layoutKey: string,
): string {
  return bookId + "_" + fingerprint + "_" + layoutKey;
}

/**
 * Compares the whole cached text, not its length. A CLI-side edit that keeps
 * the character count must still land in storage.
 */
export function needsBookRefresh(
  existing: { content?: string } | null,
  remoteContent: string,
): boolean {
  return existing === null || existing.content !== remoteContent;
}

/**
 * Picks library books whose last access (`metadata.lastUpdated`, falling back
 * to the record's `timestamp`) is older than `maxAgeMs`. A record with no
 * timestamps at all counts as stale: every writer in this client stamps one.
 */
export function pickStaleBookIds(
  books: readonly BookRecordLike[],
  metadata: readonly MetadataRecordLike[],
  nowMs: number,
  maxAgeMs: number = LIBRARY_MAX_AGE_MS,
): string[] {
  const lastUsed = new Map<string, number>();
  for (const record of metadata) {
    if (
      typeof record.lastUpdated === "number" &&
      Number.isFinite(record.lastUpdated)
    ) {
      lastUsed.set(record.bookId, record.lastUpdated);
    }
  }

  const cutoff = nowMs - maxAgeMs;
  const stale: string[] = [];
  for (const book of books) {
    const stored =
      typeof book.timestamp === "number" && Number.isFinite(book.timestamp)
        ? book.timestamp
        : 0;
    const seen = Math.max(stored, lastUsed.get(book.bookId) ?? 0);
    if (seen < cutoff) {
      stale.push(book.bookId);
    }
  }
  return stale;
}

/** Subset of `IDBTransaction` that settlement depends on. */
export interface TransactionSettlementTarget {
  error?: { name?: string; message?: string } | null;
  oncomplete: (() => void) | null;
  onabort: (() => void) | null;
  onerror: (() => void) | null;
}

/**
 * Settles a write transaction on completion and also on abort/error. Without
 * the failure handlers a quota abort or a blocked upgrade leaves the awaiting
 * caller pending forever, so an import looks like it did nothing.
 */
export function bindTransactionSettlement(
  tx: TransactionSettlementTarget,
  resolve: () => void,
  reject: (reason: unknown) => void,
): void {
  tx.oncomplete = () => resolve();
  const fail = () => {
    reject(tx.error ?? new Error("IndexedDB transaction did not complete"));
  };
  tx.onabort = fail;
  tx.onerror = fail;
}

export interface WordSegmenterLike {
  segment(input: string): Iterable<{ index: number; segment: string }>;
}

export interface IntlWithSegmenter {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity: string },
  ) => WordSegmenterLike;
}

/**
 * `Intl.Segmenter` is absent on older engines; constructing it unguarded
 * throws during element upgrade, which leaves the reader permanently dead.
 * Callers fall back to whitespace boundaries when this returns null.
 */
export function createWordSegmenter(
  intl: IntlWithSegmenter | undefined,
): WordSegmenterLike | null {
  const SegmenterConstructor = intl?.Segmenter;
  if (!SegmenterConstructor) return null;
  try {
    return new SegmenterConstructor(undefined, { granularity: "word" });
  } catch {
    return null;
  }
}

/**
 * Validates `/api/current`. `rd` answers 200 `{active:false}` in library mode,
 * so `res.ok` alone is not enough; callers must not feed undefined fields into
 * IndexedDB.
 */
export function classifyCurrentBookPayload(
  payload: unknown,
): ClassifiedCurrentBook {
  if (typeof payload !== "object" || payload === null) {
    return { active: false };
  }
  const record = payload as Record<string, unknown>;
  if (record["active"] === false) return { active: false };
  const bookId = record["bookId"];
  const content = record["content"];
  if (typeof bookId !== "string" || bookId === "") return { active: false };
  if (typeof content !== "string") return { active: false };
  const title =
    typeof record["title"] === "string" && record["title"] !== ""
      ? record["title"]
      : bookId;
  return { active: true, bookId, title, content };
}

/**
 * Resumes from the stored character offset. Older records without one start at
 * the beginning of the book rather than at a fabricated offset derived from a
 * page number and an assumed page size.
 */
export function resolveResumeOffset(
  meta: { lastCharacterOffset?: number } | null | undefined,
): number {
  const offset = meta?.lastCharacterOffset;
  if (typeof offset !== "number" || !Number.isFinite(offset) || offset <= 0) {
    return 0;
  }
  return offset;
}
