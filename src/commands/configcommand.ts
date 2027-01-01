import type { Command, CommandLoader } from "../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";
import { projectConfigSubcommands } from "./config/project.ts";

const CORE_CONFIG_SUBCOMMANDS: Record<string, CommandLoader> = {
  edit: () => import("./config/editcommand.ts").then((m) => m.default),
  lang: () => import("./config/langcommand.ts").then((m) => m.default),
  reset: () => import("./config/resetcommand.ts").then((m) => m.default),
  wipe: () => import("./config/wipecommand.ts").then((m) => m.default),
};

const CONFIG_SUBCOMMANDS: Record<string, CommandLoader> = {
  ...CORE_CONFIG_SUBCOMMANDS,
  ...projectConfigSubcommands,
};

const SUBCOMMAND_NAMES = Object.keys(CONFIG_SUBCOMMANDS).sort();

/**
 * Configuration and state-directory multitool root command.
 *
 * Merges core subcommands (`edit`, `lang`, `reset`, `wipe`) with any
 * application-specific entries exported from `./config/project.ts`, dispatching
 * them lazily via `applyCommand`. Bare `config` (or `-h`/`--help`) prints the
 * multitool overview help; any unrecognized positional fails with
 * `UNKNOWN_SUBCOMMAND`.
 */
export default class ConfigCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return CONFIG_SUBCOMMANDS;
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
