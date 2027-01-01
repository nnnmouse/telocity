import readline from "node:readline/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  executeWipeFlow,
  WIPE_CONFIRMATION_PHRASE,
} from "../../libs/cfg/index.ts";
import {
  bold,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
  yellowBright,
} from "../../libs/core/index.ts";

/**
 * `telocity config wipe`
 *
 * Interactive-only destructive command that deletes all files and
 * subdirectories inside `STATE_DIR` while keeping `STATE_DIR` itself intact.
 * Intentionally provides NO `--force` flag and NO positional confirmation so
 * it cannot be executed programmatically; the user must type the exact phrase
 * `I_KNOW_WHAT_I_AM_DOING` on a real interactive TTY.
 */
export default class CfgWipeCommand implements Command {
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
    const Cmd = this.constructor as typeof CfgWipeCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.wipe,
          Cmd.options,
          { Phrase: WIPE_CONFIRMATION_PHRASE },
        ),
      );
      return 0;
    }

    const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

    const result = await executeWipeFlow({
      stateDir: a.STATE_DIR,
      expectedBasename: a.P_NAME,
      isInteractive: a.isInteractive,
      isTty,
      homeDir: a.HOME_DIR,
      prompt: async (entries, resolvedStateDir) => {
        log("");
        log(
          bold(
            red(
              simpleTemplate(a.s.m.c.cfg.wipeWarningHeader, {
                StateDir: resolvedStateDir,
              }),
            ),
          ),
        );
        for (const entry of entries) {
          log(red(`  - ${entry}`));
        }
        log("");

        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          return await rl.question(
            red(
              simpleTemplate(a.s.m.c.cfg.wipeConfirmPrompt, {
                Phrase: WIPE_CONFIRMATION_PHRASE,
              }),
            ),
          );
        } finally {
          rl.close();
        }
      },
    });

    if (result.status === "empty") {
      log(a.s.m.c.cfg.wipeAlreadyEmpty);
      return 0;
    }

    if (result.status === "aborted") {
      log(a.s.m.lcli.deletionAborted);
      return 0;
    }

    log(
      yellowBright(
        simpleTemplate(a.s.m.c.cfg.wipeSuccess, {
          Count: String(result.deletedCount),
          StateDir: result.stateDir,
        }),
      ),
    );
    return 0;
  }
}
