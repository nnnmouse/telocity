/**
 * Pins the vendored width function (bidi/ZWJ zero-width), help/RTL wrapping,
 * and i18n `customParseArgs` errors. The `meta functions` block shadows
 * `TERMINAL_WIDTH`/`LIST_INDENT_WIDTH` on the singleton; `afterAll` must
 * delete those shadows.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { AppState } from "../../src/libs/types/index.ts";

import fastStringWidth from "../../src/libs/core/corevendoring/faststringwidth.ts";
import {
  AppStateSingleton,
  createError,
  customParseArgs,
  generateHelpText,
  wrapText,
} from "../../src/libs/core/index.ts";
import {
  LayoutEngine,
  renderLineToString,
} from "../../src/libs/LLM/LLMOutputStreamer.ts";
import { initTest } from "../testutils.ts";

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
    await initTest();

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

  test("LayoutEngine keeps Arabic punctuation attached when wrapping markdown paragraphs", () => {
    const engine = new LayoutEngine(true);
    const lines = engine
      .layout("مرحبا، حالك؟", false, 11, 24)
      .map((line) => renderLineToString(line).trimEnd());
    expect(lines).toEqual(["مرحبا،", "حالك؟"]);
  });
});

describe("i18n-aware argument parsing", () => {
  let appState: AppState;

  beforeAll(async () => {
    await initTest();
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
});
