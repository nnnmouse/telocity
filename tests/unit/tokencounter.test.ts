/**
 * Worker tokenizer engine over in-memory fixtures (no HF download), plus the
 * JSONL/tc helpers. `BIN_MAGIC`/`BIN_VERSION` come from the worker; binaries
 * are round-tripped through its parser, so layout drift fails here first.
 */
import { describe, expect, test } from "vitest";

import type {
  AddedToken,
  TokenizerConfig,
  TokenizerJSON,
} from "../../src/libs/vendoring/tokenizertypes.ts";

import {
  computeTokenStats,
  extractTokenUnits,
  isJsonl,
  parsePositiveChunkSize,
  resolveJSONLStrategy,
} from "../../src/libs/LLM/index.ts";
import {
  compileTokenizerToBinary,
  countTokens,
} from "../../src/libs/vendoring/tokencounter.ts";
import {
  BIN_MAGIC,
  BIN_VERSION,
  createTokenizerFromBinary,
  getBytesToUnicode,
} from "../../src/libs/vendoring/worker/tokenworker.js";

/**
 * Copies a compiled tokenizer into a `SharedArrayBuffer`, mirroring what
 * `loadTokenizer` hands to a worker. The binary parser expects an
 * `ArrayBufferLike` and reads sections at offsets from byte 0, so the `Buffer`
 * (possibly a slice of the shared pool) cannot be passed through as-is.
 */
function toSharedBuffer(buf: Buffer): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(buf.byteLength);
  new Uint8Array(sab).set(buf);
  return sab;
}

function makeAddedToken(id: number, content: string): AddedToken {
  return {
    id,
    content,
    special: true,
    single_word: false,
    lstrip: false,
    rstrip: false,
    normalized: false,
  };
}

/**
 * Builds a GPT-2 ByteLevel base vocabulary: the 256 symbols of
 * `getBytesToUnicode()` (the byte-to-printable-character alphabet) mapped to
 * their byte ids. A ByteLevel tokenizer's vocab is keyed by those remapped
 * characters, so fixtures must seed bytes through this table, not raw bytes.
 */
function buildByteLevelBaseVocab(): Record<string, number> {
  const vocab: Record<string, number> = {};
  const b2u = getBytesToUnicode();
  for (let i = 0; i < 256; i++) {
    vocab[b2u[i]!] = i;
  }
  return vocab;
}

describe("Token counter v2 flat binary & BPE engine", () => {
  test("compiles v2 header and rejects invalid/v1 buffers", () => {
    const json: TokenizerJSON = {
      normalizer: null,
      pre_tokenizer: {
        type: "Sequence",
        pretokenizers: [
          {
            type: "Split",
            pattern: { Regex: "\\s+|\\S+" },
            behavior: "Isolated",
            invert: false,
          },
          { type: "ByteLevel", add_prefix_space: false, use_regex: false },
        ],
      },
      model: {
        type: "BPE",
        vocab: {
          ...buildByteLevelBaseVocab(),
          he: 256,
          ll: 257,
          hell: 258,
          hello: 259,
        },
        merges: ["h e", "l l", "he ll", "hell o"],
      },
      added_tokens: [],
      post_processor: null,
    };
    const cfg: TokenizerConfig = { version: "1.0" };
    const bin = compileTokenizerToBinary(json, cfg);

    expect(bin.readUInt32LE(0)).toBe(BIN_MAGIC);
    expect(bin.readUInt32LE(4)).toBe(BIN_VERSION);

    const tok = createTokenizerFromBinary(toSharedBuffer(bin));
    expect(tok.count("hello", null, { add_special_tokens: false })).toBe(1);
    expect(tok.count("hello hello", null, { add_special_tokens: false })).toBe(
      3,
    );

    const badBuf = new SharedArrayBuffer(64);
    expect(() => createTokenizerFromBinary(badBuf)).toThrow(
      /Unsupported tokenizer binary format/,
    );
  });

  test("short linear-scan path (n <= 48) and long heap path (n > 48) agree exactly", () => {
    const vocab: Record<string, number> = {
      a: 0,
      b: 1,
      aa: 2,
      ab: 3,
      aab: 4,
      aaba: 5,
      ba: 6,
      baba: 7,
    };
    const json: TokenizerJSON = {
      normalizer: null,
      pre_tokenizer: null,
      model: {
        type: "BPE",
        vocab,
        merges: ["a a", "a b", "aa b", "aab a", "b a", "ba ba"],
        unk_token: null,
        byte_fallback: false,
      },
      added_tokens: [],
      post_processor: null,
    };

    const tok = createTokenizerFromBinary(
      toSharedBuffer(compileTokenizerToBinary(json, { version: "1.0" })),
    );

    // Exact O(N^2) oracle
    const mergeMap = new Map<string, number>();
    json.model.merges!.forEach((m, i) => {
      const [p1, p2] = (m as string).split(" ");
      mergeMap.set(`${p1}\0${p2}`, i);
    });
    const oracle = (s: string): number => {
      const parts = [...s];
      while (parts.length > 1) {
        let bestRk = Infinity;
        let bestIdx = -1;
        for (let i = 0; i < parts.length - 1; i++) {
          const rk = mergeMap.get(`${parts[i]}\0${parts[i + 1]}`);
          if (rk !== undefined && rk < bestRk) {
            bestRk = rk;
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;
        parts[bestIdx] = parts[bestIdx]! + parts[bestIdx + 1]!;
        parts.splice(bestIdx + 1, 1);
      }
      return parts.length;
    };

    const cases = [
      "a",
      "aaaa",
      "aaaaa",
      "aababaabaaab",
      "a".repeat(48),
      "a".repeat(49),
      "a".repeat(120),
      "aaba".repeat(25) + "ba".repeat(30) + "a".repeat(17),
    ];

    for (const c of cases) {
      expect(tok.count(c, null, { add_special_tokens: false })).toBe(oracle(c));
    }
  });

  test("Aho-Corasick handles deep failure chains without infinite loops across all skip modes", () => {
    const vocab: Record<string, number> = {
      a: 0,
      b: 1,
      c: 2,
      d: 3,
      x: 4,
      y: 5,
      "<": 6,
      "|": 7,
      " ": 8,
    };

    // Failure chain depth >= 2: "<|abc" fails to "|ab" which fails to "ab" which fails to root
    const makeTok = (patterns: string[]) => {
      const json: TokenizerJSON = {
        normalizer: null,
        pre_tokenizer: null,
        model: { type: "BPE", vocab, merges: [], unk_token: "<unk>" },
        added_tokens: patterns.map((p, idx) => makeAddedToken(100 + idx, p)),
        post_processor: null,
      };
      return createTokenizerFromBinary(
        toSharedBuffer(compileTokenizerToBinary(json, { version: "1.0" })),
      );
    };

    // Skip mode 0 (1 distinct first char)
    const tok1 = makeTok(["<abc>", "<abx>", "<a"]);
    expect(tok1.count("xx<abdyy<abc>zz", null, { add_special_tokens: false }))
      // "xx" (2) + "<a" (1) + "bdyy" (4) + "<a" (1) + "bc>zz" (5) = 13
      .toBe(13);

    // Skip mode 1 (2 distinct first chars, deep failure chain "<|abx" -> "|ab" -> root)
    const tok2 = makeTok(["<|abx>", "|aby", "<|a|abz"]);
    expect(tok2.count("<|abdd|abz<|abx>", null, { add_special_tokens: false }))
      // "<|abdd|abz" (10 chars, none match!) + "<|abx>" (1 added token) = 11
      .toBe(11);

    // Skip mode 2 (3..16 distinct first chars with overlapping failure chains)
    const tok3 = makeTok(["abcd", "bcde", "cdef", "defg"]);
    expect(tok3.count("xabcxybcdefgz", null, { add_special_tokens: false }))
      // "xabcxy" (6) + "bcde" (1) + "fgz" (3) = 10
      .toBe(10);

    // Skip mode 3 (>16 distinct first chars)
    const manyPatterns = Array.from(
      { length: 20 },
      (_, i) => `${String.fromCharCode(65 + i)}TOK`,
    );
    const tok4 = makeTok(manyPatterns);
    expect(tok4.count("xxATOKyyTTOKzz", null, { add_special_tokens: false }))
      // "xx" (2) + "ATOK" (1) + "yy" (2) + "TTOK" (1) + "zz" (2) = 8
      .toBe(8);
  });

  test("handles non-BMP code points, non-BMP merges, and byte_fallback accurately", () => {
    const vocab: Record<string, number> = {
      "▁": 0,
      h: 1,
      i: 2,
      "😊": 3,
      "🌍": 4,
      "😊🌍": 5,
      "<unk>": 6,
    };
    let nextId = 7;
    for (let b = 0; b < 256; b++) {
      vocab[`<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`] = nextId++;
    }

    const json: TokenizerJSON = {
      normalizer: {
        type: "Replace",
        pattern: { String: " " },
        content: "▁",
      },
      pre_tokenizer: {
        type: "Split",
        pattern: { String: " " },
        behavior: "MergedWithPrevious",
        invert: false,
      },
      model: {
        type: "BPE",
        vocab,
        merges: ["😊 🌍"],
        unk_token: "<unk>",
        byte_fallback: true,
      },
      added_tokens: [],
      post_processor: {
        type: "TemplateProcessing",
        single: [{ Sequence: { id: "A" } }],
        pair: [{ Sequence: { id: "A" } }, { Sequence: { id: "B" } }],
      },
    };

    const tok = createTokenizerFromBinary(
      toSharedBuffer(compileTokenizerToBinary(json, { version: "1.0" })),
    );

    // Single in-vocab non-BMP emoji = 1 token (not 2 lone surrogates / 8 bytes!)
    expect(tok.count("😊", null, { add_special_tokens: true })).toBe(1);
    // Merged non-BMP pair "😊🌍" = 1 token
    expect(tok.count("😊🌍", null, { add_special_tokens: true })).toBe(1);
    // OOV non-BMP character (U+12440 Cuneiform, 4 UTF-8 bytes) = 4 byte-fallback tokens (not 8!)
    expect(tok.count("𒑀", null, { add_special_tokens: true })).toBe(4);
    // Mixed: "h" (1) + "i" (1) + "▁" (1) + "😊🌍" (1) + "𒑀" (4) = 8
    expect(tok.count("hi 😊🌍𒑀", null, { add_special_tokens: true })).toBe(8);
  });

  test("supports end_of_word_suffix, continuing_subword_suffix, and special-token post-processing", () => {
    const json: TokenizerJSON = {
      normalizer: null,
      pre_tokenizer: {
        type: "Split",
        pattern: { Regex: "\\S+" },
        behavior: "Isolated",
        invert: true,
      },
      model: {
        type: "BPE",
        vocab: {
          a: 0,
          "b</w>": 1,
          "ab</w>": 2,
          "a@@": 3,
          "<bos>": 4,
          "<eos>": 5,
          "<sep>": 6,
          "<unk>": 7,
        },
        merges: ["a b</w>"],
        unk_token: "<unk>",
        end_of_word_suffix: "</w>",
        continuing_subword_suffix: "@@",
      },
      added_tokens: [],
      post_processor: null,
    };
    const cfg: TokenizerConfig = {
      version: "1.0",
      bos_token: "<bos>",
      eos_token: "<eos>",
      sep_token: "<sep>",
    };

    const tok = createTokenizerFromBinary(
      toSharedBuffer(compileTokenizerToBinary(json, cfg)),
    );

    // "ab" merges to "ab</w>" (1) + bos (1) + eos (1) = 3
    expect(tok.count("ab", null, { add_special_tokens: true })).toBe(3);
    // "aab" -> ["a", "ab</w>"] -> continuing suffix turns "a" into "a@@" (in vocab -> 1) + "ab</w>" (1) = 2
    expect(tok.count("aab", null, { add_special_tokens: false })).toBe(2);
    // Pair: countA (1) + countB (1) + bos (1) + sep (1) + eos (1) = 5
    expect(tok.count("ab", "ab", { add_special_tokens: true })).toBe(5);
  });

  test("dummy tokenizer returns approximate token count", async () => {
    const count = await countTokens("dummy", "Hello world! 你好 😊", {
      add_special_tokens: true,
    });
    expect(count).toBeGreaterThan(0);
  });
});

describe("JSONL single-pass parsing helpers (Phase 5)", () => {
  test("isJsonl detects JSONL without splitting entire file", () => {
    expect(isJsonl('\n\n  {"custom_id":"r1","body":{}}\nnot json\n')).toBe(
      true,
    );
    expect(isJsonl("   \n\nplain text line\nsecond line")).toBe(false);
    expect(isJsonl("")).toBe(false);
  });

  test("resolveJSONLStrategy reuses singletons and accepts pre-parsed objects", () => {
    const openaiReq = {
      custom_id: "req-1",
      method: "POST",
      url: "/v1/chat/completions",
      body: { messages: [{ role: "user", content: "hi" }] },
    };
    const openrouterResp = {
      custom_id: "req-2",
      response: {
        status_code: 200,
        body: {
          provider: "DeepInfra",
          choices: [
            {
              message: { content: "hello", reasoning: "thought" },
              finish_reason: "stop",
            },
          ],
        },
      },
    };

    const s1 = resolveJSONLStrategy({ parsed: openaiReq });
    const s2 = resolveJSONLStrategy({ line: JSON.stringify(openaiReq) });
    expect(s1).toBe(s2);
    expect(s1.formatName).toBe("openai");

    const parsedReqFromObj = s1.parseRequest(openaiReq);
    const parsedReqFromStr = s1.parseRequest(JSON.stringify(openaiReq));
    expect(parsedReqFromObj).toEqual(parsedReqFromStr);

    const or1 = resolveJSONLStrategy({ parsed: openrouterResp });
    const or2 = resolveJSONLStrategy({ line: JSON.stringify(openrouterResp) });
    expect(or1).toBe(or2);
    expect(or1.formatName).toBe("openrouter");

    const parsedLineFromObj = or1.parseLine(openrouterResp);
    const parsedLineFromStr = or1.parseLine(JSON.stringify(openrouterResp));
    expect(parsedLineFromObj).toEqual(parsedLineFromStr);
    expect(parsedLineFromObj.reasoningText).toBe("thought");
  });
});

describe("Unified token counting utilities (tc)", () => {
  test("parsePositiveChunkSize accepts positive integers and rejects invalid values", () => {
    expect(parsePositiveChunkSize("50")).toBe(50);
    expect(parsePositiveChunkSize(" 1 ")).toBe(1);
    for (const bad of ["", "0", "-5", "1.5", "abc", "50px"]) {
      expect(parsePositiveChunkSize(bad)).toBeNull();
    }
  });

  test("extractTokenUnits auto-detects JSONL (requests & responses) vs plaintext and respects --raw", () => {
    const jsonl = [
      JSON.stringify({
        custom_id: "req-1",
        body: { messages: [{ role: "user", content: "Hello world" }] },
      }),
      JSON.stringify({
        custom_id: "resp-2",
        response: {
          body: {
            choices: [
              {
                message: { content: "Answer", reasoning: "Thinking" },
              },
            ],
          },
        },
      }),
      JSON.stringify({
        custom_id: "err-3",
        error: { message: "boom" },
      }),
    ].join("\n");

    const autoJsonl = extractTokenUnits(jsonl, { chunkSize: 10 });
    expect(autoJsonl.kind).toBe("jsonl");
    expect(autoJsonl.detectedJsonl).toBe(true);
    expect(autoJsonl.units).toEqual([
      { lineNumber: 1, customId: "req-1", text: "Hello world" },
      { lineNumber: 2, customId: "resp-2", text: "Thinking\nAnswer" },
    ]);

    const forcedRaw = extractTokenUnits(jsonl, { raw: true, chunkSize: 2 });
    expect(forcedRaw.kind).toBe("plaintext");
    expect(forcedRaw.detectedJsonl).toBe(true);
    expect(forcedRaw.units.length).toBe(2);
    expect(forcedRaw.units[0]!.customId).toBe("chunk-1");

    const plain = "Line 1\nLine 2\n\n\nLine 3\nLine 4";
    const autoPlain = extractTokenUnits(plain, { chunkSize: 2 });
    expect(autoPlain.kind).toBe("plaintext");
    expect(autoPlain.detectedJsonl).toBe(false);
    expect(autoPlain.units.map((u) => u.customId)).toEqual([
      "chunk-1",
      "chunk-3",
    ]);
  });

  test("computeTokenStats computes total/average/median, flags 2x and 3x anomalies, and guards median === 0", () => {
    const units = [
      { lineNumber: 1, customId: "u1", text: "a" },
      { lineNumber: 2, customId: "u2", text: "b" },
      { lineNumber: 3, customId: "u3", text: "c" },
      { lineNumber: 4, customId: "u4", text: "d" },
      { lineNumber: 5, customId: "u5", text: "e" },
    ];
    const stats = computeTokenStats(units, [10, 10, 10, 22, 35]);
    expect(stats.totalTokens).toBe(87);
    expect(stats.averageTokens).toBeCloseTo(17.4);
    expect(stats.medianTokens).toBe(10);
    expect(stats.doubleToTripleAnomalies).toEqual([
      { lineNumber: 4, customId: "u4", tokens: 22 },
    ]);
    expect(stats.aboveTripleAnomalies).toEqual([
      { lineNumber: 5, customId: "u5", tokens: 35 },
    ]);

    const zeroStats = computeTokenStats(units.slice(0, 2), [0, 0]);
    expect(zeroStats.medianTokens).toBe(0);
    expect(zeroStats.doubleToTripleAnomalies).toEqual([]);
    expect(zeroStats.aboveTripleAnomalies).toEqual([]);
  });
});
