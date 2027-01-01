import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  atomicWriteFile,
  blue,
  errlog,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import { validateFiles } from "../../libs/LLM/index.ts";
import { findMissingKeys, readJsonFile } from "./common.ts";

/**
 * `telocity json diff <source.json> <target.json> [output.json]`
 *
 * Reports keys present in `<source.json>` but missing from `<target.json>`,
 * writing the pruned tree atomically to `[output.json]` or to
 * `missing_strings.json` in the working directory.
 */
export default class JsonDiffSubCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["file", "file", "file"] as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof JsonDiffSubCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const displayHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.json.subcommandHelp.diff,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      displayHelp();
      return 0;
    }

    if (!positionals[0] || !positionals[1]) {
      exitOne();
      displayHelp();
      errlog(red(a.s.e.lllm.sourceTargetRequired));
      return 1;
    }

    const sourcePath = path.resolve(process.cwd(), positionals[0]);
    const targetPath = path.resolve(process.cwd(), positionals[1]);
    await validateFiles(sourcePath, targetPath);

    const outputPath = positionals[2]
      ? path.resolve(process.cwd(), positionals[2])
      : path.join(process.cwd(), "missing_strings.json");

    const sourceData = await readJsonFile(sourcePath);
    const targetData = await readJsonFile(targetPath);
    const missing = findMissingKeys(sourceData, targetData);

    if (!missing) {
      log(blue(a.s.m.c.jd.fullyAligned));
      return 0;
    }

    await atomicWriteFile(outputPath, a.stringifyReadable(missing));
    log(
      blue(
        simpleTemplate(a.s.m.c.jd.savedSuccess, {
          OutputPath: outputPath,
        }),
      ),
    );
    return 0;
  }
}
