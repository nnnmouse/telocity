import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  blue,
  bold,
  createError,
  formatAlignedList,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  red,
  runConcur,
  simpleTemplate,
  x,
  yellowBright,
} from "../../libs/core/index.ts";
import TcCommand from "../tccommand.ts";

/**
 * `telocity config models [model] [options]`
 *
 * Manages downloaded tokenizer files under `STATE_DIR/models`:
 * - `-l/--list`: lists currently cached files without modifying disk.
 * - `-m/--model`: deletes `<model>.json` and `<model>_config.json`.
 * - `-b/--bin`: deletes compiled `<model>.bin`.
 * - `-a/--all`: expands `-m`/`-b` to every model in `TcCommand.MODELS_TO_DOWNLOAD`.
 * Deletion requires interactive confirmation unless `-f/--force` is provided,
 * and refuses non-interactive execution without `-f`.
 */
export default class CfgModelsCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["tokenizer"] as const;
  }
  static get options() {
    return {
      list: { type: "boolean", short: "l", default: false },
      model: { type: "boolean", short: "m", default: false },
      bin: { type: "boolean", short: "b", default: false },
      all: { type: "boolean", short: "a", default: false },
      force: { type: "boolean", short: "f", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof CfgModelsCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.config.subcommandHelp.models,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    const modelsDir = path.join(a.STATE_DIR, "models");

    if (argValues.list) {
      let entries: string[] = [];
      try {
        entries = (await readdir(modelsDir)).sort((f1, f2) =>
          f1.localeCompare(f2),
        );
      } catch (err) {
        if (!isEnoentError(err)) throw err;
      }

      if (entries.length === 0) {
        log(a.s.m.c.cfg.noModelsCached);
        return 0;
      }

      log("");
      log(bold(blue(`=== ${a.s.m.c.cfg.cachedModelsHeader} ===`)));
      log("");

      const items: Array<{ key: string; description: string }> = [];
      for (const name of entries) {
        try {
          const s = await stat(path.join(modelsDir, name));
          items.push({
            key: name,
            description: `${(s.size / 1024).toFixed(1)} KB`,
          });
        } catch {
          items.push({ key: name, description: "" });
        }
      }

      log(
        formatAlignedList(items, {
          listIndentWidth: 2,
          firstColumnSeparator: " : ",
        }),
      );
      log("");
      return 0;
    }

    if (!argValues.model && !argValues.bin) {
      showHelp();
      throw createError(a.s.e.lllm.sourceRequired, {
        code: "SOURCE_REQUIRED",
      });
    }

    if (!a.isInteractive && !argValues.force) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    const targetModels: string[] = [];
    if (argValues.all) {
      targetModels.push(...Object.keys(TcCommand.MODELS_TO_DOWNLOAD));
    } else {
      const modelName = positionals[0];
      if (!modelName) {
        throw createError(
          argValues.model ? a.s.e.c.cfg.modelRequired : a.s.e.c.cfg.binRequired,
          { code: "MODEL_NAME_REQUIRED" },
        );
      }
      targetModels.push(modelName);
    }

    for (const modelName of targetModels) {
      if (!(modelName in TcCommand.MODELS_TO_DOWNLOAD)) {
        throw createError(
          simpleTemplate(a.s.e.c.tc.modelNotFoundForDownload, {
            ModelName: modelName,
          }),
        );
      }
    }

    const filesToDelete: string[] = [];
    if (argValues.model) {
      for (const modelName of targetModels) {
        filesToDelete.push(
          path.join(modelsDir, `${modelName}.json`),
          path.join(modelsDir, `${modelName}_config.json`),
        );
      }
    }
    if (argValues.bin) {
      for (const modelName of targetModels) {
        filesToDelete.push(path.join(modelsDir, `${modelName}.bin`));
      }
    }

    if (filesToDelete.length === 0) {
      throw createError(a.s.m.c.cfg.noFilesToDelete, {
        code: "NO_FILES_TO_DELETE",
      });
    }

    const deleteFiles = async () => {
      const deleteTasks = filesToDelete.map((file) => async () => {
        try {
          await unlink(file);
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
      });
      await runConcur(deleteTasks, { concurrency: 64 });
      log(yellowBright(a.s.m.c.cfg.modelFilesDeletedSuccessfully));
    };

    log(red(a.s.m.c.cfg.filesToDelete));
    log(filesToDelete.join("\n"));

    if (argValues.force) {
      await deleteFiles();
      return 0;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    try {
      const answer = (await rl.question(red(a.s.m.lcli.deletionConfirm)))
        .trim()
        .toLowerCase();
      if (answer === a.s.m.lcli.yN) {
        await deleteFiles();
      } else {
        log(red(a.s.m.lcli.deletionAborted));
      }
    } finally {
      rl.close();
    }

    return 0;
  }
}
