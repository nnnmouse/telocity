import type { Command, PositionalCompletion } from "../../libs/types/index.ts";

import { enUS } from "../../cmap.ts";
import {
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  x,
} from "../../libs/core/index.ts";
import {
  preprocessPaginator,
  txtBookPaginator,
} from "../../libs/paginatedreader/paginatedreader.ts";

/**
 * `telocity scripts reader`
 *
 * Prints a self-contained paginated-reader HTML page to stdout: the same
 * reader shell `telocity reader` serves, with helpers inlined, but no book and
 * no server. Meant to be redirected to a `.html` file for offline `file://`
 * use; UI strings come from bundled English data independent of active locale.
 */
export default class ScriptsReaderCommand implements Command {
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
    const Cmd = this.constructor as typeof ScriptsReaderCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.scripts.subcommandHelp.reader,
          Cmd.options,
        ),
      );
      return 0;
    }

    const pageData = enUS.m.c.rd;
    const rawTemplate = await txtBookPaginator({ pageData });
    const html = preprocessPaginator(rawTemplate);
    log(html);
    return 0;
  }
}
