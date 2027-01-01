import { readFile, writeFile } from "node:fs/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  errlog,
  exitOne,
  generateHelpText,
  isEexistError,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import {
  DEFAULT_COMPARE_SEPARATOR,
  DEFAULT_COMPARE_WIDTH,
  alignSegments,
  loadNormalizedDocument,
  parseWidthSpec,
  renderComparison,
  validateFiles,
  zipSegments,
} from "../../libs/LLM/index.ts";

const defaultWidth = DEFAULT_COMPARE_WIDTH;
const defaultSeparator = DEFAULT_COMPARE_SEPARATOR;

/**
 * `telocity txt compare <file1> <file2> <target> [options]`
 *
 * Compares two plain-text or Telocity JSONL output files into a new file (`wx`)
 * as side-by-side or interleaved output, optionally using Gale–Church alignment
 * (`-a`) when normalized line counts differ.
 */
export default class TxtCompareCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file", "file"] as const;
  }
  static get options() {
    return {
      width: { type: "string", short: "w", default: defaultWidth },
      separator: { type: "string", short: "s", default: defaultSeparator },
      align: { type: "boolean", short: "a", default: false },
      force: { type: "boolean", short: "f", default: false },
      interleaved: { type: "boolean", short: "i", default: false },
      gap: { type: "boolean", short: "g", default: false },
      numbers: { type: "boolean", short: "n", default: false },
      cjkpad: { type: "boolean", short: "c", default: false },
      keepmarkdown: { type: "boolean", short: "k", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof TxtCompareCommand;
    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.txt.subcommandHelp.compare,
          Cmd.options,
          {
            Width: String(argValues.width),
            Separator: String(argValues.separator),
          },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (!positionals[0] || !positionals[1] || !positionals[2]) {
      exitOne();
      showHelp();
      errlog(red(a.s.e.c.cm.missingArgs));
      return 1;
    }

    const file1Path = positionals[0];
    const file2Path = positionals[1];
    const targetPath = positionals[2];
    const widths = parseWidthSpec(String(argValues.width));

    if (!widths) {
      throw createError(
        simpleTemplate(a.s.e.c.cm.invalidWidth, { Width: argValues.width }),
        { code: "INVALID_WIDTH_SIZE" },
      );
    }

    await validateFiles(file1Path, targetPath);
    await validateFiles(file2Path, targetPath);

    const [raw1, raw2] = await Promise.all([
      readFile(file1Path, "utf-8"),
      readFile(file2Path, "utf-8"),
    ]);

    const normOpts = {
      stripMarkdown: !argValues.keepmarkdown,
      trimLines: true,
    };
    const doc1 = loadNormalizedDocument(raw1, normOpts);
    const doc2 = loadNormalizedDocument(raw2, normOpts);

    if (
      doc1.lines.length !== doc2.lines.length &&
      !argValues.align &&
      !argValues.force
    ) {
      exitOne();
      errlog(red(a.s.e.c.cm.diffLineCount));
      errlog(
        red(
          simpleTemplate(a.s.e.c.cm.diffLineCount1, {
            File1: file1Path,
            Lines1: doc1.lines.length,
          }),
        ),
      );
      errlog(
        red(
          simpleTemplate(a.s.e.c.cm.diffLineCount2, {
            File2: file2Path,
            Lines2: doc2.lines.length,
          }),
        ),
      );
      return 1;
    }

    const segments = argValues.align
      ? alignSegments(doc1.lines, doc2.lines)
      : zipSegments(doc1.lines, doc2.lines);

    const outputLines = renderComparison(segments, {
      leftWidth: widths.left,
      rightWidth: widths.right,
      separator: String(argValues.separator),
      gap: argValues.gap,
      numbers: argValues.numbers,
      cjkPad: argValues.cjkpad,
      interleaved: argValues.interleaved,
    });

    const outputText =
      outputLines.length > 0 ? `${outputLines.join("\n")}\n` : "";

    try {
      await writeFile(targetPath, outputText, { flag: "wx" });
    } catch (err) {
      if (isEexistError(err)) {
        throw createError(
          simpleTemplate(a.s.e.lllm.targetFileExists, {
            TargetPath: targetPath,
          }),
          { code: "TARGET_EXISTS" },
        );
      }
      throw err;
    }

    log(
      simpleTemplate(a.s.m.c.cm.success, {
        Lines: segments.length,
        Target: targetPath,
      }),
    );
    return 0;
  }
}
