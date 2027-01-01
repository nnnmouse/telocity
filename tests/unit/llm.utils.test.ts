import { readFile } from "node:fs/promises";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

import { validateConfig } from "../../scripts/configvalidator.ts";
import { config as appConfig, configInit } from "../../src/libs/core/index.ts";
import {
  calcAvgLineLength,
  calcAvgLineLengthBytes,
  getDefaultModelForCommand,
  getDefaultModelParam,
  resolveApiKey,
  stripGarbageNewLines,
} from "../../src/libs/LLM/index.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * Text normalization, line averages, per-command default models, and the
 * `configvalidator` check over the template. That file is read via a
 * CWD-relative path, and the nested `configInit` keeps this file isolated.
 */
describe("LLM utils (text helpers)", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(() => {
    // Inert: `LC_ALL` is never read and `LANG` only during `initTest`, so
    // these writes cannot change the already-loaded locale.
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
  });

  describe("stripGarbageNewLines", () => {
    test("throws TypeError on non-string/non-array inputs", () => {
      //@ts-expect-error Intentional type error for test
      expect(() => stripGarbageNewLines(123)).toThrow(TypeError);
      //@ts-expect-error Intentional type error for test
      expect(() => stripGarbageNewLines(null)).toThrow(TypeError);
      //@ts-expect-error Intentional type error for test
      expect(() => stripGarbageNewLines({})).toThrow(TypeError);
    });

    test("removes line separators (\\u2028, \\u2029) and preserves base content", () => {
      const src = "Line1\u2028Line2\u2029\nLine3\r\n\n\n";
      const result = stripGarbageNewLines(src, { stripEmpty: false });
      expect(result).toContain("Line1");
      expect(result).toContain("Line2");
      expect(result).toContain("Line3");
      expect(result.split("\n").length).toBeGreaterThanOrEqual(2);
    });

    test("removes zero-width characters, direction marks, and BOM but preserves CJK indentation spacing", () => {
      // Input contains CJK space (\u3000), Left-to-Right Mark (\u200E), Zero-Width Space (\u200B), BOM (\uFEFF), and Right-to-Left Mark (\u200F)
      const src = "　　\u200EHello\u200B\uFEFFWorld\u200F";
      const result = stripGarbageNewLines(src);
      expect(result).toBe("　　HelloWorld");
    });

    test("removes BiDi directional overrides and isolate control characters", () => {
      // BiDi controls: LRE (\u202A), PDF (\u202C), FSI (\u2066), PDI (\u2069)
      const src = "Text\u202Awith\u202CBiDi\u2066controls\u2069";
      const result = stripGarbageNewLines(src);
      expect(result).toBe("TextwithBiDicontrols");
    });

    test("removes raw ASCII control characters while preserving essential tabs and newlines", () => {
      // \u0000 (NULL), \u0007 (BELL), \u007F (DEL) should be stripped
      // \t (\u0009) and \n (\u000A) should remain untouched
      const src = "Line\u00001\twith\u0007tab\nLine\u007F2";
      const result = stripGarbageNewLines(src);
      expect(result).toBe("Line1\twithtab\nLine2");
    });

    test("handles array inputs by joining elements with newlines", () => {
      const input = ["Line 1", "Line 2", "Line 3"];
      expect(stripGarbageNewLines(input)).toBe("Line 1\nLine 2\nLine 3");
    });

    test("preserves empty and whitespace-only lines by default", () => {
      const input = "Line 1\n\n  \nLine 2";
      expect(stripGarbageNewLines(input)).toBe("Line 1\n\n  \nLine 2");
    });

    test("with stripEmpty trims leading/trailing and intermediate empty lines", () => {
      const src = "\n\n  \nAlpha\n\nBeta\n\n  \n";
      const result = stripGarbageNewLines(src, { stripEmpty: true });
      expect(result.split("\n")[0]).toBe("Alpha");
      expect(result.split("\n").slice(-1)[0]).toBe("Beta");

      const input2 = "Line 1\n\n  \nLine 2\n\t\nLine 3";
      const result2 = stripGarbageNewLines(input2, { stripEmpty: true });
      expect(result2).toBe("Line 1\nLine 2\nLine 3");
    });

    test("with markdownBrainRot forces stripEmpty and collapses sequential breaks to double newlines", () => {
      const input = "Line 1\n\n  \nLine 2\nLine 3";
      const result = stripGarbageNewLines(input, { markdownBrainRot: true });
      expect(result).toBe("Line 1\n\nLine 2\n\nLine 3");

      const multiNewlines = "Line 1\n\n\n\nLine 2";
      const collapsed = stripGarbageNewLines(multiNewlines, {
        markdownBrainRot: true,
      });
      expect(collapsed).toBe("Line 1\n\nLine 2");
    });
  });

  describe("calcAvgLineLength & calcAvgLineLengthBytes", () => {
    test("counts graphemes per non-empty line", () => {
      const text = "a\nab\nabc\n";
      const avg = calcAvgLineLength(text);
      expect(typeof avg).toBe("number");
      expect(avg).toBe(2);
    });

    test("returns 0 for empty content or only blank lines", () => {
      expect(calcAvgLineLength("")).toBe(0);
      expect(calcAvgLineLengthBytes("")).toBe(0);
      expect(calcAvgLineLength("\n\n")).toBe(0);
      expect(calcAvgLineLengthBytes("\n\n")).toBe(0);
    });
  });

  describe("Per-command default model resolution & config validation", () => {
    beforeAll(async () => {
      await configInit(false);
    });

    test("getDefaultModelForCommand resolves distinct defaults and falls back to DEFAULT_MODEL when unset or blank", () => {
      const origBt = appConfig.DEFAULT_MODEL_BT;
      const origBp = appConfig.DEFAULT_MODEL_BP;
      const origOs = appConfig.DEFAULT_MODEL_OS;
      const origSwe = appConfig.DEFAULT_MODEL_SWE;

      try {
        expect(getDefaultModelForCommand("bt")).toBe("index");
        expect(getDefaultModelForCommand("bp")).toBe("miniqwen");
        expect(getDefaultModelForCommand("os")).toBe("miniqwen");
        expect(getDefaultModelForCommand("swe")).toBe("qwenswe");
        expect(getDefaultModelForCommand()).toBe(appConfig.DEFAULT_MODEL);

        // Verify independent overrides and fallback to DEFAULT_MODEL
        appConfig.DEFAULT_MODEL_BT = "deepseek";
        appConfig.DEFAULT_MODEL_BP = undefined;
        appConfig.DEFAULT_MODEL_OS = "   ";
        appConfig.DEFAULT_MODEL_SWE = "qwen";

        expect(getDefaultModelForCommand("bt")).toBe("deepseek");
        expect(getDefaultModelForCommand("bp")).toBe(appConfig.DEFAULT_MODEL);
        expect(getDefaultModelForCommand("os")).toBe(appConfig.DEFAULT_MODEL);
        expect(getDefaultModelForCommand("swe")).toBe("qwen");

        // getDefaultModelParam respects explicit presetKey
        expect(getDefaultModelParam("chunkSize", "deepseek")).toBe("200");
        expect(getDefaultModelParam("chunkSize", "index")).toBe("50");
        expect(getDefaultModelParam("chunkSize", "miniqwen")).toBe("50");
        expect(getDefaultModelParam("chunkSize", "qwen")).toBe("500");
      } finally {
        appConfig.DEFAULT_MODEL_BT = origBt;
        appConfig.DEFAULT_MODEL_BP = origBp;
        appConfig.DEFAULT_MODEL_OS = origOs;
        appConfig.DEFAULT_MODEL_SWE = origSwe;
      }
    });

    test("validateConfig accepts distinct per-command defaults, legacy configs without them, and rejects unknown preset keys", async () => {
      const raw = JSON.parse(
        await readFile("./data/config/template.config.json", "utf-8"),
      ) as Record<string, unknown>;

      // 1. Template config with 4 distinct defaults is valid
      expect(validateConfig(raw).isValid).toBe(true);

      // 2. Legacy config omitting the optional per-command fields is valid
      const legacy = structuredClone(raw);
      delete legacy["DEFAULT_MODEL_BT"];
      delete legacy["DEFAULT_MODEL_BP"];
      delete legacy["DEFAULT_MODEL_OS"];
      delete legacy["DEFAULT_MODEL_SWE"];
      expect(validateConfig(legacy).isValid).toBe(true);

      // 3. Unknown preset referenced by any DEFAULT_MODEL_* field is rejected
      const invalid = structuredClone(raw);
      invalid["DEFAULT_MODEL_SWE"] = "nonexistent_preset";
      const res = validateConfig(invalid);
      expect(res.isValid).toBe(false);
      if (!res.isValid) {
        expect(
          res.errors?.some((e) =>
            e.message?.includes("DEFAULT_MODEL_SWE references unknown preset"),
          ),
        ).toBe(true);
      }
    });
  });

  describe("resolveApiKey", () => {
    test("enforces CLI -> TELOCITYKEY -> config -> fallback and skips blanks/placeholders", () => {
      const saved = process.env["TELOCITYKEY"];
      try {
        process.env["TELOCITYKEY"] = "env-key";

        // Explicit CLI wins over env, config, and template fallback.
        expect(resolveApiKey("  cli-key  ", "cfg-key", "tpl-key")).toBe(
          "cli-key",
        );
        // Blank/whitespace CLI falls through to env, which overrides config.
        expect(resolveApiKey("   ", "cfg-key", "tpl-key")).toBe("env-key");
        expect(resolveApiKey("", "cfg-key", "tpl-key")).toBe("env-key");
        // Env value containing "yourkey1" is not treated as a config placeholder.
        process.env["TELOCITYKEY"] = "sk-yourkey1-real";
        expect(resolveApiKey(undefined, "cfg-key")).toBe("sk-yourkey1-real");

        // Blank/unset env falls back to config, ignoring empty string and placeholders.
        process.env["TELOCITYKEY"] = "   ";
        expect(resolveApiKey(undefined, "  cfg-key  ", "tpl-key")).toBe(
          "cfg-key",
        );
        expect(resolveApiKey(undefined, "", "tpl-key")).toBe("tpl-key");
        expect(resolveApiKey(undefined, "yourkey1", "tpl-key")).toBe("tpl-key");
        expect(resolveApiKey(undefined, "{{YOURKEY1}}", "  YOURKEY1  ")).toBe(
          "",
        );

        delete process.env["TELOCITYKEY"];
        expect(resolveApiKey(undefined, undefined, undefined)).toBe("");
      } finally {
        if (saved === undefined) {
          delete process.env["TELOCITYKEY"];
        } else {
          process.env["TELOCITYKEY"] = saved;
        }
      }
    });
  });
});
