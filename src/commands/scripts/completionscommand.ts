import type { Command, PositionalCompletion } from "../../libs/types/index.ts";

import { getCommand, getLocaleInfoMap } from "../../cmap.ts";
import {
  config as appConfig,
  buildCompletionTree,
  createError,
  errlog,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  renderBashCompletionScript,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import TcCommand from "../tccommand.ts";

/**
 * `telocity scripts completions`
 *
 * Prints a self-contained bash completion script generated from the live
 * command registry and each command's declarative completion metadata, plus
 * preset, template, tokenizer, and locale names from the current config.
 */
export default class ScriptsCompletionsCommand implements Command {
  static get allowPositionals(): boolean {
    return false;
  }

  static get positionalCompletion(): PositionalCompletion {
    return "none";
  }

  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof ScriptsCompletionsCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.scripts.subcommandHelp.completions,
          Cmd.options,
        ),
      );
      return 0;
    }

    const commandMap = await getCommand(true);
    const presets = Object.keys(appConfig.PARAM_CONFIGS ?? {}).sort();
    const templates = Object.keys(appConfig.TEMPLATES ?? {}).sort();
    const tokenizers = Object.keys(TcCommand.MODELS_TO_DOWNLOAD).sort();
    const locales = Object.keys(getLocaleInfoMap()).sort();
    const presetOrTokenizer = Array.from(
      new Set([...presets, ...tokenizers]),
    ).sort();

    const tree = await buildCompletionTree({
      programName: a.P_NAME,
      commandMap,
      sources: {
        preset: presets,
        template: templates,
        tokenizer: tokenizers,
        presetOrTokenizer,
        locale: locales,
      },
      onLoadError: (alias, err) => {
        errlog({ level: "error" }, `Failed to load command "${alias}":`, err);
        if (err instanceof Error) {
          createError(simpleTemplate(a.s.e.c.co.coError, { Command: alias }), {
            cause: err,
            immediateExitCode: false,
          });
        } else {
          createError(a.s.e.lcli.unknownErrorOccurred, {
            cause: err,
            immediateExitCode: false,
          });
        }
      },
    });

    log(renderBashCompletionScript(tree));
    return 0;
  }
}
