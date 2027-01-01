import { stat, unlink } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  createError,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  red,
  runConcur,
  x,
  yellowBright,
} from "../../libs/core/index.ts";

/**
 * `telocity config reset [-f/--force]`
 *
 * Deletes `STATE_DIR/config.json` and, when present, `STATE_DIR/locale.json`
 * so defaults regenerate on the next run. Prompts interactively unless
 * `-f/--force` is provided, and refuses non-interactive runs without `-f`.
 */
export default class CfgResetCommand implements Command {
  static get allowPositionals() {
    return false;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
      force: { type: "boolean", short: "f", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof CfgResetCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.reset,
          Cmd.options,
        ),
      );
      return 0;
    }

    if (!a.isInteractive && !argValues.force) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    const cfgPath = path.join(a.STATE_DIR, "config.json");
    const localePath = path.join(a.STATE_DIR, "locale.json");

    let localeFileFound = false;
    try {
      await stat(localePath);
      localeFileFound = true;
    } catch {
      /* ignore */
    }

    const performDelete = async () => {
      const safeDelete = async (p: string) => {
        try {
          await unlink(p);
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
      };

      const deleteTasks = [() => safeDelete(cfgPath)];
      if (localeFileFound) {
        deleteTasks.push(() => safeDelete(localePath));
      }

      await runConcur(deleteTasks);
      log(yellowBright(a.s.m.c.cfg.cfgDeletedSuccessfully));
    };

    if (argValues.force) {
      await performDelete();
      return 0;
    }

    log(red(cfgPath));
    if (localeFileFound) {
      log(red(localePath));
    }

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    try {
      const answer = await rl.question(a.s.m.lcli.deletionConfirm);
      if (answer.trim().toLowerCase() === a.s.m.lcli.yN) {
        await performDelete();
      } else {
        log(a.s.m.lcli.deletionAborted);
      }
    } finally {
      rl.close();
    }

    return 0;
  }
}
