import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "../../libs/types/index.ts";

import {
  atomicWriteFile,
  blue,
  createError,
  errlog,
  exitOne,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import { validateFiles } from "../../libs/LLM/index.ts";
import {
  flattenJsonLeaves,
  readJsonFile,
  unflattenJsonLeaves,
  type JsonLeaf,
} from "./common.ts";

/**
 * `telocity json split <source.json> <output_dir> [-s/--size <KB>]`
 *
 * Partitions a hierarchical JSON file into `<base>_part<N><ext>` files inside
 * `<output_dir>` while preserving object paths. Flattened leaves are packed by
 * serialized byte size (default 20 KB) without splitting an individual leaf.
 */
export default class JsonSplitSubCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get positionalCompletions() {
    return ["file", "directory"] as const;
  }
  static get options() {
    return {
      size: { type: "string", short: "s" },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof JsonSplitSubCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const displayHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.json.subcommandHelp.split,
          Cmd.options,
        ),
      );
    };

    if (argValues.help) {
      displayHelp();
      return 0;
    }

    if (!positionals[0] || !positionals[1]) {
      exitOne();
      displayHelp();
      errlog(red(a.s.e.lllm.sourceTargetRequired));
      return 1;
    }

    const sourcePath = path.resolve(process.cwd(), positionals[0]);
    const outputDir = path.resolve(process.cwd(), positionals[1]);

    await validateFiles(sourcePath);

    try {
      await stat(outputDir);
    } catch (err) {
      if (isEnoentError(err)) {
        await mkdir(outputDir, { recursive: true });
      } else {
        throw err;
      }
    }

    const sizeKb = argValues.size ? parseInt(argValues.size, 10) : 20;
    if (isNaN(sizeKb) || sizeKb <= 0) {
      throw createError(
        simpleTemplate(a.s.e.c.jd.invalidSplitSize, {
          Size: argValues.size || "",
        }),
        { code: "INVALID_SPLIT_SIZE" },
      );
    }

    const maxBytes = sizeKb * 1024;
    const fileData = await readJsonFile(sourcePath);
    const leaves = flattenJsonLeaves(fileData);

    if (leaves.length === 0) {
      throw createError(a.s.e.c.jd.emptyJson, {
        code: "EMPTY_JSON",
      });
    }

    const partitions: JsonLeaf[][] = [[]];
    let currentPartition = partitions[0]!;

    for (const leaf of leaves) {
      const testPartition = [...currentPartition, leaf];
      const testJsonStr = a.stringifyReadable(
        unflattenJsonLeaves(testPartition),
      );
      const sizeBytes = Buffer.byteLength(testJsonStr, "utf8");

      if (sizeBytes > maxBytes && currentPartition.length > 0) {
        currentPartition = [leaf];
        partitions.push(currentPartition);
      } else {
        currentPartition.push(leaf);
      }
    }

    const sourceExt = path.extname(sourcePath);
    const sourceBaseName = path.basename(sourcePath, sourceExt);

    for (let i = 0; i < partitions.length; i++) {
      const partObj = unflattenJsonLeaves(partitions[i]!);
      const partFileName = `${sourceBaseName}_part${i + 1}${sourceExt}`;
      const partFilePath = path.join(outputDir, partFileName);

      await atomicWriteFile(partFilePath, a.stringifyReadable(partObj));
      log(
        simpleTemplate(a.s.m.c.jd.partCreated, {
          PartNumber: i + 1,
          PartPath: partFilePath,
        }),
      );
    }

    log(
      blue(
        simpleTemplate(a.s.m.c.jd.splitSuccess, {
          Count: partitions.length,
        }),
      ),
    );
    return 0;
  }
}
