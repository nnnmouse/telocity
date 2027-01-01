import { randomBytes } from "node:crypto";
import { createWriteStream, constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { Command } from "../libs/types/index.ts";

import {
  config as appConfig,
  createError,
  errlog,
  exitOne,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  readStdin,
  red,
  runConcur,
  simpleTemplate,
  x,
  yellow,
} from "../libs/core/index.ts";
import {
  computeTokenStats,
  extractJsonlTokenUnits,
  extractPlaintextTokenUnits,
  isJsonl,
  parsePositiveChunkSize,
  resolveTcChunkSize,
  type TokenUnit,
  type TokenUnitKind,
  validateFiles,
} from "../libs/LLM/index.ts";
import {
  countTokensInParallel,
  shutdownTokenCounter,
} from "../libs/vendoring/index.ts";

/**
 * Reports exact token counts per unit: total, average, median, and the 2x-3x
 * / >=3x median bands. The tokenizer is resolved from `-p`: an exact
 * `MODELS_TO_DOWNLOAD` key wins, otherwise the first case-insensitive
 * substring match wins (a preset named after a model family), and the
 * resolved name is what gets downloaded into `STATE_DIR/models` when missing.
 * `rm` imports the same catalog, so adding an entry here also makes it
 * removable.
 *
 * Piped stdin wins over the positional file; otherwise a source positional is
 * required. Unless `-r/--raw` forces plaintext, `isJsonl` sniffs only the
 * first non-empty line for `custom_id`/`response`/`error`/`body`; a hit
 * selects batch units (one per successful result, reasoning included, or per
 * request body prompt) and a valid `-c` is ignored with a warning. Plaintext
 * units are `chunkSize`-line segments, so counts are per chunk and not per
 * physical line.
 *
 * A missing tokenizer downloads `tokenizer.json` and `tokenizer_config.json`
 * under one 5-minute shared abort into temp files renamed on success, then
 * `shutdownTokenCounter` runs in `finally` so the process can exit.
 */
export default class TcCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get options() {
    return {
      params: {
        type: "string",
        short: "p",
        default: appConfig.DEFAULT_MODEL,
        valueCompletion: "presetOrTokenizer",
      },
      chunksize: { type: "string", short: "c" },
      raw: { type: "boolean", short: "r", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  static get MODELS_TO_DOWNLOAD(): Readonly<{
    readonly [key: string]: readonly string[];
  }> {
    return {
      qwen: [
        "https://huggingface.co/Qwen/Qwen4-35B-A3B/resolve/main/tokenizer-compat/tokenizer.json",
        "https://huggingface.co/Qwen/Qwen4-35B-A3B/resolve/main/tokenizer-compat/tokenizer_config.json",
      ],
      index: [
        "https://huggingface.co/IndexTeam/Index-Translate-9B/resolve/main/tokenizer.json",
        "https://huggingface.co/IndexTeam/Index-Translate-9B/resolve/main/tokenizer_config.json",
      ],
      deepseek: [
        "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/resolve/main/tokenizer.json",
        "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/resolve/main/tokenizer_config.json",
      ],
    } as const;
  }

  protected static get availableModels() {
    return Object.keys(TcCommand.MODELS_TO_DOWNLOAD).join(", ");
  }

  protected async handleModelDownload(modelName: string): Promise<void> {
    const { a } = x;
    const modelUrls =
      TcCommand.MODELS_TO_DOWNLOAD[
        modelName as keyof typeof TcCommand.MODELS_TO_DOWNLOAD
      ];

    if (!modelUrls) {
      throw createError(
        simpleTemplate(a.s.e.c.tc.modelNotFoundForDownload, {
          ModelName: modelName,
        }) +
          `\n${simpleTemplate(a.s.m.c.tc.availableModelsForDownload, {
            AvailableModels: TcCommand.availableModels,
          })}`,
      );
    }

    const baseDir = path.join(a.STATE_DIR, "models");
    const [modelUrl, configUrl] = modelUrls;
    const modelDestPath = path.join(baseDir, `${modelName}.json`);
    const configDestPath = path.join(baseDir, `${modelName}_config.json`);

    try {
      await access(modelDestPath, fsConstants.F_OK);
      await access(configDestPath, fsConstants.F_OK);
      return;
    } catch {
      /* ignore */
    }

    log(
      simpleTemplate(a.s.m.c.tc.downloadingModelFiles, {
        ModelName: modelName,
      }),
    );

    try {
      await mkdir(baseDir, { recursive: true });

      log(
        simpleTemplate(a.s.m.c.tc.writingFilesTo, {
          StateDir: baseDir,
        }),
      );

      const HARD_TIMEOUT = 5 * 60 * 1000;
      const sharedController = new AbortController();

      const timeoutId = setTimeout(
        () => sharedController.abort(),
        HARD_TIMEOUT,
      );
      timeoutId.unref();

      const downloadAndSave = async (
        url: string,
        destPath: string,
        signal: AbortSignal,
      ) => {
        const randomSuffix = randomBytes(4).toString("hex");
        const tmpPath = `${destPath}.${randomSuffix}.tmp`;

        try {
          const res = await fetch(url, { signal });

          if (!res.ok) {
            if (res.body) {
              await res.body.cancel().catch(() => {});
            }
            throw createError(
              simpleTemplate(a.s.e.c.tc.failedToDownload, {
                ModelUrl: url,
                Status: res.status,
                StatusText: res.statusText,
              }),
            );
          }
          if (!res.body) {
            throw createError(a.s.e.lllm.responseNull, {
              code: "NULL_RESPONSE_BODY",
            });
          }

          await pipeline(
            Readable.fromWeb(
              res.body as import("stream/web").ReadableStream<Uint8Array>,
            ),
            createWriteStream(tmpPath),
          );

          await rename(tmpPath, destPath);
        } catch (err) {
          try {
            await unlink(tmpPath);
          } catch {
            /* ignore */
          }
          throw err;
        }
      };

      try {
        await runConcur(
          [
            () =>
              downloadAndSave(
                modelUrl!,
                modelDestPath,
                sharedController.signal,
              ),
            () =>
              downloadAndSave(
                configUrl!,
                configDestPath,
                sharedController.signal,
              ),
          ],
          { concurrency: 2 },
        );
      } catch (err) {
        sharedController.abort();
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }

      log(
        simpleTemplate(a.s.m.c.tc.downloadSuccess, {
          ModelName: modelName,
        }),
      );
      log(`- ${modelDestPath}`);
      log(`- ${configDestPath}`);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw createError(a.s.e.lllm.hardTimeOut);
      } else if (err instanceof Error) {
        throw createError(
          simpleTemplate(a.s.e.c.tc.modelDownloadError, {
            ErrorMessage: err.message,
          }),
        );
      }
      throw err;
    }
  }

  protected async countTok(
    extractedMetas: TokenUnit[],
    model: string,
    kind: TokenUnitKind,
  ) {
    const { a } = x;

    const inputs = extractedMetas.map((meta) => ({
      text: meta.text,
      options: { add_special_tokens: true },
    }));

    const counts = await countTokensInParallel(model, inputs);
    const stats = computeTokenStats(extractedMetas, counts);
    const isChunkMode = kind === "plaintext";

    log(`${model}:`);
    log(`${a.s.m.c.tc.tc}`, yellow(stats.totalTokens.toString()));
    log(
      `${isChunkMode ? a.s.m.c.tc.chunkAvgTc : a.s.m.c.tc.avgTc}`,
      yellow(stats.averageTokens.toFixed(2)),
    );
    log(
      `${isChunkMode ? a.s.m.c.tc.chunkMedianTc : a.s.m.c.tc.medianTc}`,
      yellow(stats.medianTokens.toFixed(2)),
    );

    const anomalyRowTemplate = isChunkMode
      ? a.s.m.c.tc.chunkAnomalyRow
      : a.s.m.c.tc.anomalyRow;

    if (stats.doubleToTripleAnomalies.length > 0) {
      log(
        "\n" +
          (isChunkMode
            ? a.s.m.c.tc.chunkDoubleToTripleHeader
            : a.s.m.c.tc.doubleToTripleHeader),
      );
      for (const item of stats.doubleToTripleAnomalies) {
        log(
          simpleTemplate(anomalyRowTemplate, {
            Line: item.lineNumber,
            CustomId: yellow(`[${item.customId}]`),
            Tokens: yellow(item.tokens.toString()),
          }),
        );
      }
    }

    if (stats.aboveTripleAnomalies.length > 0) {
      log(
        "\n" +
          (isChunkMode
            ? a.s.m.c.tc.chunkAboveTripleHeader
            : a.s.m.c.tc.aboveTripleHeader),
      );
      for (const item of stats.aboveTripleAnomalies) {
        log(
          simpleTemplate(anomalyRowTemplate, {
            Line: item.lineNumber,
            CustomId: yellow(`[${item.customId}]`),
            Tokens: yellow(item.tokens.toString()),
          }),
        );
      }
    }
  }

  async execute(argv: string[]): Promise<number> {
    try {
      const { a } = x;
      const Cmd = this.constructor as typeof TcCommand;

      const { values: argValues, positionals } = parseArgs({
        args: argv,
        allowPositionals: Cmd.allowPositionals,
        strict: true,
        options: Cmd.options,
      });

      const tcHelp = () => {
        const helpText = generateHelpText(
          a.s.help.commands.tokens,
          Cmd.options,
          {
            TokenParamList: TcCommand.availableModels,
            DefaultModel: appConfig.DEFAULT_MODEL,
          },
        );
        log(helpText);
      };

      if (argValues.help) {
        tcHelp();
        return 0;
      }

      if (
        argValues.chunksize !== undefined &&
        parsePositiveChunkSize(argValues.chunksize) === null
      ) {
        throw createError(
          simpleTemplate(a.s.e.c.tc.invalidChunkSize, {
            ChunkSize: argValues.chunksize,
          }),
          { code: "INVALID_CHUNK_SIZE" },
        );
      }

      let rawInputText: string;

      if (a.isInteractive && !process.stdin.isTTY) {
        rawInputText = await readStdin();
      } else {
        if (!positionals[1]) {
          exitOne();
          tcHelp();
          throw createError(a.s.e.lllm.sourceRequired, {
            code: "SOURCE_REQUIRED",
          });
        }

        const sourcePath = positionals[1];
        await validateFiles(sourcePath);

        rawInputText = await readFile(sourcePath, "utf-8");
      }

      const detectedJsonl = !argValues.raw && isJsonl(rawInputText);
      let kind: TokenUnitKind;
      let extractedMetas: TokenUnit[];

      if (detectedJsonl) {
        kind = "jsonl";
        if (argValues.chunksize !== undefined) {
          log(yellow(a.s.m.c.tc.chunkSizeIgnoredForJsonl));
        }
        extractedMetas = extractJsonlTokenUnits(rawInputText);
      } else {
        kind = "plaintext";
        const resolvedChunkSize = resolveTcChunkSize(
          argValues.chunksize,
          argValues.params,
        );
        extractedMetas = extractPlaintextTokenUnits(
          rawInputText,
          resolvedChunkSize,
        );
      }

      if (extractedMetas.length === 0) {
        exitOne();
        throw createError(a.s.e.lllm.emptyFile, {
          code: "EMPTY_FILE",
        });
      }

      const presetName = argValues.params;
      let resolvedTokenizer = presetName;

      if (!(resolvedTokenizer in TcCommand.MODELS_TO_DOWNLOAD)) {
        const lowerPreset = presetName.toLowerCase();
        const fallback = Object.keys(TcCommand.MODELS_TO_DOWNLOAD).find((t) =>
          lowerPreset.includes(t.toLowerCase()),
        );

        if (fallback) {
          resolvedTokenizer = fallback;
        } else {
          exitOne();
          tcHelp();
          errlog(
            red(
              simpleTemplate(a.s.e.c.tc.tokenizerDoesNotExist, {
                PresetName: presetName,
              }),
            ),
          );
          return 1;
        }
      }

      await this.handleModelDownload(resolvedTokenizer);
      await this.countTok(extractedMetas, resolvedTokenizer, kind);

      return 0;
    } finally {
      shutdownTokenCounter();
    }
  }
}
