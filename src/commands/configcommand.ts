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
  "edit",
  "lang",
  "models",
  "openrouter",
  "reset",
  "wipe",
] as const;

/**
 * Configuration and state-directory multitool root command.
 *
 * Registered subcommands (`edit`, `lang`, `models`, `openrouter`, `reset`,
 * `wipe`) are dispatched lazily by `applyCommand`. Bare `telocity config` (or
 * `-h`/`--help`) prints the multitool overview help; any unrecognized
 * positional fails with `UNKNOWN_SUBCOMMAND`.
 */
export default class ConfigCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return {
      edit: () => import("./config/editcommand.ts").then((m) => m.default),
      lang: () => import("./config/langcommand.ts").then((m) => m.default),
      models: () => import("./config/modelscommand.ts").then((m) => m.default),
      openrouter: () =>
        import("./config/openroutercommand.ts").then((m) => m.default),
      reset: () => import("./config/resetcommand.ts").then((m) => m.default),
      wipe: () => import("./config/wipecommand.ts").then((m) => m.default),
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
    const Cmd = this.constructor as typeof ConfigCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.commands.config, Cmd.options));
      return 0;
    }

    throw createError(
      simpleTemplate(a.s.e.lcli.unknownSubcommand, {
        Command: "config",
        Subcommand: positionals[0]!,
        Available: SUBCOMMAND_NAMES.join(", "),
      }),
      { code: "UNKNOWN_SUBCOMMAND" },
    );
  }
}
