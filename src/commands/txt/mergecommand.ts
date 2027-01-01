import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  errlog,
  exitOne,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  red,
  x,
} from "../../libs/core/index.ts";
import { mergeFiles } from "../../libs/LLM/index.ts";

/**
 * `telocity txt merge <src_dir> [target_dir] -e <ext> [options]`
 *
 * Recursively concatenates files matching `-e/--extension` under `<src_dir>`,
 * each introduced by a `--- File: <name> ---` header, honoring
 * `.mginclude`/`.mgignore` and optional comment stripping (`-C`).
 */
export default class TxtMergeCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["directory", "directory"] as const;
  }
  static get options() {
    return {
      extension: { type: "string", short: "e" },
      include: { type: "string", short: "i", valueCompletion: "file" },
      exclude: { type: "string", short: "x", valueCompletion: "file" },
      noignore: { type: "boolean", short: "n" },
      stripcomments: { type: "boolean", short: "C", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof TxtMergeCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.txt.subcommandHelp.merge,
          Cmd.options,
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
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    const sourcePath = positionals[0];
    const targetPath = positionals[1] ? positionals[1] : process.cwd();
    const extension = argValues.extension;

    if (!extension) {
      exitOne();
      errlog(red(a.s.e.c.mg.extensionRequired));
      return 1;
    }

    const includePatterns: string[] = [];
    const excludePatterns: string[] = [];

    const resolvePatternInput = async (input: string): Promise<string[]> => {
      const trimmed = input.trim();
      if (!trimmed) return [];

      if (!trimmed.includes("\n") && !trimmed.includes("\r")) {
        try {
          const stats = await stat(trimmed);
          if (stats.isFile()) {
            const content = await readFile(trimmed, "utf-8");
            return content
              .split(/\r?\n/)
              .map((p) => p.trim())
              .filter((p) => p && !p.startsWith("#"));
          }
        } catch {
          // Fall through to inline colon-separated parsing
        }
      }

      return trimmed
        .split(":")
        .map((p) => p.trim())
        .filter(Boolean);
    };

    if (argValues.include) {
      includePatterns.push(...(await resolvePatternInput(argValues.include)));
    }

    if (argValues.exclude) {
      excludePatterns.push(...(await resolvePatternInput(argValues.exclude)));
    }

    const readGlobFile = async (filePath: string, destArray: string[]) => {
      try {
        const content = await readFile(filePath, "utf-8");
        const patterns = content
          .split(/\r?\n/)
          .map((p) => p.trim())
          .filter((p) => p && !p.startsWith("#"));
        if (patterns.length > 0) {
          destArray.push(...patterns);
        }
      } catch (err) {
        if (!isEnoentError(err)) {
          throw err;
        }
      }
    };

    const cwd = process.cwd();
    const resolvedSource = path.resolve(cwd, sourcePath);

    const checkPaths = new Set<string>();
    checkPaths.add(cwd);
    checkPaths.add(resolvedSource);

    for (const dir of checkPaths) {
      await readGlobFile(path.join(dir, ".mginclude"), includePatterns);

      if (!argValues.noignore) {
        await readGlobFile(path.join(dir, ".mgignore"), excludePatterns);
      }
    }

    const uniqueIncludes = [...new Set(includePatterns)];
    const uniqueExcludes = [...new Set(excludePatterns)];

    await mergeFiles(
      sourcePath,
      targetPath,
      extension,
      uniqueIncludes,
      uniqueExcludes,
      { stripComments: argValues.stripcomments },
    );

    return 0;
  }
}
