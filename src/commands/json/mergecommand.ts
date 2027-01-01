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
import { deepMergeJson, readJsonFile } from "./common.ts";

/**
 * `telocity json merge <target.json> <translations.json>`
 *
 * Deep-merges `<translations.json>` into `<target.json>` and atomically
 * rewrites `<target.json>` in place.
 */
export default class JsonMergeSubCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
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
    const Cmd = this.constructor as typeof JsonMergeSubCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const displayHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.json.subcommandHelp.merge,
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

    const targetPath = path.resolve(process.cwd(), positionals[0]);
    const translationsPath = path.resolve(process.cwd(), positionals[1]);
    await validateFiles(targetPath, translationsPath);

    const targetData = await readJsonFile(targetPath);
    const translationData = await readJsonFile(translationsPath);
    const merged = deepMergeJson(targetData, translationData);

    await atomicWriteFile(targetPath, a.stringifyReadable(merged));
    log(
      blue(
        simpleTemplate(a.s.m.c.jd.mergedSuccess, {
          TranslationFile: path.basename(translationsPath),
          TargetFile: path.basename(targetPath),
        }),
      ),
    );
    return 0;
  }
}
