import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  errlog,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  tryLaunch,
  x,
  yellowBright,
} from "../../libs/core/index.ts";

/**
 * `telocity config edit`
 *
 * Prints the path to `STATE_DIR/config.json` and opens it in `$EDITOR` or the
 * first available editor from the built-in candidate list.
 */
export default class CfgEditCommand implements Command {
  static get allowPositionals() {
    return false;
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
    const Cmd = this.constructor as typeof CfgEditCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.edit,
          Cmd.options,
        ),
      );
      return 0;
    }

    const cfgPath = path.join(a.STATE_DIR, "config.json");
    log(cfgPath);

    const defaultEditors = [
      ...(process.env?.["EDITOR"] ? [process.env["EDITOR"]] : []),
      "code",
      "code-insiders",
      "codium",
      "edit",
      "msedit",
      "sensible-editor",
      "zed",
      "subl",
      "notepad",
      "gedit",
      "kate",
      "kwrite",
      "mousepad",
      "leafpad",
      "micro",
      "nano",
      "nvim",
      "vim",
      "emacs",
      "vis",
      "vi",
    ];

    for (const candidate of defaultEditors) {
      if (await tryLaunch(candidate, cfgPath)) {
        return 0;
      }
    }

    errlog({ level: "warn" }, yellowBright(a.s.e.c.cfg.editorNotFound));
    exitOne();
    return 1;
  }
}
