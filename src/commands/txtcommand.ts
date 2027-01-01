import type { Command } from "../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

const SUBCOMMAND_NAMES = ["avg", "compare", "merge", "split", "strip"] as const;

/**
 * Plain-text and file utilities multitool (`avg`, `compare`, `merge`, `split`,
 * `strip`).
 */
export default class TxtCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return {
      avg: () => import("./txt/avgcommand.ts").then((m) => m.default),
      compare: () => import("./txt/comparecommand.ts").then((m) => m.default),
      merge: () => import("./txt/mergecommand.ts").then((m) => m.default),
      split: () => import("./txt/splitcommand.ts").then((m) => m.default),
      strip: () => import("./txt/stripcommand.ts").then((m) => m.default),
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
    const Cmd = this.constructor as typeof TxtCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.commands.txt, Cmd.options));
      return 0;
    }

    throw createError(
      simpleTemplate(a.s.e.lcli.unknownSubcommand, {
        Command: "txt",
        Subcommand: positionals[0]!,
        Available: SUBCOMMAND_NAMES.join(", "),
      }),
      { code: "UNKNOWN_SUBCOMMAND" },
    );
  }
}
