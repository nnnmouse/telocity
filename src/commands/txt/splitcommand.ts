import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  errlog,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import { splitFile } from "../../libs/LLM/index.ts";

const defaultSize = "5";

/**
 * `telocity txt split <source> [target_dir] [-s/--size <MB>]`
 *
 * Splits a file into line-aligned parts of at most `-s` MiB (default 5),
 * named `<base>_part<N><ext>` inside `[target_dir]` (default `<base>_split`).
 */
export default class TxtSplitCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["file", "directory"] as const;
  }
  static get options() {
    return {
      size: { type: "string", short: "s", default: defaultSize },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof TxtSplitCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.txt.subcommandHelp.split,
          Cmd.options,
          { Size: argValues.size },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (!positionals[0]) {
      exitOne();
      showHelp();
      errlog(red(a.s.e.lllm.sourceTargetRequired));
      return 1;
    }

    const sourcePath = positionals[0];
    let targetPath = positionals[1];

    if (!targetPath) {
      const ext = path.extname(sourcePath);
      const dir = path.dirname(sourcePath);
      const base = path.basename(sourcePath, ext);
      targetPath = path.join(dir, `${base}_split`);
    }

    const size = +argValues.size;
    if (isNaN(size) || size <= 0) {
      throw createError(
        simpleTemplate(a.s.e.c.sp.invalidSplitSize, {
          Size: argValues.size,
        }),
        { code: "INVALID_SPLIT_SIZE" },
      );
    }

    const partPaths = await splitFile(sourcePath, targetPath, size);

    log(
      simpleTemplate(a.s.m.c.sp.fileSplitSuccess, {
        SourcePath: sourcePath,
      }),
    );

    partPaths.forEach((partPath, index) => {
      log(
        simpleTemplate(a.s.m.c.sp.partCreated, {
          PartNumber: index + 1,
          PartPath: partPath,
        }),
      );
    });
    return 0;
  }
}
