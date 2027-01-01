/*
SPDX-License-Identifier: Apache-2.0 OR LicenseRef-MITNC-1.0

This file contains a stripped down adaptation of the
tokenizer from Huggingface's Transformers.js.
Entirely LLM refactored.

Original transformers.js work:
Copyright The Hugging Face Inc. team.
Licensed under the Apache License, Version 2.0 (without any NO CLAUDE clause);
you may not use this file except in compliance with the License.
You may obtain a copy of the License at
https://www.apache.org/licenses/LICENSE-2.0 (see LICENSE-APACHE-2.0)
Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.

This derivative library file (including telocity modifications) is
dual-licensed under the Apache License, Version 2.0 (without any NO CLAUDE
clause) and the repository LICENSE (MIT + NO CLAUDE License / MITNC-1.0).
Non-derivative parts of telocity (such as CLI commands and UI) are licensed
solely under LICENSE (MITNC-1.0).
*/

/*
 * Local divergences from the upstream Transformers.js tokenizer:
 * - This is the runtime half of the flat v2 binary compiled by
 *   `tokencounter.ts`; it has no `tokenizer.json`, file, or network path and
 *   receives a `SharedArrayBuffer` over `postMessage`.
 * - Count-only: text is reduced to a number; tokens are never materialized,
 *   decoded, or returned.
 * - Only a subset of normalizer, pre-tokenizer, and post-processor stages is
 *   implemented. Unsupported stages fall through silently, degrading counts
 *   instead of failing.
 * - Added tokens are matched by content string only; the other HF fields are
 *   ignored.
 * - The module can run twice in one process: imported on the main thread for
 *   the fast path, and evaluated as a standalone worker script (including the
 *   SEA copy). Keep top-level effects behind `if (port)`, add no top-level I/O
 *   or imports beyond `node:worker_threads`, and keep the worker copy plain
 *   ESM: `build.ts` copies it verbatim, without transpiling, minifying, or
 *   bundling it.
 */

import { parentPort } from "node:worker_threads";

/**
 * Flat v2 binary header constants, shared with `tokencounter.ts` (the writer)
 * and consumed here by `parseBinaryTokenizer`. `HEADER_U32_COUNT` is the
 * header length in 32-bit words; `BIN_MAGIC`/`BIN_VERSION` gate the on-disk
 * cache, so bump the version whenever the header or section layout changes.
 * The `FLAG_*` bits are computed by the compiler from the vocab, merges, and
 * suffixes and must stay truthful: the counter uses them to skip work, so a
 * wrong bit changes counts.
 */
export const BIN_MAGIC = 0x4b544c54; // "TLTK"
export const BIN_VERSION = 2;
export const HEADER_U32_COUNT = 16;

export const FLAG_BYTE_FALLBACK = 1 << 0;
export const FLAG_ALL_256_BYTES_IN_VOCAB = 1 << 1;
export const FLAG_ALL_MERGE_SYMS_IN_VOCAB = 1 << 2;
export const FLAG_HAS_UNK_TOKEN = 1 << 3;
export const FLAG_HAS_EOW_SUFFIX = 1 << 4;
export const FLAG_HAS_CONT_SUFFIX = 1 << 5;
export const FLAG_ALL_256_BYTE_SYMS_VALID = 1 << 6;

const INF_RANK = 0x7fffffff;
const SMALL_BPE_THRESHOLD = 48;
const MAX_CACHE_LENGTH = 256;
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_U16 = new Uint16Array(0);

/**
 * @template K, V
 */
class FastCache {
  /**
   * @param {number} [maxSize]
   */
  constructor(maxSize = 100) {
    /** @type {number} */
    this.maxSize = maxSize;
    /** @type {Map<K, V>} */
    this.current = new Map();
    /** @type {Map<K, V>} */
    this.old = new Map();
  }

  /**
   * @param {K} key
   * @returns {V | undefined}
   */
  get(key) {
    let item = this.current.get(key);
    if (item !== undefined) return item;
    item = this.old.get(key);
    if (item !== undefined) {
      this.current.set(key, item);
      if (this.current.size >= this.maxSize) {
        this.old = this.current;
        this.current = new Map();
      }
      return item;
    }
    return undefined;
  }

  /**
   * @param {K} key
   * @param {V} value
   * @returns {void}
   */
  set(key, value) {
    if (this.current.has(key)) {
      this.current.set(key, value);
    } else {
      this.current.set(key, value);
      if (this.current.size >= this.maxSize) {
        this.old = this.current;
        this.current = new Map();
      }
    }
  }
}

/**
 * Rewrites applied to `Split`/`Replace` regex strings before they are compiled
 * as JavaScript `RegExp`: syntax used by the tokenizer files the presets
 * download but that JavaScript rejects (inline case-insensitive groups and
 * similar). The substitutions are lossy approximations and cover only the
 * patterns seen so far; another tokenizer using different syntax still throws
 * while loading.
 */
const PROBLEMATIC_REPLACERS = [
  {
    re: /(?:'\(\?i:\[sdmt\]\|ll\|ve\|re|\(\?i:'s\|'t\|'re\|'ve\|'m\|'ll\|'d)\)/g,
    replacement: "'(?:[sS]|[dD]|[mM]|[tT]|ll|Ll|lL|LL|ve|Ve|vE|VE|re|Re|rE|RE)",
  },
];

/** @type {string[] | null} */
let _BYTES_TO_UNICODE = null;

/**
 * GPT-2 byte-to-unicode alphabet: the fixed 256-entry mapping from each byte
 * to a printable symbol. `tokencounter.ts` uses the same table to line bytes up
 * with vocab entries, so a ByteLevel vocabulary must be built with it. The
 * array is memoized.
 *
 * @returns {string[]}
 */
export function getBytesToUnicode() {
  if (_BYTES_TO_UNICODE) {
    return _BYTES_TO_UNICODE;
  }
  const initialBytes = new Set([
    ...Array.from({ length: 126 - 33 + 1 }, (_, i) => i + 33),
    ...Array.from({ length: 172 - 161 + 1 }, (_, i) => i + 161),
    ...Array.from({ length: 255 - 174 + 1 }, (_, i) => i + 174),
  ]);
  const byteToChar = Array.from({ length: 256 }, () => "");
  let invisibleCharCodepoint = 256;
  for (let byte = 0; byte < 256; ++byte) {
    if (initialBytes.has(byte)) {
      byteToChar[byte] = String.fromCharCode(byte);
    } else {
      byteToChar[byte] = String.fromCharCode(invisibleCharCodepoint++);
    }
  }
  _BYTES_TO_UNICODE = byteToChar;
  return byteToChar;
}

/**
 * @typedef {Object} PatternConfig
 * @property {string} [Regex]
 * @property {string} [String]
 */

/**
 * @param {PatternConfig | null | undefined} patternConfig
 * @param {boolean} [invert]
 * @returns {RegExp | null}
 */
function createPattern(patternConfig, invert = true) {
  if (!patternConfig) {
    return null;
  }
  if (patternConfig.Regex !== undefined) {
    let regexStr = patternConfig.Regex;
    for (const { re, replacement } of PROBLEMATIC_REPLACERS) {
      regexStr = regexStr.replace(re, replacement);
    }
    regexStr = regexStr.replace(/\(([#&~])\)/g, "(?:$1)");

    // Fix possessive quantifiers (e.g., ?+, ++, *+) which cause "Nothing to repeat" in JS
    regexStr = regexStr.replace(/([*+?])\+/g, "$1");

    return new RegExp(regexStr, "gu");
  }
  if (patternConfig.String !== undefined) {
    return new RegExp(RegExp.escape(patternConfig.String), invert ? "gu" : "g");
  }
  return null;
}

/**
 * @param {RegExp} re
 * @returns {boolean}
 */
function regexHasCaptureGroups(re) {
  const probe = new RegExp(re.source + "|").exec("");
  return probe !== null && probe.length > 1;
}

/**
 * @typedef {Object} NormalizerConfig
 * @property {string} type
 * @property {PatternConfig} [pattern]
 * @property {string} [content]
 * @property {NormalizerConfig[]} [normalizers]
 */

/**
 * @param {NormalizerConfig | null | undefined} config
 * @returns {((text: string) => string) | null}
 */
function createNormalizer(config) {
  if (!config) {
    return null;
  }
  switch (config.type) {
    case "NFC":
      return (text) => text.normalize("NFC");
    case "Replace": {
      const content = config.content ?? "";
      if (config.pattern?.String !== undefined) {
        const str = config.pattern.String;
        if (!str) return null;
        return (text) =>
          text.indexOf(str) === -1 ? text : text.replaceAll(str, content);
      }
      const pattern = createPattern(config.pattern);
      return pattern ? (text) => text.replace(pattern, content) : null;
    }
    case "Sequence": {
      /** @type {((text: string) => string)[]} */
      const normalizers = [];
      const raw = config.normalizers;
      if (raw) {
        for (let i = 0; i < raw.length; i++) {
          const fn = createNormalizer(raw[i]);
          if (fn) normalizers.push(fn);
        }
      }
      if (normalizers.length === 0) return null;
      if (normalizers.length === 1) return normalizers[0] ?? null;
      return (text) => {
        let acc = text;
        for (let i = 0; i < normalizers.length; i++) {
          const fn = normalizers[i];
          if (fn) acc = fn(acc);
        }
        return acc;
      };
    }
    default:
      return null;
  }
}

/**
 * @typedef {Object} PreTokenizerConfig
 * @property {string} type
 * @property {PreTokenizerConfig[]} [pretokenizers]
 * @property {PatternConfig} [pattern]
 * @property {boolean} [invert]
 * @property {string} [behavior]
 * @property {boolean} [add_prefix_space]
 * @property {boolean} [use_regex]
 * @property {string} [content]
 */

const BYTE_LEVEL_REGEX =
  /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;

/**
 * @param {string} token
 * @param {string[]} byteToChar
 * @returns {string}
 */
function encodeByteLevelFallback(token, byteToChar) {
  let str = "";
  const len = token.length;
  for (let i = 0; i < len; i++) {
    let c = token.charCodeAt(i);
    if (c < 0x80) {
      str += /** @type {string} */ (byteToChar[c]);
    } else if (c < 0x800) {
      str +=
        /** @type {string} */ (byteToChar[(c >> 6) | 0xc0]) +
        /** @type {string} */ (byteToChar[(c & 0x3f) | 0x80]);
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const low = token.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++;
        c = 0x10000 + (((c & 0x3ff) << 10) | (low & 0x3ff));
        str +=
          /** @type {string} */ (byteToChar[(c >> 18) | 0xf0]) +
          /** @type {string} */ (byteToChar[((c >> 12) & 0x3f) | 0x80]) +
          /** @type {string} */ (byteToChar[((c >> 6) & 0x3f) | 0x80]) +
          /** @type {string} */ (byteToChar[(c & 0x3f) | 0x80]);
      } else {
        str +=
          /** @type {string} */ (byteToChar[(c >> 12) | 0xe0]) +
          /** @type {string} */ (byteToChar[((c >> 6) & 0x3f) | 0x80]) +
          /** @type {string} */ (byteToChar[(c & 0x3f) | 0x80]);
      }
    } else {
      str +=
        /** @type {string} */ (byteToChar[(c >> 12) | 0xe0]) +
        /** @type {string} */ (byteToChar[((c >> 6) & 0x3f) | 0x80]) +
        /** @type {string} */ (byteToChar[(c & 0x3f) | 0x80]);
    }
  }
  return str;
}

/**
 * Compile a single pre-tokenizer stage that streams emitted pieces into `nextSink`.
 * @param {PreTokenizerConfig | null | undefined} config
 * @param {(piece: string) => void} nextSink
 * @returns {(text: string) => void}
 */
function createStageStreamer(config, nextSink) {
  if (!config) {
    return (text) => {
      if (text) nextSink(text);
    };
  }
  switch (config.type) {
    case "Sequence": {
      const list = config.pretokenizers;
      if (!list || list.length === 0) {
        return (text) => {
          if (text) nextSink(text);
        };
      }
      let sink = nextSink;
      for (let i = list.length - 1; i >= 0; i--) {
        sink = createStageStreamer(list[i], sink);
      }
      return sink;
    }
    case "Split": {
      const behavior = config.behavior?.toLowerCase() ?? "";
      const invert = !!config.invert;

      // Fast path for literal string split (e.g. Gemma's Split(" "))
      if (config.pattern?.String !== undefined) {
        const str = config.pattern.String;
        if (!str) {
          return (text) => {
            if (text) nextSink(text);
          };
        }
        const strLen = str.length;
        if (invert) {
          return (text) => {
            if (!text) return;
            let pos = text.indexOf(str, 0);
            while (pos !== -1) {
              nextSink(str);
              pos = text.indexOf(str, pos + strLen);
            }
          };
        }
        if (behavior === "removed") {
          return (text) => {
            if (!text) return;
            let pos = text.indexOf(str, 0);
            if (pos === -1) {
              nextSink(text);
              return;
            }
            let lastIndex = 0;
            while (pos !== -1) {
              if (pos > lastIndex) nextSink(text.slice(lastIndex, pos));
              lastIndex = pos + strLen;
              pos = text.indexOf(str, lastIndex);
            }
            if (lastIndex < text.length) nextSink(text.slice(lastIndex));
          };
        }
        return (text) => {
          if (!text) return;
          let pos = text.indexOf(str, 0);
          if (pos === -1) {
            nextSink(text);
            return;
          }
          let lastIndex = 0;
          while (pos !== -1) {
            if (pos > lastIndex) nextSink(text.slice(lastIndex, pos));
            nextSink(str);
            lastIndex = pos + strLen;
            pos = text.indexOf(str, lastIndex);
          }
          if (lastIndex < text.length) nextSink(text.slice(lastIndex));
        };
      }

      const pattern = createPattern(config.pattern, invert);
      if (!pattern) {
        return (text) => {
          if (text) nextSink(text);
        };
      }

      if (invert) {
        return (text) => {
          if (!text) return;
          pattern.lastIndex = 0;
          let m;
          while ((m = pattern.exec(text)) !== null) {
            const val = m[0];
            if (val) nextSink(val);
            if (pattern.lastIndex === m.index) pattern.lastIndex++;
          }
        };
      }

      if (behavior === "removed") {
        return (text) => {
          if (!text) return;
          pattern.lastIndex = 0;
          let m = pattern.exec(text);
          if (m === null) {
            nextSink(text);
            return;
          }
          let lastIndex = 0;
          while (m !== null) {
            const idx = m.index;
            if (idx > lastIndex) {
              nextSink(text.slice(lastIndex, idx));
            }
            lastIndex = idx + m[0].length;
            if (pattern.lastIndex === idx) pattern.lastIndex++;
            m = pattern.exec(text);
          }
          if (lastIndex < text.length) {
            nextSink(text.slice(lastIndex));
          }
        };
      }

      const hasCaptureGroups = regexHasCaptureGroups(pattern);
      if (!hasCaptureGroups) {
        return (text) => {
          if (!text) return;
          pattern.lastIndex = 0;
          let m = pattern.exec(text);
          if (m === null) {
            nextSink(text);
            return;
          }
          let lastIndex = 0;
          while (m !== null) {
            const idx = m.index;
            if (idx > lastIndex) {
              nextSink(text.slice(lastIndex, idx));
            }
            const matchVal = m[0];
            if (matchVal.length > 0) {
              nextSink(matchVal);
            }
            lastIndex = idx + matchVal.length;
            if (pattern.lastIndex === idx) pattern.lastIndex++;
            m = pattern.exec(text);
          }
          if (lastIndex < text.length) {
            nextSink(text.slice(lastIndex));
          }
        };
      }

      return (text) => {
        if (!text) return;
        pattern.lastIndex = 0;
        let m = pattern.exec(text);
        if (m === null) {
          nextSink(text);
          return;
        }
        let lastIndex = 0;
        while (m !== null) {
          const idx = m.index;
          if (idx > lastIndex) {
            nextSink(text.slice(lastIndex, idx));
          }
          const matchVal = m[0];
          for (let i = 1; i < m.length; i++) {
            const cap = m[i];
            if (cap) nextSink(cap);
          }
          lastIndex = idx + matchVal.length;
          if (pattern.lastIndex === idx) pattern.lastIndex++;
          m = pattern.exec(text);
        }
        if (lastIndex < text.length) {
          nextSink(text.slice(lastIndex));
        }
      };
    }
    case "ByteLevel": {
      // Non-fused fallback (only used if ByteLevel is NOT the final stage or EOW suffix is used)
      const { add_prefix_space = false, use_regex = true } = config;
      const re = new RegExp(BYTE_LEVEL_REGEX.source, BYTE_LEVEL_REGEX.flags);
      const byteToChar = getBytesToUnicode();
      if (!use_regex) {
        return (text) => {
          if (!text) return;
          const processed =
            add_prefix_space && text.charCodeAt(0) !== 32 ? " " + text : text;
          nextSink(encodeByteLevelFallback(processed, byteToChar));
        };
      }
      return (text) => {
        if (!text) return;
        const processed =
          add_prefix_space && text.charCodeAt(0) !== 32 ? " " + text : text;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(processed)) !== null) {
          if (m[0]) nextSink(encodeByteLevelFallback(m[0], byteToChar));
        }
      };
    }
    case "Replace": {
      const content = config.content ?? "";
      if (config.pattern?.String !== undefined) {
        const str = config.pattern.String;
        return (text) => {
          if (!text) return;
          nextSink(
            !str || text.indexOf(str) === -1
              ? text
              : text.replaceAll(str, content),
          );
        };
      }
      const pattern = createPattern(config.pattern);
      return (text) => {
        if (!text) return;
        nextSink(pattern ? text.replace(pattern, content) : text);
      };
    }
    default:
      return (text) => {
        if (text) nextSink(text);
      };
  }
}

/**
 * @typedef {Object} TemplateItem
 * @property {Object} [SpecialToken]
 * @property {string} [SpecialToken.id]
 * @property {string} [SpecialToken.type]
 * @property {Object} [Sequence]
 * @property {string} [Sequence.id]
 * @property {string} [Sequence.type]
 */

/**
 * @typedef {Object} TemplateConfig
 * @property {string} type
 * @property {TemplateItem[]} [single]
 * @property {TemplateItem[]} [pair]
 */

/**
 * @typedef {Object} PostProcessorConfig
 * @property {string} type
 * @property {TemplateConfig[]} [processors]
 * @property {TemplateItem[]} [single]
 * @property {TemplateItem[]} [pair]
 */

/**
 * @typedef {Object} FlatTokenizerMeta
 * @property {NormalizerConfig | null} [normalizer]
 * @property {PreTokenizerConfig | null} [pre_tokenizer]
 * @property {PostProcessorConfig | null} [post_processor]
 * @property {string[]} [added_tokens]
 * @property {boolean} validBos
 * @property {boolean} validEos
 * @property {boolean} validSep
 * @property {Record<string, boolean>} validTemplateTokens
 */

/**
 * @typedef {Object} ParsedBinaryTokenizer
 * @property {number} flags
 * @property {number} vocabCount
 * @property {number} totalSymbolCount
 * @property {Uint32Array} mergeTable
 * @property {number} mergeMask
 * @property {Int32Array} byteToSym
 * @property {Int32Array} asciiToSym
 * @property {Uint32Array} cpTable
 * @property {number} cpMask
 * @property {Uint32Array} eowTable
 * @property {number} eowMask
 * @property {Uint32Array} byteInVocabBitset
 * @property {Uint16Array} nonVocabFallbackCount
 * @property {Uint16Array} continuingFallbackCount
 * @property {FlatTokenizerMeta} meta
 */

/**
 * @param {number} n
 * @returns {number}
 */
function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Zero-copy view parser over the flat v2 SharedArrayBuffer / ArrayBuffer.
 *
 * Every section is 4-byte aligned by the compiler and viewed in place; only
 * the trailing metadata is materialized as JSON. The buffer must therefore
 * outlive the tokenizer and must not be mutated. Throws on a short buffer or a
 * magic/version mismatch; in a worker the message handler reports that as a
 * job error, while main-thread callers see the throw directly.
 *
 * @param {ArrayBufferLike} sharedBinaryBuffer
 * @returns {ParsedBinaryTokenizer}
 */
function parseBinaryTokenizer(sharedBinaryBuffer) {
  if (sharedBinaryBuffer.byteLength < HEADER_U32_COUNT * 4) {
    throw new Error("Invalid tokenizer binary: buffer too small.");
  }
  const header = new Uint32Array(sharedBinaryBuffer, 0, HEADER_U32_COUNT);
  const magic = /** @type {number} */ (header[0]);
  const version = /** @type {number} */ (header[1]);
  if (magic !== BIN_MAGIC || version !== BIN_VERSION) {
    throw new Error(
      `Unsupported tokenizer binary format (magic=0x${magic.toString(16)}, version=${version}).`,
    );
  }

  const flags = /** @type {number} */ (header[2]);
  const vocabCount = /** @type {number} */ (header[3]);
  const totalSymbolCount = /** @type {number} */ (header[4]);
  const mergeTableOffset = /** @type {number} */ (header[5]);
  const mergeTableCapacity = /** @type {number} */ (header[6]);
  const byteToSymOffset = /** @type {number} */ (header[7]);
  const asciiToSymOffset = /** @type {number} */ (header[8]);
  const cpTableOffset = /** @type {number} */ (header[9]);
  const cpTableCapacity = /** @type {number} */ (header[10]);
  const eowTableOffset = /** @type {number} */ (header[11]);
  const eowTableCapacity = /** @type {number} */ (header[12]);
  const extraTablesOffset = /** @type {number} */ (header[13]);
  const metaOffset = /** @type {number} */ (header[14]);
  const metaByteLength = /** @type {number} */ (header[15]);

  const mergeTable =
    mergeTableCapacity > 0
      ? new Uint32Array(
          sharedBinaryBuffer,
          mergeTableOffset,
          mergeTableCapacity * 4,
        )
      : EMPTY_U32;
  const byteToSym = new Int32Array(sharedBinaryBuffer, byteToSymOffset, 256);
  const asciiToSym = new Int32Array(sharedBinaryBuffer, asciiToSymOffset, 128);
  const cpTable =
    cpTableCapacity > 0
      ? new Uint32Array(sharedBinaryBuffer, cpTableOffset, cpTableCapacity * 2)
      : EMPTY_U32;
  const eowTable =
    eowTableCapacity > 0
      ? new Uint32Array(
          sharedBinaryBuffer,
          eowTableOffset,
          eowTableCapacity * 2,
        )
      : EMPTY_U32;

  const byteInVocabBitset = new Uint32Array(
    sharedBinaryBuffer,
    extraTablesOffset,
    8,
  );
  let extraCursor = extraTablesOffset + 32;

  const nonVocabCount = totalSymbolCount - vocabCount;
  /** @type {Uint16Array<ArrayBufferLike>} */
  let nonVocabFallbackCount = EMPTY_U16;
  if (nonVocabCount > 0) {
    nonVocabFallbackCount = new Uint16Array(
      sharedBinaryBuffer,
      extraCursor,
      nonVocabCount,
    );
    extraCursor += align4(nonVocabCount * 2);
  }

  /** @type {Uint16Array<ArrayBufferLike>} */
  let continuingFallbackCount = EMPTY_U16;
  if ((flags & FLAG_HAS_CONT_SUFFIX) !== 0 && totalSymbolCount > 0) {
    continuingFallbackCount = new Uint16Array(
      sharedBinaryBuffer,
      extraCursor,
      totalSymbolCount,
    );
  }

  const metaJsonStr = Buffer.from(
    sharedBinaryBuffer,
    metaOffset,
    metaByteLength,
  ).toString("utf8");
  /** @type {FlatTokenizerMeta} */
  const meta = JSON.parse(metaJsonStr);

  return {
    flags,
    vocabCount,
    totalSymbolCount,
    mergeTable,
    mergeMask: mergeTableCapacity > 0 ? mergeTableCapacity - 1 : 0,
    byteToSym,
    asciiToSym,
    cpTable,
    cpMask: cpTableCapacity > 0 ? cpTableCapacity - 1 : 0,
    eowTable,
    eowMask: eowTableCapacity > 0 ? eowTableCapacity - 1 : 0,
    byteInVocabBitset,
    nonVocabFallbackCount,
    continuingFallbackCount,
    meta,
  };
}

/**
 * @typedef {Object} BpeCounter
 * @property {(rawToken: string) => number} countRawByteLevel
 * @property {(rawToken: string) => number} countRawByteLevelPrefixSpace
 * @property {(token: string) => number} countCodePointToken
 */

/**
 * Create an integer-ID hybrid BPE counter backed directly by the flat SharedArrayBuffer views.
 * @param {ParsedBinaryTokenizer} bin
 * @returns {BpeCounter}
 */
function createBPECounterFromBinary(bin) {
  const {
    flags,
    vocabCount,
    mergeTable,
    mergeMask,
    byteToSym,
    asciiToSym,
    cpTable,
    cpMask,
    eowTable,
    eowMask,
    byteInVocabBitset,
    nonVocabFallbackCount,
    continuingFallbackCount,
  } = bin;

  const hasMerges = mergeTable.length > 0;
  const byteFallback = (flags & FLAG_BYTE_FALLBACK) !== 0;
  const all256BytesInVocab = (flags & FLAG_ALL_256_BYTES_IN_VOCAB) !== 0;
  const allMergeSymsInVocab = (flags & FLAG_ALL_MERGE_SYMS_IN_VOCAB) !== 0;
  const hasUnkToken = (flags & FLAG_HAS_UNK_TOKEN) !== 0;
  const hasEowSuffix = (flags & FLAG_HAS_EOW_SUFFIX) !== 0;
  const hasContSuffix = (flags & FLAG_HAS_CONT_SUFFIX) !== 0;
  const all256ByteSymsValid = (flags & FLAG_ALL_256_BYTE_SYMS_VALID) !== 0;
  const fastCountMode = allMergeSymsInVocab && !hasContSuffix;

  /** @type {FastCache<string, number>} */
  const bpeCache = new FastCache(32768);

  // Reusable scratch buffers — preallocated non-null so hot loops need zero null checks.
  let idsCap = 256;
  let ids = new Int32Array(idsCap);
  const smallRanks = new Int32Array(SMALL_BPE_THRESHOLD + 2);
  const smallMerged = new Int32Array(SMALL_BPE_THRESHOLD + 2);

  let heapCap = 256;
  let prev = new Int32Array(heapCap);
  let next = new Int32Array(heapCap);
  let alive = new Uint8Array(heapCap);
  let heapRank = new Int32Array(heapCap * 4);
  let heapPos = new Int32Array(heapCap * 4);
  let heapSize = 0;

  /**
   * @param {number} n
   */
  function ensureIdsCapacity(n) {
    if (n > idsCap) {
      let nextCap = idsCap;
      while (nextCap < n) nextCap <<= 1;
      idsCap = nextCap;
      ids = new Int32Array(idsCap);
    }
  }

  /**
   * @param {number} n
   */
  function ensureHeapCapacity(n) {
    if (n > heapCap) {
      let nextCap = heapCap;
      while (nextCap < n) nextCap <<= 1;
      heapCap = nextCap;
      prev = new Int32Array(heapCap);
      next = new Int32Array(heapCap);
      alive = new Uint8Array(heapCap);
      heapRank = new Int32Array(heapCap * 4);
      heapPos = new Int32Array(heapCap * 4);
    }
  }

  /**
   * Probe the flat open-addressed merge hash table.
   * Returns `slot << 2` (>= 0) on hit, or -1 on miss.
   * @param {number} l
   * @param {number} r
   * @returns {number}
   */
  function lookupMergeBase(l, r) {
    if (!hasMerges) return -1;
    const lKey = (l + 1) >>> 0;
    const rKey = r >>> 0;
    let slot = Math.imul(l, 0x9e3779b1) ^ Math.imul(r, 0x85ebca6b);
    slot = Math.imul(slot ^ (slot >>> 16), 0x45d9f3b) & mergeMask;
    while (true) {
      const base = slot << 2;
      const k0 = /** @type {number} */ (mergeTable[base]);
      if (k0 === 0) return -1;
      if (k0 === lKey && mergeTable[base + 1] === rKey) {
        return base;
      }
      slot = (slot + 1) & mergeMask;
    }
  }

  /**
   * @param {number} cp
   * @returns {number}
   */
  function lookupNonAsciiCp(cp) {
    if (cpTable.length === 0) return -1;
    let slot = Math.imul(cp ^ (cp >>> 16), 0x45d9f3b) & cpMask;
    while (true) {
      const base = slot << 1;
      const k = /** @type {number} */ (cpTable[base]);
      if (k === 0) return -1;
      if (k === cp) return /** @type {number} */ (cpTable[base + 1]);
      slot = (slot + 1) & cpMask;
    }
  }

  /**
   * @param {number} cp
   * @returns {number}
   */
  function lookupEowCp(cp) {
    if (eowTable.length === 0) return -1;
    const key = (cp + 1) >>> 0;
    let slot = Math.imul(key ^ (key >>> 16), 0x45d9f3b) & eowMask;
    while (true) {
      const base = slot << 1;
      const k = /** @type {number} */ (eowTable[base]);
      if (k === 0) return -1;
      if (k === key) return /** @type {number} */ (eowTable[base + 1]);
      slot = (slot + 1) & eowMask;
    }
  }

  /**
   * @param {number} b
   * @returns {boolean}
   */
  function isByteTokenInVocab(b) {
    return (
      (/** @type {number} */ (byteInVocabBitset[b >>> 5]) & (1 << (b & 31))) !==
      0
    );
  }

  /**
   * @param {number} cp
   * @returns {number}
   */
  function countOovCodePoint(cp) {
    if (byteFallback) {
      if (all256BytesInVocab) {
        return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      }
      if (cp < 0x80) {
        if (isByteTokenInVocab(cp)) return 1;
      } else if (cp < 0x800) {
        if (
          isByteTokenInVocab((cp >> 6) | 0xc0) &&
          isByteTokenInVocab((cp & 0x3f) | 0x80)
        ) {
          return 2;
        }
      } else if (cp < 0x10000) {
        if (
          isByteTokenInVocab((cp >> 12) | 0xe0) &&
          isByteTokenInVocab(((cp >> 6) & 0x3f) | 0x80) &&
          isByteTokenInVocab((cp & 0x3f) | 0x80)
        ) {
          return 3;
        }
      } else {
        if (
          isByteTokenInVocab((cp >> 18) | 0xf0) &&
          isByteTokenInVocab(((cp >> 12) & 0x3f) | 0x80) &&
          isByteTokenInVocab(((cp >> 6) & 0x3f) | 0x80) &&
          isByteTokenInVocab((cp & 0x3f) | 0x80)
        ) {
          return 4;
        }
      }
    }
    return hasUnkToken ? 1 : cp > 0xffff ? 2 : 1;
  }

  /**
   * @param {number} symId
   * @returns {number}
   */
  function countSingleSym(symId) {
    if (symId < vocabCount) return 1;
    return /** @type {number} */ (nonVocabFallbackCount[symId - vocabCount]);
  }

  /**
   * @param {number} rank
   * @param {number} pos
   */
  function heapPush(rank, pos) {
    let idx = heapSize++;
    while (idx > 0) {
      const p = (idx - 1) >>> 1;
      const pRank = /** @type {number} */ (heapRank[p]);
      const pPos = /** @type {number} */ (heapPos[p]);
      if (pRank < rank || (pRank === rank && pPos <= pos)) {
        break;
      }
      heapRank[idx] = pRank;
      heapPos[idx] = pPos;
      idx = p;
    }
    heapRank[idx] = rank;
    heapPos[idx] = pos;
  }

  /**
   * Run BPE on `ids[0..n-1]` (all entries guaranteed >= 0) and return final token count.
   * The linear-scan path for short tokens and the heap path for long ones
   * implement the same merge order and must agree exactly; the tokenizer test
   * pins both against an O(N^2) oracle.
   * @param {number} n
   * @returns {number}
   */
  function runBpeCount(n) {
    if (n <= 0) return 0;
    if (n === 1) {
      return fastCountMode ? 1 : countSingleSym(/** @type {number} */ (ids[0]));
    }
    if (!hasMerges) {
      if (fastCountMode) return n;
      let total = 0;
      for (let i = 0; i < n; i++) {
        const symId = /** @type {number} */ (ids[i]);
        if (hasContSuffix && i < n - 1) {
          total += /** @type {number} */ (continuingFallbackCount[symId]);
        } else {
          total += countSingleSym(symId);
        }
      }
      return total;
    }

    // Fast path for short tokens (n <= SMALL_BPE_THRESHOLD): in-place linear scan
    if (n <= SMALL_BPE_THRESHOLD) {
      let len = n;
      const initLimit = len - 1;
      for (let i = 0; i < initLimit; i++) {
        const base = lookupMergeBase(
          /** @type {number} */ (ids[i]),
          /** @type {number} */ (ids[i + 1]),
        );
        if (base !== -1) {
          smallRanks[i] = /** @type {number} */ (mergeTable[base + 2]);
          smallMerged[i] = /** @type {number} */ (mergeTable[base + 3]);
        } else {
          smallRanks[i] = INF_RANK;
        }
      }

      while (len > 1) {
        let minRank = INF_RANK;
        let bestIdx = -1;
        const limit = len - 1;
        for (let i = 0; i < limit; i++) {
          const r = /** @type {number} */ (smallRanks[i]);
          if (r < minRank) {
            minRank = r;
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;

        const mergedId = /** @type {number} */ (smallMerged[bestIdx]);
        ids[bestIdx] = mergedId;
        len--;

        for (let i = bestIdx + 1; i < len; i++) {
          ids[i] = /** @type {number} */ (ids[i + 1]);
        }

        const newLimit = len - 1;
        for (let i = bestIdx + 1; i < newLimit; i++) {
          smallRanks[i] = /** @type {number} */ (smallRanks[i + 1]);
          smallMerged[i] = /** @type {number} */ (smallMerged[i + 1]);
        }

        if (bestIdx > 0) {
          const bLeft = lookupMergeBase(
            /** @type {number} */ (ids[bestIdx - 1]),
            mergedId,
          );
          if (bLeft !== -1) {
            smallRanks[bestIdx - 1] = /** @type {number} */ (
              mergeTable[bLeft + 2]
            );
            smallMerged[bestIdx - 1] = /** @type {number} */ (
              mergeTable[bLeft + 3]
            );
          } else {
            smallRanks[bestIdx - 1] = INF_RANK;
          }
        }

        if (bestIdx < newLimit) {
          const bRight = lookupMergeBase(
            mergedId,
            /** @type {number} */ (ids[bestIdx + 1]),
          );
          if (bRight !== -1) {
            smallRanks[bestIdx] = /** @type {number} */ (
              mergeTable[bRight + 2]
            );
            smallMerged[bestIdx] = /** @type {number} */ (
              mergeTable[bRight + 3]
            );
          } else {
            smallRanks[bestIdx] = INF_RANK;
          }
        }
      }

      if (fastCountMode) return len;

      let total = 0;
      for (let i = 0; i < len; i++) {
        const symId = /** @type {number} */ (ids[i]);
        if (hasContSuffix && i < len - 1) {
          total += /** @type {number} */ (continuingFallbackCount[symId]);
        } else {
          total += countSingleSym(symId);
        }
      }
      return total;
    }

    // Long-token O(N log N) path: doubly-linked list + 2-int flat min-heap
    ensureHeapCapacity(n);

    for (let i = 0; i < n; i++) {
      prev[i] = i - 1;
      next[i] = i + 1;
      alive[i] = 1;
    }
    next[n - 1] = -1;

    heapSize = 0;
    const initLimit = n - 1;
    for (let i = 0; i < initLimit; i++) {
      const base = lookupMergeBase(
        /** @type {number} */ (ids[i]),
        /** @type {number} */ (ids[i + 1]),
      );
      if (base !== -1) {
        heapPush(/** @type {number} */ (mergeTable[base + 2]), i);
      }
    }

    let mergeCount = 0;

    while (heapSize > 0) {
      const rank = /** @type {number} */ (heapRank[0]);
      const l = /** @type {number} */ (heapPos[0]);

      const lastIdx = --heapSize;
      if (lastIdx > 0) {
        const lastRank = /** @type {number} */ (heapRank[lastIdx]);
        const lastPos = /** @type {number} */ (heapPos[lastIdx]);
        let idx = 0;
        const half = lastIdx >>> 1;
        while (idx < half) {
          const left = (idx << 1) + 1;
          const right = left + 1;
          let smallest = left;
          let sRank = /** @type {number} */ (heapRank[left]);
          let sPos = /** @type {number} */ (heapPos[left]);
          if (right < lastIdx) {
            const rRank = /** @type {number} */ (heapRank[right]);
            const rPos = /** @type {number} */ (heapPos[right]);
            if (rRank < sRank || (rRank === sRank && rPos < sPos)) {
              smallest = right;
              sRank = rRank;
              sPos = rPos;
            }
          }
          if (lastRank < sRank || (lastRank === sRank && lastPos <= sPos)) {
            break;
          }
          heapRank[idx] = sRank;
          heapPos[idx] = sPos;
          idx = smallest;
        }
        heapRank[idx] = lastRank;
        heapPos[idx] = lastPos;
      }

      if (alive[l] === 0) continue;
      const r = /** @type {number} */ (next[l]);
      if (r === -1) continue;

      const base = lookupMergeBase(
        /** @type {number} */ (ids[l]),
        /** @type {number} */ (ids[r]),
      );
      if (base === -1 || mergeTable[base + 2] !== rank) {
        continue;
      }

      const mergedId = /** @type {number} */ (mergeTable[base + 3]);
      ids[l] = mergedId;
      alive[r] = 0;
      mergeCount++;

      const rn = /** @type {number} */ (next[r]);
      next[l] = rn;
      if (rn !== -1) {
        prev[rn] = l;
      }

      const pl = /** @type {number} */ (prev[l]);
      if (pl !== -1) {
        const b1 = lookupMergeBase(/** @type {number} */ (ids[pl]), mergedId);
        if (b1 !== -1) {
          heapPush(/** @type {number} */ (mergeTable[b1 + 2]), pl);
        }
      }

      if (rn !== -1) {
        const b2 = lookupMergeBase(mergedId, /** @type {number} */ (ids[rn]));
        if (b2 !== -1) {
          heapPush(/** @type {number} */ (mergeTable[b2 + 2]), l);
        }
      }
    }

    if (fastCountMode) {
      return n - mergeCount;
    }

    let total = 0;
    const remaining = n - mergeCount;
    let seen = 0;
    for (let i = 0; i !== -1; i = /** @type {number} */ (next[i])) {
      const symId = /** @type {number} */ (ids[i]);
      seen++;
      if (hasContSuffix && seen < remaining) {
        total += /** @type {number} */ (continuingFallbackCount[symId]);
      } else {
        total += countSingleSym(symId);
      }
    }
    return total;
  }

  /**
   * Fused ByteLevel BPE counter: directly maps raw UTF-8 bytes into symbol IDs.
   * @param {string} rawToken
   * @returns {number}
   */
  function countRawByteLevel(rawToken) {
    const len = rawToken.length;
    if (len === 0) return 0;

    if (len < MAX_CACHE_LENGTH) {
      const cached = bpeCache.get(rawToken);
      if (cached !== undefined) return cached;
    }

    ensureIdsCapacity(len * 3);

    let total = 0;
    let runLen = 0;

    if (all256ByteSymsValid) {
      for (let i = 0; i < len; i++) {
        let c = rawToken.charCodeAt(i);
        if (c < 0x80) {
          ids[runLen++] = /** @type {number} */ (byteToSym[c]);
        } else if (c < 0x800) {
          ids[runLen++] = /** @type {number} */ (byteToSym[(c >> 6) | 0xc0]);
          ids[runLen++] = /** @type {number} */ (byteToSym[(c & 0x3f) | 0x80]);
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
          const low = rawToken.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            i++;
            c = 0x10000 + (((c & 0x3ff) << 10) | (low & 0x3ff));
            ids[runLen++] = /** @type {number} */ (byteToSym[(c >> 18) | 0xf0]);
            ids[runLen++] = /** @type {number} */ (
              byteToSym[((c >> 12) & 0x3f) | 0x80]
            );
            ids[runLen++] = /** @type {number} */ (
              byteToSym[((c >> 6) & 0x3f) | 0x80]
            );
            ids[runLen++] = /** @type {number} */ (
              byteToSym[(c & 0x3f) | 0x80]
            );
          } else {
            ids[runLen++] = /** @type {number} */ (byteToSym[(c >> 12) | 0xe0]);
            ids[runLen++] = /** @type {number} */ (
              byteToSym[((c >> 6) & 0x3f) | 0x80]
            );
            ids[runLen++] = /** @type {number} */ (
              byteToSym[(c & 0x3f) | 0x80]
            );
          }
        } else {
          ids[runLen++] = /** @type {number} */ (byteToSym[(c >> 12) | 0xe0]);
          ids[runLen++] = /** @type {number} */ (
            byteToSym[((c >> 6) & 0x3f) | 0x80]
          );
          ids[runLen++] = /** @type {number} */ (byteToSym[(c & 0x3f) | 0x80]);
        }
      }
      total = runBpeCount(runLen);
    } else {
      /** @param {number} b */
      const pushByte = (b) => {
        const symId = /** @type {number} */ (byteToSym[b]);
        if (symId !== -1) {
          ids[runLen++] = symId;
        } else {
          if (runLen > 0) {
            total += runBpeCount(runLen);
            runLen = 0;
          }
          total += hasUnkToken ? 1 : 1;
        }
      };

      for (let i = 0; i < len; i++) {
        let c = rawToken.charCodeAt(i);
        if (c < 0x80) {
          pushByte(c);
        } else if (c < 0x800) {
          pushByte((c >> 6) | 0xc0);
          pushByte((c & 0x3f) | 0x80);
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
          const low = rawToken.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            i++;
            c = 0x10000 + (((c & 0x3ff) << 10) | (low & 0x3ff));
            pushByte((c >> 18) | 0xf0);
            pushByte(((c >> 12) & 0x3f) | 0x80);
            pushByte(((c >> 6) & 0x3f) | 0x80);
            pushByte((c & 0x3f) | 0x80);
          } else {
            pushByte((c >> 12) | 0xe0);
            pushByte(((c >> 6) & 0x3f) | 0x80);
            pushByte((c & 0x3f) | 0x80);
          }
        } else {
          pushByte((c >> 12) | 0xe0);
          pushByte(((c >> 6) & 0x3f) | 0x80);
          pushByte((c & 0x3f) | 0x80);
        }
      }
      if (runLen > 0) {
        total += runBpeCount(runLen);
      }
    }

    if (len < MAX_CACHE_LENGTH) {
      bpeCache.set(rawToken, total);
    }
    return total;
  }

  /**
   * @param {string} rawToken
   * @returns {number}
   */
  function countRawByteLevelPrefixSpace(rawToken) {
    if (!rawToken) return 0;
    return countRawByteLevel(
      rawToken.charCodeAt(0) === 32 ? rawToken : " " + rawToken,
    );
  }

  /**
   * General Unicode code-point BPE counter (e.g., Gemma / SentencePiece BPE).
   * Properly decodes surrogate pairs so non-BMP tokens and byte_fallback are exact.
   * @param {string} token
   * @returns {number}
   */
  function countCodePointToken(token) {
    const len = token.length;
    if (len === 0) return 0;

    if (len < MAX_CACHE_LENGTH) {
      const cached = bpeCache.get(token);
      if (cached !== undefined) return cached;
    }

    ensureIdsCapacity(len);

    let total = 0;
    let runLen = 0;

    for (let i = 0; i < len; i++) {
      let cp = token.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
        const low = token.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
          cp = 0x10000 + (((cp & 0x3ff) << 10) | (low & 0x3ff));
        }
      }

      const isLast = i === len - 1;
      let symId;
      if (isLast && hasEowSuffix) {
        symId = lookupEowCp(cp);
      } else if (cp < 128) {
        symId = /** @type {number} */ (asciiToSym[cp]);
      } else {
        symId = lookupNonAsciiCp(cp);
      }

      if (symId !== -1) {
        ids[runLen++] = symId;
      } else {
        if (runLen > 0) {
          total += runBpeCount(runLen);
          runLen = 0;
        }
        total += countOovCodePoint(cp);
      }
    }

    if (runLen > 0) {
      total += runBpeCount(runLen);
    }

    if (len < MAX_CACHE_LENGTH) {
      bpeCache.set(token, total);
    }
    return total;
  }

  return {
    countRawByteLevel,
    countRawByteLevelPrefixSpace,
    countCodePointToken,
  };
}

/**
 * @typedef {Object} CompactAhoAutomaton
 * @property {Int32Array} singleChar
 * @property {Int32Array} singleNext
 * @property {(Map<number, number> | null)[]} multiChildren
 * @property {Int32Array} failure
 * @property {Int32Array} outputLen
 * @property {number} skipMode
 * @property {string} firstChar0
 * @property {string} firstChar1
 * @property {RegExp | null} skipRegex
 * @property {Int32Array | null} asciiRoot
 */

/**
 * Build a compact Aho-Corasick automaton without V8 dictionary objects,
 * plus root-state SIMD `indexOf` / char-class fast-skip metadata.
 * @param {string[] | null | undefined} patterns
 * @returns {CompactAhoAutomaton | null}
 */
function buildAhoCorasick(patterns) {
  if (!patterns || patterns.length === 0) return null;

  /** @type {string[]} */
  const validPatterns = [];
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i];
    if (p && p.length > 0) validPatterns.push(p);
  }
  if (validPatterns.length === 0) return null;

  validPatterns.sort((a, b) => b.length - a.length);

  /** @type {Map<number, number>[]} */
  const childrenMaps = [new Map()];
  /** @type {number[]} */
  const outputLens = [0];
  /** @type {number[]} */
  const failures = [0];

  for (let pIdx = 0; pIdx < validPatterns.length; pIdx++) {
    const content = /** @type {string} */ (validPatterns[pIdx]);
    let nodeIdx = 0;
    for (let i = 0; i < content.length; i++) {
      const charCode = content.charCodeAt(i);
      const cMap = /** @type {Map<number, number>} */ (childrenMaps[nodeIdx]);
      let childIdx = cMap.get(charCode);
      if (childIdx === undefined) {
        childIdx = childrenMaps.length;
        cMap.set(charCode, childIdx);
        childrenMaps.push(new Map());
        outputLens.push(0);
        failures.push(0);
      }
      nodeIdx = childIdx;
    }
    if (outputLens[nodeIdx] === 0) {
      outputLens[nodeIdx] = content.length;
    }
  }

  /** @type {number[]} */
  const queue = [];
  const rootMap = /** @type {Map<number, number>} */ (childrenMaps[0]);
  for (const childIdx of rootMap.values()) {
    queue.push(childIdx);
  }

  let qIndex = 0;
  while (qIndex < queue.length) {
    const currentIndex = /** @type {number} */ (queue[qIndex++]);
    const currentMap = /** @type {Map<number, number>} */ (
      childrenMaps[currentIndex]
    );
    const currentFail = /** @type {number} */ (failures[currentIndex]);

    for (const [charCode, childIndex] of currentMap.entries()) {
      let failureIndex = currentFail;
      while (
        failureIndex > 0 &&
        !(
          /** @type {Map<number, number>} */ (childrenMaps[failureIndex]).has(
            charCode,
          )
        )
      ) {
        failureIndex = /** @type {number} */ (failures[failureIndex]);
      }

      const failTarget = /** @type {Map<number, number>} */ (
        childrenMaps[failureIndex]
      ).get(charCode);
      const resolvedFail = failTarget !== undefined ? failTarget : 0;
      failures[childIndex] = resolvedFail;

      if (outputLens[childIndex] === 0) {
        const failOut = /** @type {number} */ (outputLens[resolvedFail]);
        if (failOut > 0) {
          outputLens[childIndex] = failOut;
        }
      }
      queue.push(childIndex);
    }
  }

  const nodeCount = childrenMaps.length;
  const singleChar = new Int32Array(nodeCount);
  const singleNext = new Int32Array(nodeCount);
  /** @type {(Map<number, number> | null)[]} */
  const multiChildren = Array.from({ length: nodeCount }, () => null);

  for (let i = 0; i < nodeCount; i++) {
    const cMap = /** @type {Map<number, number>} */ (childrenMaps[i]);
    if (cMap.size === 0) {
      singleChar[i] = -1;
      singleNext[i] = -1;
    } else if (cMap.size === 1) {
      const first = cMap.entries().next().value;
      if (first) {
        singleChar[i] = first[0];
        singleNext[i] = first[1];
      }
    } else {
      singleChar[i] = -2; // sentinel indicating multiChildren[i] holds a Map
      singleNext[i] = -1;
      multiChildren[i] = cMap;
    }
  }

  const rootFirstCodes = [...rootMap.keys()];
  let skipMode = 3; // 0 = 1 char indexOf, 1 = 2 char indexOf, 2 = char-class regex, 3 = flat table
  let firstChar0 = "";
  let firstChar1 = "";
  /** @type {RegExp | null} */
  let skipRegex = null;
  /** @type {Int32Array | null} */
  let asciiRoot = null;

  if (rootFirstCodes.length === 1) {
    skipMode = 0;
    firstChar0 = String.fromCharCode(/** @type {number} */ (rootFirstCodes[0]));
  } else if (rootFirstCodes.length === 2) {
    skipMode = 1;
    firstChar0 = String.fromCharCode(/** @type {number} */ (rootFirstCodes[0]));
    firstChar1 = String.fromCharCode(/** @type {number} */ (rootFirstCodes[1]));
  } else if (rootFirstCodes.length <= 16) {
    skipMode = 2;
    const escaped = rootFirstCodes
      .map((code) => RegExp.escape(String.fromCharCode(code)))
      .join("");
    skipRegex = new RegExp(`[${escaped}]`, "g");
  } else {
    skipMode = 3;
    asciiRoot = new Int32Array(128).fill(-1);
    for (const [code, nextIdx] of rootMap.entries()) {
      if (code < 128) {
        asciiRoot[code] = nextIdx;
      }
    }
  }

  return {
    singleChar,
    singleNext,
    multiChildren,
    failure: Int32Array.from(failures),
    outputLen: Int32Array.from(outputLens),
    skipMode,
    firstChar0,
    firstChar1,
    skipRegex,
    asciiRoot,
  };
}

/**
 * @typedef {Object} CompiledTemplatePlan
 * @property {number} specialCount
 * @property {number} seqACount
 * @property {number} seqBCount
 */

/**
 * @param {TemplateItem[] | undefined} items
 * @param {Record<string, boolean>} validTemplateTokens
 * @returns {CompiledTemplatePlan | null}
 */
function compileTemplatePlan(items, validTemplateTokens) {
  if (!items) return null;
  let specialCount = 0;
  let seqACount = 0;
  let seqBCount = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (item.SpecialToken?.id && validTemplateTokens[item.SpecialToken.id]) {
      specialCount++;
    } else if (item.Sequence?.id === "A") {
      seqACount++;
    } else if (item.Sequence?.id === "B") {
      seqBCount++;
    }
  }
  return { specialCount, seqACount, seqBCount };
}

/**
 * @typedef {Object} Tokenizer
 * @property {(text: string | null | undefined, text_pair?: string | null, options?: { add_special_tokens?: boolean }) => number} count
 * @property {(text: string | null | undefined, addSpecialTokens: boolean) => number} countSimple
 */

/**
 * Create a fast token counter directly from a v2 binary SharedArrayBuffer / ArrayBuffer.
 *
 * Used by `loadTokenizer` and by the tokenizer tests, which pass
 * `SharedArrayBuffer` copies. All stages are compiled once here: normalizer,
 * pre-tokenizer stream, BPE counter, added-token automaton, and special-token
 * template plans. Stages without an implementation fall through silently. When
 * the post-processor is a `TemplateProcessing` (possibly wrapped in a
 * `Sequence`), its plan is used; otherwise special-token counts fall back to a
 * bos/eos/sep heuristic using the validity bits from the compiler.
 *
 * @param {ArrayBufferLike} sharedBinaryBuffer
 * @returns {Tokenizer}
 */
export function createTokenizerFromBinary(sharedBinaryBuffer) {
  const bin = parseBinaryTokenizer(sharedBinaryBuffer);
  const { meta } = bin;
  const hasEowSuffix = (bin.flags & FLAG_HAS_EOW_SUFFIX) !== 0;

  const normalizer = createNormalizer(meta.normalizer);
  const bpeCounter = createBPECounterFromBinary(bin);
  const addedTokensAho = buildAhoCorasick(meta.added_tokens);

  // Build fused streaming pre-tokenizer -> BPE accumulator
  let segmentTotal = 0;
  const preConfig = meta.pre_tokenizer;

  /** @type {(text: string) => void} */
  let streamAndCount;

  /**
   * Detect if the final pre-tokenizer stage is ByteLevel and safe to fuse directly into BPE.
   * @param {PreTokenizerConfig | null | undefined} cfg
   * @returns {((text: string) => void) | null}
   */
  function tryBuildFusedByteLevelPipeline(cfg) {
    if (!cfg || hasEowSuffix) return null;

    if (cfg.type === "ByteLevel") {
      const addPrefix = !!cfg.add_prefix_space;
      const useRegex = cfg.use_regex !== false;
      if (!useRegex) {
        return addPrefix
          ? (text) => {
              if (text) {
                segmentTotal += bpeCounter.countRawByteLevelPrefixSpace(text);
              }
            }
          : (text) => {
              if (text) {
                segmentTotal += bpeCounter.countRawByteLevel(text);
              }
            };
      }
      const re = new RegExp(BYTE_LEVEL_REGEX.source, BYTE_LEVEL_REGEX.flags);
      return (text) => {
        if (!text) return;
        const processed =
          addPrefix && text.charCodeAt(0) !== 32 ? " " + text : text;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(processed)) !== null) {
          if (m[0]) segmentTotal += bpeCounter.countRawByteLevel(m[0]);
        }
      };
    }

    if (
      cfg.type === "Sequence" &&
      cfg.pretokenizers &&
      cfg.pretokenizers.length > 0
    ) {
      const list = cfg.pretokenizers;
      const last = list[list.length - 1];
      if (last && last.type === "ByteLevel") {
        const finalSink = tryBuildFusedByteLevelPipeline(last);
        if (finalSink) {
          let sink = finalSink;
          for (let i = list.length - 2; i >= 0; i--) {
            sink = createStageStreamer(list[i], sink);
          }
          return sink;
        }
      }
    }

    return null;
  }

  const fusedPipeline = tryBuildFusedByteLevelPipeline(preConfig);
  if (fusedPipeline) {
    streamAndCount = fusedPipeline;
  } else {
    streamAndCount = createStageStreamer(preConfig, (piece) => {
      segmentTotal += bpeCounter.countCodePointToken(piece);
    });
  }

  /**
   * @param {string} segment
   * @returns {number}
   */
  function countSegment(segment) {
    segmentTotal = 0;
    const norm = normalizer !== null ? normalizer(segment) : segment;
    if (norm.length > 0) {
      streamAndCount(norm);
    }
    return segmentTotal;
  }

  // Precompute special-token template plans once at tokenizer load time
  /** @type {TemplateConfig | null} */
  let templateConfig = null;
  const postProcessor = meta.post_processor;
  if (postProcessor) {
    if (postProcessor.type === "TemplateProcessing") {
      templateConfig = /** @type {TemplateConfig} */ (
        /** @type {unknown} */ (postProcessor)
      );
    } else if (postProcessor.type === "Sequence" && postProcessor.processors) {
      const found = postProcessor.processors.find(
        (p) => p?.type === "TemplateProcessing",
      );
      if (found) templateConfig = found;
    }
  }

  const validTemplateTokens = meta.validTemplateTokens || {};
  const singleTemplate = compileTemplatePlan(
    templateConfig?.single,
    validTemplateTokens,
  );
  const pairTemplate = compileTemplatePlan(
    templateConfig?.pair,
    validTemplateTokens,
  );
  const validBos = !!meta.validBos;
  const validEos = !!meta.validEos;
  const validSep = !!meta.validSep;
  const singleFallbackDelta = (validBos ? 1 : 0) + (validEos ? 1 : 0);

  /** @type {FastCache<string, number>} */
  const countCoreCache = new FastCache(8192);

  /**
   * @param {CompactAhoAutomaton} aho
   * @param {number} nodeIdx
   * @param {number} charCode
   * @returns {number}
   */
  function ahoGetChild(aho, nodeIdx, charCode) {
    const sc = /** @type {number} */ (aho.singleChar[nodeIdx]);
    if (sc === charCode) {
      return /** @type {number} */ (aho.singleNext[nodeIdx]);
    }
    if (sc === -2) {
      const m = aho.multiChildren[nodeIdx];
      if (m) {
        const nextIdx = m.get(charCode);
        return nextIdx !== undefined ? nextIdx : -1;
      }
    }
    return -1;
  }

  /**
   * @param {string | null | undefined} text_input
   * @returns {number}
   */
  function count_text_core(text_input) {
    if (text_input === null || text_input === undefined) return 0;
    const text =
      typeof text_input === "string" ? text_input : String(text_input);
    const textLen = text.length;
    if (textLen === 0) return 0;

    if (textLen < MAX_CACHE_LENGTH) {
      const cached = countCoreCache.get(text);
      if (cached !== undefined) return cached;
    }

    let total_count = 0;
    if (!addedTokensAho) {
      total_count = countSegment(text);
    } else {
      const aho = addedTokensAho;
      const failure = aho.failure;
      const outputLen = aho.outputLen;
      const skipMode = aho.skipMode;

      let lastIndex = 0;
      let currentNodeIndex = 0;
      let i = 0;

      // Lazily tracked positions for 2-char fast-skip (e.g. DeepSeek: "<" and "｜")
      let p0 = -2;
      let p1 = -2;

      while (i < textLen) {
        if (currentNodeIndex === 0) {
          if (skipMode === 0) {
            const nextPos = text.indexOf(aho.firstChar0, i);
            if (nextPos === -1) break;
            i = nextPos;
          } else if (skipMode === 1) {
            if (p0 === -2 || (p0 !== -1 && p0 < i)) {
              p0 = text.indexOf(aho.firstChar0, i);
            }
            if (p1 === -2 || (p1 !== -1 && p1 < i)) {
              p1 = text.indexOf(aho.firstChar1, i);
            }
            if (p0 === -1) {
              if (p1 === -1) break;
              i = p1;
            } else if (p1 === -1 || p0 < p1) {
              i = p0;
            } else {
              i = p1;
            }
          } else if (skipMode === 2 && aho.skipRegex !== null) {
            aho.skipRegex.lastIndex = i;
            const m = aho.skipRegex.exec(text);
            if (m === null) break;
            i = m.index;
          } else if (skipMode === 3 && aho.asciiRoot !== null) {
            const cc = text.charCodeAt(i);
            if (cc < 128) {
              const rNext = /** @type {number} */ (aho.asciiRoot[cc]);
              if (rNext === -1) {
                i++;
                continue;
              }
            }
          }
        }

        const charCode = text.charCodeAt(i);
        let nextNodeIndex = ahoGetChild(aho, currentNodeIndex, charCode);

        // Fixed failure-chain traversal: descend along failure[currentNodeIndex]
        while (currentNodeIndex > 0 && nextNodeIndex === -1) {
          currentNodeIndex = /** @type {number} */ (failure[currentNodeIndex]);
          nextNodeIndex = ahoGetChild(aho, currentNodeIndex, charCode);
        }

        if (nextNodeIndex !== -1) {
          currentNodeIndex = nextNodeIndex;
        }

        const matchLen = /** @type {number} */ (outputLen[currentNodeIndex]);
        if (matchLen > 0) {
          const matchStart = i - matchLen + 1;
          if (matchStart > lastIndex) {
            total_count += countSegment(text.slice(lastIndex, matchStart));
          }
          total_count++;
          lastIndex = i + 1;
          currentNodeIndex = 0;
        }

        i++;
      }

      if (lastIndex === 0) {
        total_count = countSegment(text);
      } else if (lastIndex < textLen) {
        total_count += countSegment(text.slice(lastIndex));
      }
    }

    if (textLen < MAX_CACHE_LENGTH) {
      countCoreCache.set(text, total_count);
    }
    return total_count;
  }

  /**
   * Fast single-text count (no text_pair, boolean addSpecialTokens).
   * @param {string | null | undefined} text
   * @param {boolean} addSpecialTokens
   * @returns {number}
   */
  function countSimple(text, addSpecialTokens) {
    const countA = count_text_core(text);
    if (!addSpecialTokens) return countA;
    if (singleTemplate !== null) {
      return singleTemplate.specialCount + singleTemplate.seqACount * countA;
    }
    return countA > 0 ? countA + singleFallbackDelta : 0;
  }

  /**
   * Full count supporting text_pair and options.
   * @param {string | null | undefined} text
   * @param {string | null | undefined} [text_pair]
   * @param {{ add_special_tokens?: boolean }} [options]
   * @returns {number}
   */
  function count(text, text_pair = null, options = {}) {
    const addSpecialTokens = options.add_special_tokens ?? true;
    if (!text_pair) {
      return countSimple(text, addSpecialTokens);
    }
    const countA = count_text_core(text);
    const countB = count_text_core(text_pair);
    if (!addSpecialTokens) {
      return countA + countB;
    }
    if (pairTemplate !== null) {
      return (
        pairTemplate.specialCount +
        pairTemplate.seqACount * countA +
        pairTemplate.seqBCount * countB
      );
    }
    let special = 0;
    if (validBos && countA > 0) special++;
    if (validSep) special++;
    if (validEos && countA > 0) special++;
    return countA + countB + special;
  }

  return { count, countSimple };
}

/** @type {FastCache<string, Tokenizer>} */
const tokenizerCache = new FastCache(50);

/**
 * Return the cached tokenizer for a name, building it from the binary on first
 * use. The `FastCache` is keyed by name only, so a different buffer passed
 * under an already-loaded name is ignored; the main thread and each worker
 * keep their own cache.
 *
 * @param {string} tokenizerName
 * @param {ArrayBufferLike} sharedBinaryBuffer
 * @returns {Tokenizer}
 */
export function loadTokenizer(tokenizerName, sharedBinaryBuffer) {
  let tokenizer = tokenizerCache.get(tokenizerName);
  if (tokenizer === undefined) {
    tokenizer = createTokenizerFromBinary(sharedBinaryBuffer);
    tokenizerCache.set(tokenizerName, tokenizer);
  }
  return tokenizer;
}

/**
 * @typedef {Object} WorkerInputItem
 * @property {string | null} text
 * @property {string | null} [text_pair]
 * @property {{ add_special_tokens?: boolean }} [options]
 */

/**
 * @typedef {Object} WorkerMessageData
 * @property {string} type
 * @property {number} jobId
 * @property {string} tokenizerName
 * @property {ArrayBufferLike} sharedBinaryBuffer
 * @property {WorkerInputItem[]} [inputs]
 * @property {string[]} [texts]
 * @property {boolean} [addSpecialTokens]
 */

/**
 * Worker protocol, mirrored in `tokencounter.ts` by `WorkerJobPayload` and
 * `WorkerResponse` (no shared types cross the thread boundary). `init` loads
 * the tokenizer and answers `ready` with its RSS; `count` and `count_simple`
 * answer with one `Uint32Array` of counts, transferred rather than copied. The
 * binary is shared, not copied, and each count builds its views from it.
 * Errors become an error response for the caller to retry.
 */
const port = parentPort;
if (port) {
  port.on("message", (data) => {
    const msg = /** @type {WorkerMessageData} */ (data);
    const {
      type,
      jobId,
      tokenizerName,
      sharedBinaryBuffer,
      inputs,
      texts,
      addSpecialTokens,
    } = msg;

    try {
      if (type === "init") {
        loadTokenizer(tokenizerName, sharedBinaryBuffer);
        port.postMessage({
          type: "ready",
          memoryUsage: process.memoryUsage().rss,
        });
        return;
      }

      if (type === "count_simple" && texts) {
        const tokenizer = loadTokenizer(tokenizerName, sharedBinaryBuffer);
        const addSpec = addSpecialTokens ?? true;
        const len = texts.length;
        const results = new Uint32Array(len);
        for (let i = 0; i < len; i++) {
          results[i] = tokenizer.countSimple(texts[i], addSpec);
        }
        port.postMessage(
          {
            jobId,
            results,
            memoryUsage: process.memoryUsage().rss,
          },
          [results.buffer],
        );
        return;
      }

      if (type === "count" && inputs) {
        const tokenizer = loadTokenizer(tokenizerName, sharedBinaryBuffer);
        const len = inputs.length;
        const results = new Uint32Array(len);
        for (let i = 0; i < len; i++) {
          const input = inputs[i];
          results[i] = input
            ? tokenizer.count(input.text, input.text_pair, input.options)
            : 0;
        }
        port.postMessage(
          {
            jobId,
            results,
            memoryUsage: process.memoryUsage().rss,
          },
          [results.buffer],
        );
        return;
      }
    } catch (e) {
      const error = /** @type {Error} */ (e);
      port.postMessage({
        jobId,
        error: {
          message: error.message,
          stack: error.stack,
        },
      });
    }
  });
}

const tokenworker_default = {};
export {
  createTokenizerFromBinary as createTokenizer,
  tokenworker_default as default,
};
