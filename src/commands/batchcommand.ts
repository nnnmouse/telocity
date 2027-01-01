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
  "export",
  "merge",
  "prompt",
  "retry",
  "run",
  "status",
  "translate",
] as const;

/**
 * Unified JSONL batch workflow multitool (`translate`, `prompt`, `run`,
 * `retry`, `status`, `merge`, `export`).
 */
export default class BatchCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get subcommands() {
    return {
      export: () => import("./batch/exportcommand.ts").then((m) => m.default),
      merge: () => import("./batch/mergecommand.ts").then((m) => m.default),
      prompt: () => import("./batch/promptcommand.ts").then((m) => m.default),
      retry: () => import("./batch/retrycommand.ts").then((m) => m.default),
      run: () => import("./batch/runcommand.ts").then((m) => m.default),
      status: () => import("./batch/statuscommand.ts").then((m) => m.default),
      translate: () =>
        import("./batch/translatecommand.ts").then((m) => m.default),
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
    const Cmd = this.constructor as typeof BatchCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help || positionals.length === 0) {
      log(generateHelpText(a.s.help.commands.batch, Cmd.options));
      return 0;
    }

    throw createError(
      simpleTemplate(a.s.e.lcli.unknownSubcommand, {
        Command: "batch",
        Subcommand: positionals[0]!,
        Available: SUBCOMMAND_NAMES.join(", "),
      }),
      { code: "UNKNOWN_SUBCOMMAND" },
    );
  }
}
