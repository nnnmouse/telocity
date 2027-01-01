import type { Command } from "../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

const SUBCOMMAND_NAMES = [
  "cancel",
  "key",
  "list",
  "prep",
  "remove",
  "run",
  "stats",
] as const;

/**
 * OpenRouter multitool root command.
 *
 * When invoked with a registered subcommand (`cancel`, `key`, `list`, `prep`,
 * `remove`, `run`, `stats`), `applyCommand` dispatches directly to that
 * subcommand before this class executes. When invoked with no arguments or
 * `-h`/`--help`, it prints the multitool help screen; any unrecognized
 * positional fails with `UNKNOWN_SUBCOMMAND`.
 */
export default class OpenRouterCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return {
      cancel: () =>
        import("./openrouter/cancelcommand.ts").then((m) => m.default),
      key: () => import("./openrouter/keycommand.ts").then((m) => m.default),
      list: () => import("./openrouter/listcommand.ts").then((m) => m.default),
      prep: () => import("./openrouter/prepcommand.ts").then((m) => m.default),
      remove: () =>
        import("./openrouter/removecommand.ts").then((m) => m.default),
      run: () => import("./openrouter/runcommand.ts").then((m) => m.default),
      stats: () =>
        import("./openrouter/statscommand.ts").then((m) => m.default),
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
    const Cmd = this.constructor as typeof OpenRouterCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.commands.openrouter, Cmd.options));
      return 0;
    }

    throw createError(
      simpleTemplate(a.s.e.lcli.unknownSubcommand, {
        Command: "openrouter",
        Subcommand: positionals[0]!,
        Available: SUBCOMMAND_NAMES.join(", "),
      }),
      { code: "UNKNOWN_SUBCOMMAND" },
    );
  }
}
