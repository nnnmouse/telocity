/**
 * Token-count orchestration around the flat v2 tokenizer binary: compile the
 * downloaded HuggingFace files, cache the result, and count on the main thread
 * or a worker pool.
 *
 * This module is the only writer of `<name>.bin` under `STATE_DIR/models`;
 * `tokenworker.js`'s `parseBinaryTokenizer` is its reader. Layout constants
 * and flags are imported from the worker, so a layout change is a two-file
 * edit plus a `BIN_VERSION` bump, and a `.bin` that fails the magic/version
 * check is silently recompiled from the JSON beside it.
 *
 * The worker file is coupled in three places: the `new URL` resolved relative
 * to the built bundle in `dist/`, the `build.ts` copy to
 * `dist/worker/tokenworker.js`, and the `compile_sea.ts` asset key
 * `tokenworker.js`. The same module is also imported here for the main-thread
 * fast path, so a process may hold two instances with independent caches.
 */
import { readFile, writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import path from "node:path";
import { isSea } from "node:sea";
import { Worker } from "node:worker_threads";

import type {
  PostProcessorConfig,
  TemplateProcessingConfig,
  TokenizerConfig,
  TokenizerJSON,
} from "./tokenizertypes.ts";

import { resolveAsset } from "../core/context.ts";
import {
  createError,
  errlog,
  isEnoentError,
  isNodeError,
  simpleTemplate,
  x,
} from "../core/index.ts";
import {
  BIN_MAGIC,
  BIN_VERSION,
  FLAG_ALL_256_BYTES_IN_VOCAB,
  FLAG_ALL_256_BYTE_SYMS_VALID,
  FLAG_ALL_MERGE_SYMS_IN_VOCAB,
  FLAG_BYTE_FALLBACK,
  FLAG_HAS_CONT_SUFFIX,
  FLAG_HAS_EOW_SUFFIX,
  FLAG_HAS_UNK_TOKEN,
  HEADER_U32_COUNT,
  getBytesToUnicode,
  loadTokenizer,
} from "./worker/tokenworker.js";

const MAIN_THREAD_CHAR_THRESHOLD = 250_000;
const MIN_CHARS_PER_WORKER = 150_000;

const DUMMY_CJK_REGEX = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7a3]/g;
const DUMMY_EMOJI_REGEX = /[\p{Emoji}\p{Extended_Pictographic}]/gu;

function align4(n: number): number {
  return (n + 3) & ~3;
}

function nextPowerOf2(n: number): number {
  let cap = 16;
  while (cap < n) cap <<= 1;
  return cap;
}

function getConfigTokenStr(
  configVal: string | { content: string } | null | undefined,
): string | null {
  if (!configVal) return null;
  return typeof configVal === "string"
    ? configVal
    : (configVal.content ?? null);
}

function extractSingleCodePoint(str: string): number {
  const len = str.length;
  if (len === 1) {
    return str.charCodeAt(0);
  }
  if (len === 2) {
    const hi = str.charCodeAt(0);
    const lo = str.charCodeAt(1);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      return 0x10000 + (((hi & 0x3ff) << 10) | (lo & 0x3ff));
    }
  }
  return -1;
}

function findTemplateProcessor(
  postProcessor: PostProcessorConfig | null | undefined,
): TemplateProcessingConfig | null {
  if (!postProcessor) return null;
  if (postProcessor.type === "TemplateProcessing") {
    return postProcessor;
  }
  if (postProcessor.type === "Sequence" && postProcessor.processors) {
    const found = postProcessor.processors.find(
      (p) => p?.type === "TemplateProcessing",
    );
    if (found && found.type === "TemplateProcessing") {
      return found;
    }
  }
  return null;
}

/**
 * Compile HuggingFace `tokenizer.json` + `tokenizer_config.json` into the
 * zero-deserialization flat v2 binary layout (4-byte aligned for direct TypedArray
 * views over a SharedArrayBuffer).
 *
 * Writer half of the format owned with the worker's `parseBinaryTokenizer`:
 * layout constants come from the worker, so a change is a two-file edit plus
 * a `BIN_VERSION` bump, and the flag bits must stay truthful because the
 * reader uses them to skip work. Normalizer, pre-tokenizer, and post-processor
 * JSON is stored verbatim in the trailing metadata instead of compiled, so
 * stages the worker does not implement still produce a valid binary with
 * silently degraded counts; an unsupported post-processor falls back to a
 * small bos/eos/sep adjustment instead of the declared processor. Added
 * tokens are serialized by content only.
 */
export function compileTokenizerToBinary(
  tokenizerJSON: TokenizerJSON,
  tokenizerConfig?: TokenizerConfig | null,
): Buffer {
  const rawVocab = tokenizerJSON.model?.vocab || {};
  const rawMerges = tokenizerJSON.model?.merges || [];
  const unkToken = tokenizerJSON.model?.unk_token || null;
  const byteFallback = !!tokenizerJSON.model?.byte_fallback;
  const eowSuffix = tokenizerJSON.model?.end_of_word_suffix || "";
  const contSuffix = tokenizerJSON.model?.continuing_subword_suffix || "";

  // Assign dense sequential symbol IDs: [0, vocabCount) are in vocab
  const symToId = new Map<string, number>();
  const symStrings: string[] = [];
  for (const key of Object.keys(rawVocab)) {
    if (!symToId.has(key)) {
      symToId.set(key, symStrings.length);
      symStrings.push(key);
    }
  }
  const vocabCount = symStrings.length;

  let allMergeSymsInVocab = true;
  const ensureSymId = (s: string): number => {
    let id = symToId.get(s);
    if (id === undefined) {
      id = symStrings.length;
      symToId.set(s, id);
      symStrings.push(s);
      allMergeSymsInVocab = false;
    }
    return id;
  };

  // Parse merges into flat integer tuples
  const mergeLeft: number[] = [];
  const mergeRight: number[] = [];
  const mergeRank: number[] = [];
  const mergeOut: number[] = [];

  for (let i = 0; i < rawMerges.length; i++) {
    const mergePair = rawMerges[i];
    let p1: string;
    let p2: string;

    if (typeof mergePair === "string") {
      const splitParts = mergePair.split(" ");
      if (splitParts.length !== 2) continue;
      p1 = splitParts[0]!;
      p2 = splitParts[1]!;
    } else if (Array.isArray(mergePair) && mergePair.length === 2) {
      p1 = mergePair[0]!;
      p2 = mergePair[1]!;
    } else {
      continue;
    }

    const lId = ensureSymId(p1);
    const rId = ensureSymId(p2);
    const mId = ensureSymId(p1 + p2);

    mergeLeft.push(lId);
    mergeRight.push(rId);
    mergeRank.push(i);
    mergeOut.push(mId);
  }

  const totalSymbolCount = symStrings.length;

  // Build flat open-addressed merge hash table (load factor <= 0.5)
  const mergeTableCapacity =
    mergeLeft.length > 0 ? nextPowerOf2(mergeLeft.length * 2) : 0;
  const mergeTable = new Uint32Array(mergeTableCapacity * 4);
  if (mergeTableCapacity > 0) {
    const mask = mergeTableCapacity - 1;
    for (let i = 0; i < mergeLeft.length; i++) {
      const l = mergeLeft[i]!;
      const r = mergeRight[i]!;
      const rk = mergeRank[i]!;
      const m = mergeOut[i]!;

      const lKey = (l + 1) >>> 0;
      const rKey = r >>> 0;
      let slot = Math.imul(l, 0x9e3779b1) ^ Math.imul(r, 0x85ebca6b);
      slot = Math.imul(slot ^ (slot >>> 16), 0x45d9f3b) & mask;
      while (true) {
        const base = slot << 2;
        const k0 = mergeTable[base]!;
        if (k0 === 0 || (k0 === lKey && mergeTable[base + 1] === rKey)) {
          mergeTable[base] = lKey;
          mergeTable[base + 1] = rKey;
          mergeTable[base + 2] = rk >>> 0;
          mergeTable[base + 3] = m >>> 0;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  }

  // Build direct ByteLevel byte -> symId lookup (256 entries)
  const byteToChar = getBytesToUnicode();
  const byteToSym = new Int32Array(256);
  let all256ByteSymsValid = true;
  for (let b = 0; b < 256; b++) {
    const symId = symToId.get(byteToChar[b]!);
    if (symId !== undefined) {
      byteToSym[b] = symId;
    } else {
      byteToSym[b] = -1;
      all256ByteSymsValid = false;
    }
  }

  // Build ASCII + non-ASCII single-codepoint symbol lookup tables
  const asciiToSym = new Int32Array(128).fill(-1);
  const nonAsciiCps: number[] = [];
  const nonAsciiIds: number[] = [];
  const eowCps: number[] = [];
  const eowIds: number[] = [];

  for (let id = 0; id < totalSymbolCount; id++) {
    const str = symStrings[id]!;
    const cp = extractSingleCodePoint(str);
    if (cp !== -1) {
      if (cp < 128) {
        asciiToSym[cp] = id;
      } else {
        nonAsciiCps.push(cp);
        nonAsciiIds.push(id);
      }
    }
    if (eowSuffix && str.length > eowSuffix.length && str.endsWith(eowSuffix)) {
      const prefix = str.slice(0, str.length - eowSuffix.length);
      const eowCp = extractSingleCodePoint(prefix);
      if (eowCp !== -1) {
        eowCps.push(eowCp);
        eowIds.push(id);
      }
    }
  }

  const cpTableCapacity =
    nonAsciiCps.length > 0 ? nextPowerOf2(nonAsciiCps.length * 2) : 0;
  const cpTable = new Uint32Array(cpTableCapacity * 2);
  if (cpTableCapacity > 0) {
    const mask = cpTableCapacity - 1;
    for (let i = 0; i < nonAsciiCps.length; i++) {
      const cp = nonAsciiCps[i]!;
      const id = nonAsciiIds[i]!;
      let slot = Math.imul(cp ^ (cp >>> 16), 0x45d9f3b) & mask;
      while (true) {
        const base = slot << 1;
        if (cpTable[base] === 0) {
          cpTable[base] = cp >>> 0;
          cpTable[base + 1] = id >>> 0;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  }

  const eowTableCapacity =
    eowCps.length > 0 ? nextPowerOf2(eowCps.length * 2) : 0;
  const eowTable = new Uint32Array(eowTableCapacity * 2);
  if (eowTableCapacity > 0) {
    const mask = eowTableCapacity - 1;
    for (let i = 0; i < eowCps.length; i++) {
      const key = (eowCps[i]! + 1) >>> 0;
      const id = eowIds[i]!;
      let slot = Math.imul(key ^ (key >>> 16), 0x45d9f3b) & mask;
      while (true) {
        const base = slot << 1;
        if (eowTable[base] === 0) {
          eowTable[base] = key;
          eowTable[base + 1] = id >>> 0;
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
  }

  // Build <0xXX> byte-fallback bitset (32 bytes)
  const byteInVocabBitset = new Uint32Array(8);
  let byteTokensInVocab = 0;
  for (let b = 0; b < 256; b++) {
    const tok = `<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`;
    const id = symToId.get(tok);
    if (id !== undefined && id < vocabCount) {
      byteInVocabBitset[b >>> 5] =
        (byteInVocabBitset[b >>> 5] ?? 0) | (1 << (b & 31));
      byteTokensInVocab++;
    }
  }
  const all256BytesInVocab = byteTokensInVocab === 256;

  const computeFallbackCount = (subword: string): number => {
    if (byteFallback) {
      const utf8 = Buffer.from(subword, "utf8");
      let allPresent = true;
      for (let i = 0; i < utf8.length; i++) {
        const bv = utf8[i]!;
        if (((byteInVocabBitset[bv >>> 5] ?? 0) & (1 << (bv & 31))) === 0) {
          allPresent = false;
          break;
        }
      }
      if (allPresent) return utf8.length;
    }
    return unkToken ? 1 : subword.length;
  };

  const nonVocabCount = totalSymbolCount - vocabCount;
  const nonVocabFallbackCount = new Uint16Array(nonVocabCount);
  for (let i = 0; i < nonVocabCount; i++) {
    nonVocabFallbackCount[i] = computeFallbackCount(
      symStrings[vocabCount + i]!,
    );
  }

  const continuingFallbackCount = contSuffix
    ? new Uint16Array(totalSymbolCount)
    : new Uint16Array(0);
  if (contSuffix) {
    for (let id = 0; id < totalSymbolCount; id++) {
      const withSuffix = symStrings[id]! + contSuffix;
      const existing = symToId.get(withSuffix);
      continuingFallbackCount[id] =
        existing !== undefined && existing < vocabCount
          ? 1
          : computeFallbackCount(withSuffix);
    }
  }

  // Precompute constant special-token validity so vocab is never needed at runtime
  const addedTokens = (tokenizerJSON.added_tokens || [])
    .map((at) => at.content)
    .filter((c): c is string => typeof c === "string" && c.length > 0);
  const addedSet = new Set(addedTokens);

  const isTokenValid = (tokenStr: string | null | undefined): boolean => {
    if (!tokenStr) return false;
    if (addedSet.has(tokenStr)) return true;
    const id = symToId.get(tokenStr);
    return id !== undefined && id < vocabCount;
  };

  const bosStr = getConfigTokenStr(tokenizerConfig?.bos_token);
  const eosStr = getConfigTokenStr(tokenizerConfig?.eos_token);
  const sepStr = getConfigTokenStr(tokenizerConfig?.sep_token);

  const validTemplateTokens: Record<string, boolean> = {};
  const templateProc = findTemplateProcessor(tokenizerJSON.post_processor);
  if (templateProc) {
    for (const items of [templateProc.single, templateProc.pair]) {
      if (!items) continue;
      for (const item of items) {
        const sid = item?.SpecialToken?.id;
        if (sid) {
          validTemplateTokens[sid] = isTokenValid(sid);
        }
      }
    }
  }

  const metaObj = {
    normalizer: tokenizerJSON.normalizer ?? null,
    pre_tokenizer: tokenizerJSON.pre_tokenizer ?? null,
    post_processor: tokenizerJSON.post_processor ?? null,
    added_tokens: addedTokens,
    validBos: isTokenValid(bosStr),
    validEos: isTokenValid(eosStr),
    validSep: isTokenValid(sepStr),
    validTemplateTokens,
  };
  const metaBytes = Buffer.from(JSON.stringify(metaObj), "utf8");

  // Compute 4-byte-aligned section offsets
  let cursor = HEADER_U32_COUNT * 4;
  const mergeTableOffset = cursor;
  cursor += mergeTable.byteLength;

  const byteToSymOffset = cursor;
  cursor += byteToSym.byteLength; // 1024

  const asciiToSymOffset = cursor;
  cursor += asciiToSym.byteLength; // 512

  const cpTableOffset = cursor;
  cursor += cpTable.byteLength;

  const eowTableOffset = cursor;
  cursor += eowTable.byteLength;

  const extraTablesOffset = cursor;
  cursor += byteInVocabBitset.byteLength; // 32
  const nonVocabOffset = cursor;
  cursor += align4(nonVocabFallbackCount.byteLength);
  const contOffset = cursor;
  cursor += align4(continuingFallbackCount.byteLength);

  const metaOffset = cursor;
  cursor += metaBytes.byteLength;

  const outBuf = Buffer.allocUnsafe(cursor);
  // Zero padding bytes where needed
  outBuf.fill(0, extraTablesOffset, metaOffset);

  let flags = 0;
  if (byteFallback) flags |= FLAG_BYTE_FALLBACK;
  if (all256BytesInVocab) flags |= FLAG_ALL_256_BYTES_IN_VOCAB;
  if (allMergeSymsInVocab) flags |= FLAG_ALL_MERGE_SYMS_IN_VOCAB;
  if (unkToken) flags |= FLAG_HAS_UNK_TOKEN;
  if (eowSuffix) flags |= FLAG_HAS_EOW_SUFFIX;
  if (contSuffix) flags |= FLAG_HAS_CONT_SUFFIX;
  if (all256ByteSymsValid) flags |= FLAG_ALL_256_BYTE_SYMS_VALID;

  const header = new Uint32Array(
    outBuf.buffer,
    outBuf.byteOffset,
    HEADER_U32_COUNT,
  );
  header[0] = BIN_MAGIC;
  header[1] = BIN_VERSION;
  header[2] = flags >>> 0;
  header[3] = vocabCount >>> 0;
  header[4] = totalSymbolCount >>> 0;
  header[5] = mergeTableOffset >>> 0;
  header[6] = mergeTableCapacity >>> 0;
  header[7] = byteToSymOffset >>> 0;
  header[8] = asciiToSymOffset >>> 0;
  header[9] = cpTableOffset >>> 0;
  header[10] = cpTableCapacity >>> 0;
  header[11] = eowTableOffset >>> 0;
  header[12] = eowTableCapacity >>> 0;
  header[13] = extraTablesOffset >>> 0;
  header[14] = metaOffset >>> 0;
  header[15] = metaBytes.byteLength >>> 0;

  if (mergeTable.byteLength > 0) {
    outBuf.set(
      new Uint8Array(
        mergeTable.buffer,
        mergeTable.byteOffset,
        mergeTable.byteLength,
      ),
      mergeTableOffset,
    );
  }
  outBuf.set(
    new Uint8Array(
      byteToSym.buffer,
      byteToSym.byteOffset,
      byteToSym.byteLength,
    ),
    byteToSymOffset,
  );
  outBuf.set(
    new Uint8Array(
      asciiToSym.buffer,
      asciiToSym.byteOffset,
      asciiToSym.byteLength,
    ),
    asciiToSymOffset,
  );
  if (cpTable.byteLength > 0) {
    outBuf.set(
      new Uint8Array(cpTable.buffer, cpTable.byteOffset, cpTable.byteLength),
      cpTableOffset,
    );
  }
  if (eowTable.byteLength > 0) {
    outBuf.set(
      new Uint8Array(eowTable.buffer, eowTable.byteOffset, eowTable.byteLength),
      eowTableOffset,
    );
  }
  outBuf.set(
    new Uint8Array(
      byteInVocabBitset.buffer,
      byteInVocabBitset.byteOffset,
      byteInVocabBitset.byteLength,
    ),
    extraTablesOffset,
  );
  if (nonVocabFallbackCount.byteLength > 0) {
    outBuf.set(
      new Uint8Array(
        nonVocabFallbackCount.buffer,
        nonVocabFallbackCount.byteOffset,
        nonVocabFallbackCount.byteLength,
      ),
      nonVocabOffset,
    );
  }
  if (continuingFallbackCount.byteLength > 0) {
    outBuf.set(
      new Uint8Array(
        continuingFallbackCount.buffer,
        continuingFallbackCount.byteOffset,
        continuingFallbackCount.byteLength,
      ),
      contOffset,
    );
  }
  outBuf.set(metaBytes, metaOffset);

  return outBuf;
}

function isValidV2Binary(buf: Buffer): boolean {
  if (buf.byteLength < HEADER_U32_COUNT * 4) return false;
  return (
    buf.readUInt32LE(0) === BIN_MAGIC && buf.readUInt32LE(4) === BIN_VERSION
  );
}

let sharedBufferCache:
  | Map<
      string,
      Promise<{
        sharedBinaryBuffer: SharedArrayBuffer;
      }>
    >
  | undefined;

/**
 * Resolve the process-wide `SharedArrayBuffer` for a tokenizer, compiling and
 * persisting `<name>.bin` when the cache is missing or stale.
 *
 * Keyed by name: concurrent callers share one compile, and a rejection evicts
 * the entry so a later call can retry. A write refused with `EACCES`, `EPERM`,
 * or `EROFS` is ignored, so a read-only `STATE_DIR` recompiles on every run;
 * missing JSON sources surface as the `tokenizerFilesNotFound` error naming
 * both paths.
 */
// oxlint-disable-next-line require-await
async function getSerializedSharedBuffers(tokenizerName: string) {
  if (sharedBufferCache === undefined) {
    sharedBufferCache = new Map();
  }

  const cacheKey = `${tokenizerName}_bin_v2`;

  if (!sharedBufferCache.has(cacheKey)) {
    const promise = (async () => {
      const { a } = x;
      const modelsDir = path.join(a.STATE_DIR, "models");

      const tokenizerBinPath = path.join(modelsDir, `${tokenizerName}.bin`);
      const tokenizerJsonPath = path.join(modelsDir, `${tokenizerName}.json`);
      const tokenizerConfigPath = path.join(
        modelsDir,
        `${tokenizerName}_config.json`,
      );

      let binBytes: Buffer | null = null;

      try {
        const diskBytes = await readFile(tokenizerBinPath);
        if (isValidV2Binary(diskBytes)) {
          binBytes = diskBytes;
        }
      } catch (err) {
        if (!isEnoentError(err)) {
          throw err;
        }
      }

      if (binBytes === null) {
        try {
          const [tokenizerJsonStr, tokenizerConfigStr] = await Promise.all([
            readFile(tokenizerJsonPath, "utf-8"),
            readFile(tokenizerConfigPath, "utf-8"),
          ]);

          const tokenizerJSON: TokenizerJSON = JSON.parse(tokenizerJsonStr);
          const tokenizerConfig: TokenizerConfig =
            JSON.parse(tokenizerConfigStr);

          binBytes = compileTokenizerToBinary(tokenizerJSON, tokenizerConfig);

          try {
            await writeFile(tokenizerBinPath, binBytes);
          } catch (writeErr) {
            if (
              !isNodeError(writeErr) ||
              (writeErr.code !== "EACCES" &&
                writeErr.code !== "EPERM" &&
                writeErr.code !== "EROFS")
            ) {
              throw writeErr;
            }
          }
        } catch (compileErr) {
          if (isEnoentError(compileErr)) {
            throw createError(
              simpleTemplate(a.s.e.c.tc.tokenizerFilesNotFound, {
                TokenizerName: tokenizerName,
                JsonPath: tokenizerJsonPath,
                ConfigPath: tokenizerConfigPath,
              }),
              { code: "ENOENT", cause: compileErr },
            );
          }
          throw compileErr;
        }
      }

      const sharedBinaryBuffer = new SharedArrayBuffer(binBytes.byteLength);
      new Uint8Array(sharedBinaryBuffer).set(binBytes);

      return { sharedBinaryBuffer };
    })().catch((err: unknown) => {
      sharedBufferCache?.delete(cacheKey);
      throw err;
    });

    sharedBufferCache.set(cacheKey, promise);
  }

  return sharedBufferCache.get(cacheKey)!;
}

interface ParallelCountInput {
  text: string;
  text_pair?: string | null;
  options?: { add_special_tokens?: boolean };
}

type WorkerJobPayload =
  | {
      type: "count";
      tokenizerName: string;
      sharedBinaryBuffer: SharedArrayBuffer;
      inputs: ParallelCountInput[];
    }
  | {
      type: "count_simple";
      tokenizerName: string;
      sharedBinaryBuffer: SharedArrayBuffer;
      texts: string[];
      addSpecialTokens: boolean;
    };

interface WorkerReadyResponse {
  type: "ready";
  memoryUsage: number;
}

interface WorkerSuccessResponse {
  jobId: number;
  results: Uint32Array;
  memoryUsage?: number;
}

interface WorkerErrorResponse {
  jobId: number;
  error: { message: string; stack?: string };
}

type WorkerResponse =
  | WorkerReadyResponse
  | WorkerSuccessResponse
  | WorkerErrorResponse;

/**
 * Process-wide worker pool behind `countTokensInParallel`, disposed by
 * `shutdownTokenCounter`.
 *
 * Sized from live free memory rather than CPU count alone, capped by CPUs,
 * and shrunk when workers report a large footprint. Workers stay referenced,
 * so callers must shut the pool down in a `finally` or the process will not
 * exit; shutdown rejects queued waiters and terminates every worker. A
 * crashed worker rejects only its in-flight job, which `countTokensInParallel`
 * retries, and lowers the target size. Job and response shapes are mirrored
 * by hand in `tokenworker.js`, so both sides change together.
 */
class TokenWorkerPool {
  private static instance: TokenWorkerPool;
  private workers: Worker[] = [];
  private idleWorkers: Worker[] = [];
  private taskCallbacks = new Map<
    number,
    {
      resolve: (value: Uint32Array) => void;
      reject: (reason?: unknown) => void;
    }
  >();
  private workerToJob = new Map<Worker, number>();
  private requestQueue: Array<{
    resolve: (worker: Worker) => void;
    reject: (reason?: unknown) => void;
  }> = [];
  private nextJobId = 0;
  private isShuttingDown = false;
  private workerFactory: (() => Worker) | null = null;
  private factoryPromise: Promise<void> | null = null;

  // Flat v2 SharedArrayBuffer needs no per-worker deserialization copy; baseline is just isolate + caches.
  private maxMemoryPerWorker: number = 32 * 1024 * 1024;
  private readonly HARD_MAX_WORKERS = Math.min(cpus().length, 16);

  private initParams?: {
    tokenizerName: string;
    sharedBinaryBuffer: SharedArrayBuffer;
  };

  private constructor() {}

  public static getInstance(): TokenWorkerPool {
    if (!TokenWorkerPool.instance) {
      TokenWorkerPool.instance = new TokenWorkerPool();
    }
    return TokenWorkerPool.instance;
  }

  public get currentTargetPoolSize() {
    return this.calculateTargetPoolSize();
  }

  private calculateTargetPoolSize(): number {
    const currentWorkerRam = this.workers.length * this.maxMemoryPerWorker;

    const totalFreeIfNoWorkers = freemem() + currentWorkerRam;
    const systemTotalRam = totalmem();

    const systemReserved = Math.max(1024 * 1024 * 1024, systemTotalRam * 0.2);
    let budget = totalFreeIfNoWorkers - systemReserved;

    budget = Math.min(budget, systemTotalRam * 0.5);

    if (budget < this.maxMemoryPerWorker) {
      return 1;
    }

    const safePool = Math.floor(budget / this.maxMemoryPerWorker);
    return Math.max(1, Math.min(this.HARD_MAX_WORKERS, safePool));
  }

  public initialize(
    tokenizerName: string,
    sharedBinaryBuffer: SharedArrayBuffer,
  ): Promise<void> {
    if (this.isShuttingDown) return Promise.resolve();

    this.initParams = { tokenizerName, sharedBinaryBuffer };

    if (this.workerFactory) return Promise.resolve();
    if (this.factoryPromise) return this.factoryPromise;

    this.factoryPromise = (async () => {
      const compiledSeaActive = isSea();
      if (compiledSeaActive) {
        const workerCode = (await resolveAsset(
          "tokenworker.js",
          "utf8",
        )) as string;
        this.workerFactory = () => new Worker(workerCode, { eval: true });
      } else {
        this.workerFactory = () =>
          new Worker(new URL("./worker/tokenworker.js", import.meta.url));
      }
      this.factoryPromise = null;
    })();

    return this.factoryPromise;
  }

  private createWorker(): Worker {
    if (!this.workerFactory) {
      throw new Error("Cannot spawn worker: Pool factory was not initialized.");
    }
    const worker = this.workerFactory();
    this.attachWorkerHandlers(worker);
    return worker;
  }

  private attachWorkerHandlers(worker: Worker) {
    worker.on("message", (data: WorkerResponse) => {
      if ("type" in data && data.type === "ready") {
        if (data.memoryUsage) {
          this.maxMemoryPerWorker = Math.max(
            this.maxMemoryPerWorker,
            Math.min(data.memoryUsage, 128 * 1024 * 1024),
          );
        }
        return;
      }
      if (!("jobId" in data)) return;

      const { jobId } = data;
      const callbacks = this.taskCallbacks.get(jobId);
      if (callbacks) {
        if ("results" in data) {
          if (data.memoryUsage) {
            this.maxMemoryPerWorker = Math.max(
              this.maxMemoryPerWorker,
              Math.min(data.memoryUsage, 128 * 1024 * 1024),
            );
          }
          callbacks.resolve(data.results);
        } else if ("error" in data) {
          const error = new Error(data.error.message);
          error.stack = data.error.stack;
          callbacks.reject(error);
        }
        this.taskCallbacks.delete(jobId);
        this.workerToJob.delete(worker);
        this.releaseWorker(worker);
      }
    });

    worker.on("exit", (code) => {
      if (code !== 0 && !this.isShuttingDown) {
        const { a } = x;
        this.maxMemoryPerWorker = Math.max(
          this.maxMemoryPerWorker * 1.5,
          128 * 1024 * 1024,
        );
        this.handleWorkerCrash(
          worker,
          createError(
            simpleTemplate(a.s.e.c.tc.workerCrashedCode, { Code: code }),
            { immediateExitCode: false },
          ),
        );
      } else {
        this.removeWorker(worker);
      }
    });

    worker.on("error", (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      this.handleWorkerCrash(worker, error);
    });
  }

  private handleWorkerCrash(worker: Worker, err: Error) {
    const jobId = this.workerToJob.get(worker);
    if (jobId !== undefined) {
      const callbacks = this.taskCallbacks.get(jobId);
      if (callbacks) callbacks.reject(err);
      this.taskCallbacks.delete(jobId);
      this.workerToJob.delete(worker);
    }

    this.removeWorker(worker);
    this.enforcePoolSize(this.calculateTargetPoolSize());
  }

  private enforcePoolSize(target: number) {
    if (this.isShuttingDown) return;

    while (this.workers.length > target && this.idleWorkers.length > 0) {
      const w = this.idleWorkers.pop()!;
      this.removeWorker(w);
    }
  }

  private acquireWorker(): Promise<Worker> {
    if (this.isShuttingDown) {
      const { a } = x;
      return Promise.reject(
        createError(a.s.e.c.tc.poolShuttingDown, {
          immediateExitCode: false,
        }),
      );
    }

    const target = this.calculateTargetPoolSize();
    this.enforcePoolSize(target);

    if (this.idleWorkers.length > 0) {
      return Promise.resolve(this.idleWorkers.pop()!);
    }

    if (this.workers.length < target && this.initParams) {
      const worker = this.createWorker();
      worker.postMessage({ type: "init", ...this.initParams });
      this.workers.push(worker);
      return Promise.resolve(worker);
    }

    return new Promise((resolve, reject) => {
      this.requestQueue.push({ resolve, reject });
    });
  }

  private releaseWorker(worker: Worker) {
    if (this.isShuttingDown) {
      this.removeWorker(worker);
      return;
    }

    const targetPoolSize = this.calculateTargetPoolSize();

    if (this.workers.length > targetPoolSize) {
      this.removeWorker(worker);
      this.enforcePoolSize(targetPoolSize);
      return;
    }

    if (this.requestQueue.length > 0) {
      const request = this.requestQueue.shift()!;
      request.resolve(worker);
    } else {
      this.idleWorkers.push(worker);
    }
  }

  private removeWorker(worker: Worker) {
    void worker.terminate();
    this.workers = this.workers.filter((w) => w !== worker);
    this.idleWorkers = this.idleWorkers.filter((w) => w !== worker);
  }

  public async runJob(payload: WorkerJobPayload): Promise<Uint32Array> {
    const worker = await this.acquireWorker();
    const jobId = this.nextJobId++;

    this.workerToJob.set(worker, jobId);

    const jobPromise = new Promise<Uint32Array>((resolve, reject) => {
      this.taskCallbacks.set(jobId, { resolve, reject });
    });

    worker.postMessage({ ...payload, jobId });
    return jobPromise;
  }

  public shutdown() {
    this.isShuttingDown = true;
    const { a } = x;
    const shutdownErr = createError(a.s.e.c.tc.poolShuttingDown, {
      immediateExitCode: false,
    });
    for (const request of this.requestQueue) request.reject(shutdownErr);
    this.requestQueue = [];
    this.taskCallbacks.clear();
    this.workerToJob.clear();
    for (const worker of this.workers) void worker.terminate();
    this.workers = [];
    this.idleWorkers = [];
    this.workerFactory = null;
    this.factoryPromise = null;
    // @ts-expect-error cleanup
    TokenWorkerPool.instance = undefined;
  }
}

function countApproximateTokens(str: string | null | undefined): number {
  if (!str) return 0;
  const cjkMatches = str.match(DUMMY_CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const cjkTokens = cjkCount * 1.5;

  const emojiMatches = str.match(DUMMY_EMOJI_REGEX);
  const emojiCount = emojiMatches ? emojiMatches.length : 0;
  const emojiTokens = emojiCount * 2;

  const remainingText = str
    .replace(DUMMY_CJK_REGEX, "")
    .replace(DUMMY_EMOJI_REGEX, "");
  const otherTokens = remainingText.length / 4;

  return Math.ceil(cjkTokens + emojiTokens + otherTokens);
}

/**
 * Count each input and return counts in input order.
 *
 * Chunking is an implementation detail: inputs are independent, results are
 * written back at their original index, and no count may depend on how the
 * batch was split. Batches below the char thresholds, or with `numWorkers: 1`,
 * stay on the main thread; larger ones are balanced across the pool
 * (longest-first when one input dominates), and a failed chunk is retried
 * twice before the error surfaces.
 *
 * `"dummy"` is a sentinel rather than a tokenizer: counts come from the local
 * `countApproximateTokens` heuristic and no `.bin` cache is touched.
 */
export async function countTokensInParallel(
  tokenizerName: string,
  inputs: ParallelCountInput[],
  options: { numWorkers?: number } = {},
): Promise<number[]> {
  if (tokenizerName === "dummy") {
    return inputs.map((input) => {
      const { text, text_pair, options: tokOpts } = input;
      let tokenCount = countApproximateTokens(text);
      if (text_pair) {
        tokenCount += countApproximateTokens(text_pair);
        tokenCount += 1;
      }
      if (tokOpts?.add_special_tokens) {
        tokenCount += 3;
      }
      return tokenCount;
    });
  }

  const inputCount = inputs.length;
  if (inputCount === 0) return [];

  const { sharedBinaryBuffer } =
    await getSerializedSharedBuffers(tokenizerName);

  // Single O(N) pass to measure total chars, skew, and whether inputs share uniform simple options
  let totalChars = 0;
  let maxItemChars = 0;
  let isUniformSimple = true;
  const firstAddSpecial = inputs[0]?.options?.add_special_tokens ?? true;

  for (let i = 0; i < inputCount; i++) {
    const item = inputs[i]!;
    const itemChars = item.text.length + (item.text_pair?.length ?? 0);
    totalChars += itemChars;
    if (itemChars > maxItemChars) maxItemChars = itemChars;
    if (
      isUniformSimple &&
      (item.text_pair ||
        (item.options?.add_special_tokens ?? true) !== firstAddSpecial)
    ) {
      isUniformSimple = false;
    }
  }

  // Main-thread fast path: skip worker spawn + IPC when overhead would exceed savings
  if (
    inputCount === 1 ||
    options.numWorkers === 1 ||
    totalChars < MAIN_THREAD_CHAR_THRESHOLD
  ) {
    const tokenizer = loadTokenizer(tokenizerName, sharedBinaryBuffer);
    const out = new Array<number>(inputCount);
    if (isUniformSimple) {
      for (let i = 0; i < inputCount; i++) {
        out[i] = tokenizer.countSimple(inputs[i]!.text, firstAddSpecial);
      }
    } else {
      for (let i = 0; i < inputCount; i++) {
        const item = inputs[i]!;
        out[i] = tokenizer.count(item.text, item.text_pair, item.options);
      }
    }
    return out;
  }

  const pool = TokenWorkerPool.getInstance();
  await pool.initialize(tokenizerName, sharedBinaryBuffer);

  const currentSafePoolSize = pool.currentTargetPoolSize;
  const maxWorkers = options.numWorkers
    ? Math.min(options.numWorkers, currentSafePoolSize)
    : currentSafePoolSize;

  const desiredWorkers = Math.min(
    maxWorkers,
    inputCount,
    Math.max(1, Math.ceil(totalChars / MIN_CHARS_PER_WORKER)),
  );

  if (desiredWorkers <= 1) {
    const tokenizer = loadTokenizer(tokenizerName, sharedBinaryBuffer);
    const out = new Array<number>(inputCount);
    if (isUniformSimple) {
      for (let i = 0; i < inputCount; i++) {
        out[i] = tokenizer.countSimple(inputs[i]!.text, firstAddSpecial);
      }
    } else {
      for (let i = 0; i < inputCount; i++) {
        const item = inputs[i]!;
        out[i] = tokenizer.count(item.text, item.text_pair, item.options);
      }
    }
    return out;
  }

  const avgChars = totalChars / inputCount;
  const isSkewed = maxItemChars > avgChars * 2 && inputCount > desiredWorkers;

  interface IndexedChunk {
    indices: number[];
    payload: WorkerJobPayload;
  }

  const indexedChunks: IndexedChunk[] = [];

  if (!isSkewed) {
    // O(N) contiguous byte-budgeted chunks with dynamic target rebalancing
    let remainingChars = totalChars;
    let start = 0;
    let accumChars = 0;

    for (let i = 0; i < inputCount; i++) {
      const item = inputs[i]!;
      accumChars += item.text.length + (item.text_pair?.length ?? 0);
      const isLast = i === inputCount - 1;
      const chunksRemaining = desiredWorkers - indexedChunks.length;
      const targetChunkChars = Math.ceil(remainingChars / chunksRemaining);

      if (isLast || (chunksRemaining > 1 && accumChars >= targetChunkChars)) {
        const end = i + 1;
        const indices = new Array<number>(end - start);
        for (let k = start; k < end; k++) indices[k - start] = k;

        if (isUniformSimple) {
          const texts = new Array<string>(end - start);
          for (let k = start; k < end; k++) texts[k - start] = inputs[k]!.text;
          indexedChunks.push({
            indices,
            payload: {
              type: "count_simple",
              tokenizerName,
              sharedBinaryBuffer,
              texts,
              addSpecialTokens: firstAddSpecial,
            },
          });
        } else {
          indexedChunks.push({
            indices,
            payload: {
              type: "count",
              tokenizerName,
              sharedBinaryBuffer,
              inputs: inputs.slice(start, end),
            },
          });
        }

        remainingChars -= accumChars;
        start = end;
        accumChars = 0;
      }
    }
  } else {
    // Greedy LPT byte-balanced assignment to eliminate stragglers on skewed inputs
    const order = new Array<number>(inputCount);
    for (let i = 0; i < inputCount; i++) order[i] = i;
    order.sort((a, b) => {
      const la = inputs[a]!.text.length + (inputs[a]!.text_pair?.length ?? 0);
      const lb = inputs[b]!.text.length + (inputs[b]!.text_pair?.length ?? 0);
      return lb - la;
    });

    const bucketIndices: number[][] = Array.from(
      { length: desiredWorkers },
      () => [],
    );
    const bucketChars = new Float64Array(desiredWorkers);

    for (let i = 0; i < inputCount; i++) {
      const idx = order[i]!;
      let minBucket = 0;
      let minLoad = bucketChars[0]!;
      for (let b = 1; b < desiredWorkers; b++) {
        const load = bucketChars[b]!;
        if (load < minLoad) {
          minLoad = load;
          minBucket = b;
        }
      }
      bucketIndices[minBucket]!.push(idx);
      const item = inputs[idx]!;
      bucketChars[minBucket] =
        minLoad + item.text.length + (item.text_pair?.length ?? 0);
    }

    for (let b = 0; b < desiredWorkers; b++) {
      const indices = bucketIndices[b]!;
      if (indices.length === 0) continue;
      if (isUniformSimple) {
        const texts = indices.map((idx) => inputs[idx]!.text);
        indexedChunks.push({
          indices,
          payload: {
            type: "count_simple",
            tokenizerName,
            sharedBinaryBuffer,
            texts,
            addSpecialTokens: firstAddSpecial,
          },
        });
      } else {
        const chunkInputs = indices.map((idx) => inputs[idx]!);
        indexedChunks.push({
          indices,
          payload: {
            type: "count",
            tokenizerName,
            sharedBinaryBuffer,
            inputs: chunkInputs,
          },
        });
      }
    }
  }

  const finalResults = new Array<number>(inputCount);

  const workerPromises = indexedChunks.map(async (chunk) => {
    let retries = 2;
    while (true) {
      try {
        const counts = await pool.runJob(chunk.payload);
        const { indices } = chunk;
        for (let i = 0; i < indices.length; i++) {
          finalResults[indices[i]!] = counts[i] ?? 0;
        }
        return;
      } catch (err) {
        if (retries <= 0) throw err;
        retries--;
        errlog(
          { level: "warn" },
          simpleTemplate(x.a.s.m.c.tc.workerOomRetry, {
            Retries: retries,
          }),
        );
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  });

  await Promise.all(workerPromises);
  return finalResults;
}

export async function countTokens(
  tokenizerName: string,
  textToTokenize: string,
  options: { text_pair?: string | null; add_special_tokens?: boolean } = {},
): Promise<number> {
  const input: ParallelCountInput = {
    text: textToTokenize,
    text_pair: options.text_pair,
    options: { add_special_tokens: options.add_special_tokens },
  };

  const results = await countTokensInParallel(tokenizerName, [input], {
    numWorkers: 1,
  });
  return results[0] ?? 0;
}

/**
 * Tear down the worker pool and drop its singleton. Required in a `finally`
 * after counting: idle workers keep the event loop alive, so skipping this
 * prevents the CLI from exiting. Idempotent; safe when no pool was created.
 */
export function shutdownTokenCounter() {
  if (TokenWorkerPool["instance"]) {
    TokenWorkerPool.getInstance().shutdown();
  }
}
