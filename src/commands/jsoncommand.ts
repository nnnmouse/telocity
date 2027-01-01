import type { Command } from "../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

const SUBCOMMAND_NAMES = ["diff", "merge", "split"] as const;

/**
 * JSON translation-tree multitool (`diff`, `merge`, `split`).
 *
 * Registered subcommands are dispatched lazily by `applyCommand`. Bare
 * `telocity json` or `-h`/`--help` prints the multitool overview; any
 * unrecognized positional fails with `UNKNOWN_SUBCOMMAND`.
 */
export default class JsonCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return {
      diff: () => import("./json/diffcommand.ts").then((m) => m.default),
      merge: () => import("./json/mergecommand.ts").then((m) => m.default),
      split: () => import("./json/splitcommand.ts").then((m) => m.default),
    };
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  // oxlint-disable-next-line require-await
  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof JsonCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.commands.json, Cmd.options));
      return 0;
    }

    throw createError(
      simpleTemplate(a.s.e.lcli.unknownSubcommand, {
        Command: "json",
        Subcommand: positionals[0]!,
        Available: SUBCOMMAND_NAMES.join(", "),
      }),
      { code: "UNKNOWN_SUBCOMMAND" },
    );
  }
}
