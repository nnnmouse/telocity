import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import { getLocaleInfoMap } from "../../cmap.ts";
import {
  atomicWriteFile,
  errlog,
  exitOne,
  generateHelpText,
  generateLocaleList,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";

/**
 * `telocity config lang <locale>`
 *
 * Persists a UI locale override to `STATE_DIR/locale.json` (takes effect on
 * the next launch). With no `<locale>`, prints help with the supported locales.
 */
export default class CfgLangCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["locale"] as const;
  }
  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof CfgLangCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.lang,
          Cmd.options,
          {
            LocaleList: generateLocaleList(getLocaleInfoMap()),
          },
        ),
      );
    };

    const lang = positionals[0];
    if (argValues.help || !lang) {
      showHelp();
      return 0;
    }

    if (!a.isValidLocale(lang)) {
      errlog(red(simpleTemplate(a.s.e.c.cfg.invalidLocale, { Lang: lang })));
      exitOne();
      return 1;
    }

    const localePath = path.join(a.STATE_DIR, "locale.json");
    try {
      await atomicWriteFile(
        localePath,
        JSON.stringify({ locale: lang }, null, 2),
      );
      log(
        simpleTemplate(a.s.m.c.cfg.localeSuccessfullyChanged, {
          Locale: lang,
        }),
      );
      return 0;
    } catch (err) {
      if (err instanceof Error) {
        exitOne();
        errlog(
          red(
            simpleTemplate(a.s.e.c.cfg.failedToWriteLocale, {
              ErrorMessage: err.message,
            }),
          ),
        );
        return 1;
      }
      throw err;
    }
  }
}
