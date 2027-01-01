import type { Command, CommandConstructor } from "../libs/types/index.ts";

import { getCommand } from "../cmap.ts";
import {
  errlog,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

/**
 * Prints the generic command list (`telocity help` or bare `telocity`) or
 * resolves `telocity help <command> [subcommand...]` and delegates `--help`
 * to that target command.
 *
 * Bare invocations (`telocity`, `telocity --help`, `telocity -h`) reach this
 * class via `_default`, where `argv[0]` is not `"help"`; those always render
 * the generic help screen. Explicit `telocity help <path...>` walks the same
 * `getCommand` / `static subcommands` chain as `applyCommand`.
 */
export default class HelpCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof HelpCommand;

    if (argv[0] !== "help") {
      log(generateHelpText(a.s.help.generic));
      return 0;
    }

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.generic));
      return 0;
    }

    const rootAlias = positionals[0]!;
    const InitialCommand = await getCommand(rootAlias);
    if (!InitialCommand) {
      exitOne();
      errlog(
        red(
          simpleTemplate(a.s.e.lcli.commandNotImplemented, {
            CommandAlias: rootAlias,
          }),
        ),
      );
      return 1;
    }

    let ActiveCommand: CommandConstructor = InitialCommand;
    let activeAlias = rootAlias;

    for (let i = 1; i < positionals.length; i++) {
      const sub = positionals[i]!;
      if (
        !ActiveCommand.subcommands ||
        !Object.hasOwn(ActiveCommand.subcommands, sub)
      ) {
        exitOne();
        errlog(
          red(
            simpleTemplate(a.s.e.lcli.commandNotImplemented, {
              CommandAlias: positionals.slice(0, i + 1).join(" "),
            }),
          ),
        );
        return 1;
      }
      const loader = ActiveCommand.subcommands[sub]!;
      ActiveCommand = await loader();
      activeAlias = sub;
    }

    if (ActiveCommand === HelpCommand) {
      log(generateHelpText(a.s.help.generic));
      return 0;
    }

    if (!Object.hasOwn(ActiveCommand.options ?? {}, "help")) {
      exitOne();
      errlog(
        red(
          simpleTemplate(a.s.e.lcli.commandNotImplemented, {
            CommandAlias: positionals.join(" "),
          }),
        ),
      );
      return 1;
    }

    const instance = new ActiveCommand();
    const code = await instance.execute([activeAlias, "--help"]);
    return code ?? 0;
  }
}
