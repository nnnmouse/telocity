/**
 * Pins the pure bash completion tree builder and script renderer: arbitrary
 * nesting depth (depth >= 2), declarative value completions (`--opt val` and
 * `--opt=val`), `--` end-of-options handling, per-slot positional completions,
 * single recursive `help` completion (no duplicate `help)` branch), hidden
 * command omission, shell single-quote escaping, and load-error resilience.
 */
import { describe, expect, test } from "vitest";

import type {
  Command,
  CommandConstructor,
} from "../../src/libs/types/index.ts";

import {
  buildCompletionTree,
  renderBashCompletionScript,
  shellSingleQuote,
} from "../../src/libs/core/index.ts";

function makeCmd(spec: {
  options?: CommandConstructor["options"];
  allowPositionals?: boolean;
  positionalCompletion?: CommandConstructor["positionalCompletion"];
  positionalCompletions?: CommandConstructor["positionalCompletions"];
  hidden?: boolean;
  subcommands?: CommandConstructor["subcommands"];
}): CommandConstructor {
  return class SyntheticCommand implements Command {
    static get options() {
      return spec.options ?? {};
    }
    static get allowPositionals() {
      return spec.allowPositionals ?? false;
    }
    static get positionalCompletion() {
      return spec.positionalCompletion ?? "none";
    }
    static get positionalCompletions() {
      return spec.positionalCompletions;
    }
    static get hidden() {
      return spec.hidden ?? false;
    }
    static get subcommands() {
      return spec.subcommands;
    }
    execute(): Promise<number> {
      return Promise.resolve(0);
    }
  };
}

describe("bash completions generator", () => {
  test("shellSingleQuote safely escapes single quotes", () => {
    expect(shellSingleQuote("abc")).toBe("'abc'");
    expect(shellSingleQuote("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  test("builds arbitrary nesting depth, resolves dynamic values, and prevents parent/positional leaks", async () => {
    const LeafDepth3 = makeCmd({
      allowPositionals: true,
      positionalCompletion: "none",
      positionalCompletions: ["file", "directory"],
      options: {
        params: { type: "string", short: "p", valueCompletion: "preset" },
        cwd: { type: "string", short: "d", valueCompletion: "directory" },
        count: { type: "string", short: "n" },
        mode: { type: "string", short: "M", completions: ["fast", "safe"] },
        help: { type: "boolean", short: "h" },
      },
    });

    const MidLevel = makeCmd({
      options: { help: { type: "boolean", short: "h" } },
      subcommands: {
        deep: () => Promise.resolve(LeafDepth3),
      },
    });

    const RootMulti = makeCmd({
      options: { help: { type: "boolean", short: "h" } },
      subcommands: {
        mid: () => Promise.resolve(MidLevel),
      },
    });

    const HiddenCmd = makeCmd({ hidden: true });
    const HelpCmd = makeCmd({ allowPositionals: true });
    const LangCmd = makeCmd({
      allowPositionals: true,
      positionalCompletion: "none",
      positionalCompletions: ["locale"],
      options: {
        tok: {
          type: "string",
          short: "t",
          valueCompletion: "presetOrTokenizer",
        },
      },
    });

    const tree = await buildCompletionTree({
      programName: "telocity",
      commandMap: {
        root: () => Promise.resolve(RootMulti),
        lang: () => Promise.resolve(LangCmd),
        secret: () => Promise.resolve(HiddenCmd),
        help: () => Promise.resolve(HelpCmd),
      },
      sources: {
        presets: ["qwen", "mini'qwen"],
        templates: ["synth"],
        tokenizers: ["deepseek", "qwen"],
        locales: ["en-US", "fr-FR"],
      },
    });

    const script = renderBashCompletionScript(tree, "2027-01-01T00:00:00Z");

    // Only a single `help)` branch exists (no duplicate dead branch)
    expect(script.match(/^\s{4}help\)/gm)?.length).toBe(1);

    // Hidden command excluded from top-level and help completions
    expect(script).not.toMatch(/compgen -W '[^']*secret/);

    // Depth 2 and depth 3 subcommand routing
    expect(script).toContain("if [[ $cword -eq 2 ]]; then");
    expect(script).toContain('case "${words[2]}" in');
    expect(script).toContain("if [[ $cword -eq 3 ]]; then");
    expect(script).toContain('case "${words[3]}" in');
    expect(script).toContain("_telocity_scan_args 4");

    // Recursive `help` completion descends through nested subcommands
    expect(script).toContain("compgen -W 'lang root'");
    expect(script).toContain("compgen -W 'mid'");
    expect(script).toContain("compgen -W 'deep'");

    // Shell-escaped preset list and presetOrTokenizer union
    expect(script).toContain("'qwen mini'\\''qwen'");
    expect(script).toContain("'deepseek mini'\\''qwen qwen'");

    // Per-slot positionals (slot 0 file, slot 1 directory, slot 2 none)
    expect(script).toContain('0) _telocity_complete_file "" "${cur}" ;;');
    expect(script).toContain('1) _telocity_complete_dir "" "${cur}" ;;');
    expect(script).toContain("*) COMPREPLY=() ;;");

    // Locale positional slot on `lang`
    expect(script).toContain(
      '0) _telocity_complete_words \'en-US fr-FR\' "" "${cur}" ;;',
    );

    // `--opt=value` completion and `--cwd` directory value completion
    expect(script).toContain('if [[ "${cur}" == --*=* ]]; then');
    expect(script).toContain(
      '--cwd) _telocity_complete_dir "${_opt}=" "${_val}" ;;',
    );
    expect(script).toContain('--cwd|-d) _telocity_complete_dir "" "${cur}" ;;');

    // Free-text value option (`--count`/`-n`) falls into `*) COMPREPLY=() ;;`, NOT file completion
    expect(script).not.toContain("--count|-n)");

    // Fallback when bash-completion's `_get_comp_words_by_ref` is absent
    expect(script).toContain("if declare -F _get_comp_words_by_ref");
  });

  test("records command load errors as comments without aborting generation", async () => {
    const errors: string[] = [];
    const tree = await buildCompletionTree({
      programName: "telocity",
      commandMap: {
        broken: () => Promise.reject(new Error("boom\nmultiline")),
        ok: () => Promise.resolve(makeCmd({})),
      },
      sources: { presets: [], templates: [], tokenizers: [], locales: [] },
      onLoadError: (alias) => errors.push(alias),
    });

    const script = renderBashCompletionScript(tree, "2027-01-01T00:00:00Z");
    expect(errors).toEqual(["broken"]);
    expect(script).toContain("# failed to load command broken: boom multiline");
    expect(script).toContain("    ok)");
  });
});
