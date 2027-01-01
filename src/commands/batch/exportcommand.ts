import { readFile, writeFile } from "node:fs/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  exitOne,
  generateHelpText,
  isEexistError,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import { extractText } from "../../libs/LLM/index.ts";
import { deriveExportTextPath } from "./common.ts";

/**
 * `telocity batch export <results.jsonl> [target.txt]`
 *
 * Flattens successful response text from a completed JSONL results file into
 * plain text using fail-on-exists (`wx`), skipping error lines and reasoning.
 * Auto-derives `<stem>.txt` when `[target.txt]` is omitted.
 */
export default class BatchExportCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file"] as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof BatchExportCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.batch.subcommandHelp.export,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const sourcePath = positionals[0];
    if (!sourcePath) {
      exitOne();
      showHelp();
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    const targetPath = positionals[1] || deriveExportTextPath(sourcePath);

    try {
      const sourceText = await readFile(sourcePath, "utf-8");
      const extracted = extractText(sourceText);

      await writeFile(targetPath, extracted, { flag: "wx" });

      log(
        simpleTemplate(a.s.m.c.br.exportedSuccessfully, {
          TargetPath: targetPath,
        }),
      );
      return 0;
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
  }
}
