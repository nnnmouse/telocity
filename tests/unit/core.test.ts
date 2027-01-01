/**
 * Pins the vendored width function (bidi/ZWJ zero-width), help/RTL wrapping,
 * and i18n `customParseArgs` errors. The `meta functions` block shadows
 * `TERMINAL_WIDTH`/`LIST_INDENT_WIDTH` on the singleton; `afterAll` must
 * delete those shadows.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import type { AppState } from "../../src/libs/types/index.ts";

import fastStringWidth from "../../src/libs/core/corevendoring/faststringwidth.ts";
import {
  AppStateSingleton,
  atomicWriteFile,
  createError,
  customParseArgs,
  errlog,
  fastHash,
  formatAlignedList,
  generateHelpText,
  isEexistError,
  isEnoentError,
  isErrCo,
  isNodeError,
  isObjectNotArray,
  isTypeError,
  miniGlob,
  raceWithSignal,
  registerShutdownHook,
  resolveConfig,
  runConcur,
  runShutdownHooks,
  simpleTemplate,
  unregisterShutdownHook,
  V,
  wrapText,
} from "../../src/libs/core/index.ts";
import { initCoreTest } from "../coretestutils.ts";

type MockGenericHelpSection = {
  header: string;
  usage: string;
  commandHeader: string;
  commandDescriptions: Record<string, string>;
  footer: string;
  globalOptionsHeader: string;
  flags: Record<string, string>;
};

type MockHelpSection = {
  usage: string;
  description: string;
  flags: Record<string, string>;
  footer: string;
};

type MockOptionsConfig = Record<
  string,
  { type: "boolean" | "string"; short?: string }
>;

interface CodedError extends Error {
  code?: string;
}

describe("fastStringWidth", () => {
  test("calculates visual widths of various strings correctly", () => {
    // Basic text
    expect(fastStringWidth("hello")).toBe(5);

    // ANSI escape sequences (should have a width of 0)
    expect(fastStringWidth("\x1b[31mhello")).toBe(5);

    // Emojis and Zero-Width Joiner (ZWJ) sequences
    expect(fastStringWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(fastStringWidth("hello👨‍👩‍👧‍👦")).toBe(7);

    // Custom emoji width configuration
    expect(fastStringWidth("👶👶🏽", { emojiWidth: 1.5 })).toBe(3);

    // Simplified Chinese (CJK characters should evaluate to width 2 each)
    expect(fastStringWidth("你好，世界")).toBe(10);

    // Japanese (Hiragana/Katakana characters should evaluate to width 2 each)
    expect(fastStringWidth("こんにちは")).toBe(10);

    // Zero-width BiDi controls, isolates, marks, and joiners
    expect(fastStringWidth("\u200E\u200F\u061C")).toBe(0);
    expect(fastStringWidth("\u202A\u202B\u202C\u202D\u202E")).toBe(0);
    expect(fastStringWidth("\u2066\u2067\u2068\u2069")).toBe(0);
    expect(fastStringWidth("\u200B\u200C\u200D\uFEFF")).toBe(0);
    expect(fastStringWidth("مرحبا \u2068--help\u2069")).toBe(12);
    expect(fastStringWidth("می\u200Cخواهم")).toBe(7);
    expect(fastStringWidth("مَرْحَبًا")).toBe(5);
  });
});

describe("meta functions", () => {
  beforeAll(async () => {
    // Initialize through the shared helper so module state is set up once for
    // the whole worker when files share a registry.
    await initCoreTest();

    const state = AppStateSingleton.getInstance();

    Object.defineProperty(state, "TERMINAL_WIDTH", {
      value: 80,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(state, "LIST_INDENT_WIDTH", {
      value: 2,
      writable: true,
      configurable: true,
    });
  });

  afterAll(() => {
    // Drop the instance-level shadows so the singleton's getters apply again;
    // otherwise the pinned widths would leak into files sharing this process.
    const state = AppStateSingleton.getInstance() as unknown as Record<
      string,
      unknown
    >;
    delete state["TERMINAL_WIDTH"];
    delete state["LIST_INDENT_WIDTH"];
  });

  test("createError generates an error with message, code, and cause", () => {
    const causeError = new Error("Original cause");
    const newError: CodedError = createError("A new error occurred", {
      code: "TEST_CODE",
      cause: causeError,
    });

    expect(newError).toBeInstanceOf(Error);
    expect(newError.message).toBe("A new error occurred");
    expect(newError.code).toBe("TEST_CODE");
    expect(newError.cause).toBe(causeError);
  });

  test("generateHelpText formats global help correctly", () => {
    const mockGenericHelpSection: MockGenericHelpSection = {
      header: "My Awesome CLI v1.0",
      usage: "Usage: my-cli <command> [options]",
      commandHeader: "Available Commands:",
      commandDescriptions: {
        hello: "Prints a greeting.",
        goodbye: "Says farewell.",
      },
      footer: "For more information, run 'my-cli <command> --help'",
      globalOptionsHeader: "Global Options:",
      flags: {
        help: "Show help information.",
        version: "Show version number.",
      },
    };

    const helpText = generateHelpText(mockGenericHelpSection);

    expect(helpText).toContain(mockGenericHelpSection.header);
    expect(helpText).toContain(mockGenericHelpSection.usage);
    expect(helpText).toContain(mockGenericHelpSection.commandHeader);
    expect(helpText).toContain(mockGenericHelpSection.globalOptionsHeader);
    expect(helpText).toContain(mockGenericHelpSection.footer);

    const expectedCommand = `  hello${" ".repeat(6)}Prints a greeting.`;
    const expectedFlag = `  --help${" ".repeat(5)}Show help information.`;

    expect(helpText).toContain(expectedCommand);
    expect(helpText).toContain(expectedFlag);
  });

  test("generateHelpText formats help output correctly", () => {
    const mockHelpSection: MockHelpSection = {
      usage: "Usage: {{ .AppName }} my-command [options]",
      description: "This is a test command.",
      flags: {
        "my-flag": "Description for my flag.",
        "another-flag": "Description for another flag.",
      },
      footer: "Find more help at {{ .HelpUrl }}",
    };
    const mockOptionsConfig: MockOptionsConfig = {
      "my-flag": { type: "boolean", short: "m" },
      "another-flag": { type: "string" },
    };
    const replacements: Record<string, string> = {
      AppName: "test-app",
      HelpUrl: "example.com",
    };

    const helpText = generateHelpText(
      mockHelpSection,
      mockOptionsConfig,
      replacements,
    );

    expect(helpText).toContain("Usage: test-app my-command [options]");
    expect(helpText).toContain("Find more help at example.com");
    expect(helpText).toContain("-m, --my-flag");
    expect(helpText).toContain("--another-flag <value>");
    expect(helpText).toContain("Description for my flag.");
  });

  test("wrapText keeps Arabic punctuation and guillemets attached to adjacent words", () => {
    // "مرحبا،" (6) + " " (1) + "حالك؟" (5) = 12; wrapping at 11 must not orphan "؟"
    const lines = wrapText("مرحبا، حالك؟", { width: 11 });
    expect(lines).toEqual(["مرحبا،", "حالك؟"]);

    // "سلام" (4) + " " (1) + "«عالم»" (6) = 11; wrapping at 8 keeps «عالم» together
    const quoted = wrapText("سلام «عالم»", { width: 8 });
    expect(quoted).toEqual(["سلام", "«عالم»"]);

    // Arabic semicolon, Urdu full stop, and Arabic percent sign stay attached
    expect(wrapText("أول؛ ثاني۔ ٥٠٪", { width: 10 })).toEqual([
      "أول؛ ثاني۔",
      "٥٠٪",
    ]);
  });

  test("simpleTemplate substitutes dot-prefixed keys in a single pass and keeps unknown keys", () => {
    expect(
      simpleTemplate("Hello {{ .Name }}, count={{ .Count }} {{ .Missing }}", {
        Name: "{{ .Count }}",
        Count: 3,
      }),
    ).toBe("Hello {{ .Count }}, count=3 {{ .Missing }}");
  });

  test("shutdown hooks run all registered callbacks even if one throws", () => {
    const calls: string[] = [];
    const first = () => {
      calls.push("first");
      throw new Error("boom");
    };
    const second = () => {
      calls.push("second");
    };

    registerShutdownHook(first);
    registerShutdownHook(second);
    try {
      runShutdownHooks();
      expect(calls).toEqual(["first", "second"]);
    } finally {
      unregisterShutdownHook(first);
      unregisterShutdownHook(second);
    }
  });

  test("validators and resolveConfig validate and map options cleanly", () => {
    type Target = {
      count: number;
      ratio: number;
      label: string;
      enabled: boolean;
      tupleVal: [boolean, number];
      extracted: string;
      custom?: string;
    };
    const target: Target = {
      count: 1,
      ratio: 0.5,
      label: "init",
      enabled: false,
      tupleVal: [false, 0],
      extracted: "",
    };
    const resolved = resolveConfig(
      target,
      {
        count: 5,
        ratio: 1.5,
        label: "ok",
        enabled: 1,
        tupleVal: [true, 42] as [boolean, number],
        extracted: [true, "hello"] as [boolean, string],
        custom: "handled",
        ignored: "skip",
      },
      {
        count: {
          prop: "count",
          validate: V.num(
            { min: 1, max: 10, integer: true },
            "bad {{ .Value }}",
            "BAD",
            "{{ .Value }}",
            { fn: (n) => n % 5 === 0 },
            "not-multiple {{ .Value }}",
            "BAD_MULT",
            "{{ .Value }}",
          ),
        },
        ratio: {
          prop: "ratio",
          validate: V.num(
            { minExclusive: 0, maxExclusive: 2, isFloat: true },
            "bad-float {{ .Value }}",
            "BAD",
          ),
        },
        label: {
          prop: "label",
          validate: V.str(
            { notEmpty: true },
            "bad {{ .Value }}",
            "BAD",
            "{{ .Value }}",
            { fn: (s) => s.length >= 2 },
            "too-short {{ .Value }}",
            "BAD_LEN",
            "{{ .Value }}",
          ),
        },
        enabled: {
          prop: "enabled",
          validate: V.bool({}, "bad {{ .Value }}", "BAD"),
        },
        tupleVal: {
          prop: "tupleVal",
          getValue: V.getValueFromArray<number>(
            "bad-arr {{ .OptionValue }}",
            "BAD",
          ),
          validate: V.num({ min: 1 }, "bad {{ .Value }}", "BAD"),
        },
        extracted: {
          prop: "extracted",
          getValue: V.getValueFromArray<string>(
            "bad-arr {{ .OptionValue }}",
            "BAD",
          ),
          validate: V.str({ notEmpty: true }, "bad {{ .Value }}", "BAD"),
          storeTransformedValue: true,
        },
        custom: {
          prop: "custom",
          validate: () => {},
          customHandler: (inst, val) => {
            inst.custom = String(val).toUpperCase();
          },
        },
      },
    );

    expect(resolved).toEqual({
      count: 5,
      ratio: 1.5,
      label: "ok",
      enabled: 1,
      tupleVal: [true, 42],
      extracted: "hello",
    });
    expect(target.custom).toBe("HANDLED");

    expect(() =>
      V.num({ min: 1, integer: true }, "bad {{ .Value }}", "BAD")(0),
    ).toThrow("bad 0");
    expect(() => V.num({ max: 5 }, "bad {{ .Value }}", "BAD")(6)).toThrow(
      "bad 6",
    );
    expect(() =>
      V.num({}, "bad {{ .Value }}", "BAD")(Number.POSITIVE_INFINITY),
    ).toThrow();
    expect(() =>
      V.num(
        { finite: false },
        "bad {{ .Value }}",
        "BAD",
      )(Number.POSITIVE_INFINITY),
    ).not.toThrow();
    expect(() =>
      V.num({ integer: true }, "bad {{ .Value }}", "BAD")(1.5),
    ).toThrow();
    expect(() =>
      V.num({ isFloat: true }, "bad {{ .Value }}", "BAD")(2),
    ).toThrow();
    expect(() =>
      V.num({ minExclusive: 1 }, "bad {{ .Value }}", "BAD")(1),
    ).toThrow();
    expect(() =>
      V.num({ maxExclusive: 1 }, "bad {{ .Value }}", "BAD")(1),
    ).toThrow();
    expect(() =>
      V.num(
        {},
        "bad {{ .Value }}",
        "BAD",
        "{{ .Value }}",
        { fn: () => false },
        "sec {{ .Value }}",
        "BAD_SEC",
        "{{ .Value }}",
      )(5),
    ).toThrow("sec 5");
    expect(() =>
      V.str({ notEmpty: true }, "bad {{ .Value }}", "BAD")(123),
    ).toThrow();
    expect(() =>
      V.str({ notEmpty: true }, "empty {{ .Value }}", "BAD")("   "),
    ).toThrow();
    expect(() =>
      V.str(
        {},
        "bad {{ .Value }}",
        "BAD",
        "{{ .Value }}",
        { fn: () => false },
        "sec {{ .Value }}",
        "BAD_SEC",
        "{{ .Value }}",
      )("x"),
    ).toThrow("sec x");
    expect(() =>
      V.bool({ strictTrueFalse: true }, "bad {{ .Value }}", "BAD")(1),
    ).toThrow();
    expect(() => V.bool({}, "bad {{ .Value }}", "BAD")("yes")).toThrow();
    expect(() =>
      V.getValueFromArray("bad {{ .OptionValue }}", "BAD")(["only-one"]),
    ).toThrow();
  });

  test("context helpers: fastHash, stringifyReadable, locale matching, error guards, and errlog", () => {
    const state = AppStateSingleton.getInstance();

    expect(fastHash("alpha")).toBe(fastHash("alpha"));
    expect(fastHash("alpha")).not.toBe(fastHash("beta"));
    expect(fastHash("alpha", 1)).not.toBe(fastHash("alpha", 2));

    expect(state.stringifyReadable({ a: 1, b: undefined }, 80)).toBe(
      '{ "a": 1 }',
    );
    expect(state.stringifyReadable({}, 80)).toBe("{}");
    expect(state.stringifyReadable([1, undefined, 2], 80)).toBe("[1, null, 2]");
    const expanded = state.stringifyReadable(
      { longKey: ["first", "second", "third"], empty: {}, dropped: undefined },
      10,
    );
    expect(expanded).toContain("\n");
    expect(expanded).not.toContain("dropped");

    expect(state.findBestSupportedLocale("en_US.UTF-8")).toBe("en-US");
    expect(state.findBestSupportedLocale("en-GB")).toBe("en-US");
    expect(state.findBestSupportedLocale("")).toBeNull();
    expect(state.findBestSupportedLocale("xx-ZZ")).toBeNull();

    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
    const eexist = Object.assign(new Error("exists"), { code: "EEXIST" });
    expect(isNodeError(enoent)).toBe(true);
    expect(isErrCo(enoent, "ENOENT")).toBe(true);
    expect(isEnoentError(enoent)).toBe(true);
    expect(isEexistError(eexist)).toBe(true);
    expect(isTypeError(new TypeError("t"))).toBe(true);
    expect(isObjectNotArray({ a: 1 })).toBe(true);
    expect(isObjectNotArray([1])).toBe(false);

    const inherited = createError("wrapped", { cause: enoent }) as CodedError;
    expect(inherited.code).toBe("ENOENT");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      errlog({ level: "warn" }, "w");
      errlog({ level: "error" }, "e");
      errlog({ level: "critical" }, "c");
      errlog("plain");
      expect(warnSpy).toHaveBeenCalledWith("[WARN]", "w");
      expect(errSpy).toHaveBeenCalledWith("[ERROR]", "e");
      expect(errSpy).toHaveBeenCalledWith("[CRITICAL]", "c");
      expect(errSpy).toHaveBeenCalledWith("plain");
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  test("formatAlignedList degrades to stacked layout when narrow", () => {
    expect(formatAlignedList([])).toBe("");
    const stacked = formatAlignedList(
      [
        {
          key: "very-long-option-name",
          description: "Detailed description text",
        },
      ],
      { terminalWidth: 25, listIndentWidth: 2 },
    );
    expect(stacked).toContain("  very-long-option-name");
    expect(stacked).toContain("    Detailed description");
  });
});

describe("core async and filesystem utilities", () => {
  beforeAll(async () => {
    await initCoreTest();
  });

  test("runConcur preserves result order, bounds concurrency, fails fast, and supports allSettled", async () => {
    expect(await runConcur([])).toEqual([]);

    let active = 0;
    let maxActive = 0;
    const ordered = await runConcur(
      [
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
          return "a";
        },
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return "b";
        },
        () => Promise.resolve("c"),
      ],
      { concurrency: 2 },
    );
    expect(ordered).toEqual(["a", "b", "c"]);
    expect(maxActive).toBeLessThanOrEqual(2);

    await expect(
      runConcur([
        () => Promise.resolve(1),
        () => Promise.reject(new Error("boom")),
      ]),
    ).rejects.toThrow("boom");

    const settled = await runConcur(
      [() => Promise.resolve("ok"), () => Promise.reject(new Error("bad"))],
      { concurrency: 2, allSettled: true },
    );
    expect(settled[0]).toEqual({ status: "fulfilled", value: "ok" });
    expect(settled[1]?.status).toBe("rejected");
  });

  test("raceWithSignal resolves normally and aborts on pre-aborted or live signals", async () => {
    const okController = new AbortController();
    await expect(
      raceWithSignal(Promise.resolve("done"), okController.signal),
    ).resolves.toBe("done");

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      raceWithSignal(Promise.resolve("never"), preAborted.signal),
    ).rejects.toMatchObject({ code: "ABORT_ERR" });

    const live = new AbortController();
    const pending = new Promise<string>(() => {});
    const raced = raceWithSignal(pending, live.signal);
    live.abort();
    await expect(raced).rejects.toMatchObject({ code: "ABORT_ERR" });

    await expect(
      raceWithSignal(Promise.reject(new Error("inner")), okController.signal),
    ).rejects.toThrow("inner");
  });

  test("atomicWriteFile and miniGlob handle writes, ignores, nodir, and absolute paths", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "core-utils-test-"));
    try {
      await fs.mkdir(path.join(dir, "sub", "ignored"), { recursive: true });
      const target = path.join(dir, "data.txt");
      await atomicWriteFile(target, "first");
      await atomicWriteFile(target, "second");
      expect(await fs.readFile(target, "utf-8")).toBe("second");
      const entries = await fs.readdir(dir);
      expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);

      await fs.writeFile(path.join(dir, "sub", "keep.txt"), "k", "utf-8");
      await fs.writeFile(
        path.join(dir, "sub", "ignored", "skip.txt"),
        "s",
        "utf-8",
      );

      const found = await miniGlob(["**/*.txt", "*.txt"], {
        cwd: dir,
        ignore: ["**/ignored/**"],
        nodir: true,
      });
      expect(found.map((p) => p.replace(/\\/g, "/")).sort()).toEqual([
        "data.txt",
        "sub/keep.txt",
      ]);

      const abs = await miniGlob("data.txt", { cwd: dir, absolute: true });
      expect(abs).toEqual([path.resolve(dir, "data.txt")]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("i18n-aware argument parsing", () => {
  let appState: AppState;

  beforeAll(async () => {
    await initCoreTest();
    appState = AppStateSingleton.getInstance();
  });

  const mockOptions = {
    name: { type: "string", short: "n" },
    verbose: { type: "boolean", short: "v" },
  } as const;

  test("customParseArgs throws a translated error for unknown options", () => {
    const argv = ["--unknown-flag"];

    const expectedErrorTemplate =
      appState.s?.e?.lcli?.unknownOption || "Unknown option: {{ .Option }}";
    const expectedError = expectedErrorTemplate.replace(
      "{{ .Option }}",
      "--unknown-flag",
    );

    try {
      customParseArgs({ args: argv, options: mockOptions, strict: true });

      throw new Error("Expected customParseArgs to throw an error");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      if (err instanceof Error) {
        const codedErr = err as CodedError;
        expect(codedErr.message).toBe(expectedError);
        expect(codedErr.code).toBe("ERR_PARSE_ARGS_UNKNOWN_OPTION");
      }
    }
  });

  test("customParseArgs successfully parses valid arguments", () => {
    const argv = ["--name", "Alice", "-v"];
    const { values } = customParseArgs({
      args: argv,
      options: mockOptions,
      strict: true,
    });
    expect(values.name).toBe("Alice");
    expect(values.verbose).toBe(true);
  });

  test("customParseArgs handles = values, short clustering, -- separator, and validation errors", () => {
    const parsed = customParseArgs({
      args: ["--name=Bob", "-v", "--", "--not-a-flag"],
      options: mockOptions,
      allowPositionals: true,
      strict: true,
    });
    expect(parsed.values.name).toBe("Bob");
    expect(parsed.values.verbose).toBe(true);
    expect(parsed.positionals).toEqual(["--not-a-flag"]);

    const clustered = customParseArgs({
      args: ["-vnCarol"],
      options: mockOptions,
      strict: true,
    });
    expect(clustered.values.verbose).toBe(true);
    expect(clustered.values.name).toBe("Carol");

    expect(() =>
      customParseArgs({
        args: ["--verbose=true"],
        options: mockOptions,
        strict: true,
      }),
    ).toThrow();
    expect(() =>
      customParseArgs({ args: ["--name"], options: mockOptions, strict: true }),
    ).toThrow();
    expect(() =>
      customParseArgs({ args: ["-n"], options: mockOptions, strict: true }),
    ).toThrow();
    expect(() =>
      customParseArgs({
        args: ["unexpected"],
        options: mockOptions,
        strict: true,
      }),
    ).toThrow();
  });
});
