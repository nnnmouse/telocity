import { readFile } from "node:fs/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  readStdin,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import {
  calcAvgLineLength,
  calcAvgLineLengthBytes,
  stripGarbageNewLines,
  validateFiles,
} from "../../libs/LLM/index.ts";

/**
 * `telocity txt avg [source]`
 *
 * Reports the average length of a text's non-blank lines in grapheme clusters
 * and UTF-8 bytes after `stripGarbageNewLines` normalization.
 */
export default class TxtAvgCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file"] as const;
  }
  static get options() {
    return { help: { type: "boolean", short: "h" } } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof TxtAvgCommand;
    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    const showHelp = () => {
      log(
        generateHelpText(a.s.help.commands.txt.subcommandHelp.avg, Cmd.options),
      );
    };

    if (values.help) {
      showHelp();
      return 0;
    }

    let avgBytes: number;
    let avgGraphemes: number;

    if (a.isInteractive && !process.stdin.isTTY) {
      const rawText = await readStdin();
      const text = stripGarbageNewLines(rawText);
      avgBytes = calcAvgLineLengthBytes(text);
      avgGraphemes = calcAvgLineLength(text);
    } else {
      const sourcePath = positionals[0];
      if (!sourcePath) {
        showHelp();
        throw createError(a.s.e.lllm.sourceRequired, {
          code: "SOURCE_REQUIRED",
        });
      }
      await validateFiles(sourcePath);

      const rawText = await readFile(sourcePath, "utf-8");
      const text = stripGarbageNewLines(rawText);
      avgBytes = calcAvgLineLengthBytes(text);
      avgGraphemes = calcAvgLineLength(text);
    }

    log(
      simpleTemplate(a.s.m.c.avg.averageCharsPerLine, {
        AvgChars: avgGraphemes,
      }),
    );
    log(
      simpleTemplate(a.s.m.c.avg.averageBytesPerLine, {
        AvgBytes: avgBytes,
      }),
    );
    return 0;
  }
}
