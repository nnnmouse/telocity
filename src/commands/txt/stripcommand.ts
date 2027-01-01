import { readFile, writeFile } from "node:fs/promises";

import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  createError,
  errlog,
  exitOne,
  generateHelpText,
  isEexistError,
  log,
  customParseArgs as parseArgs,
  readStdin,
  red,
  simpleTemplate,
  x,
} from "../../libs/core/index.ts";
import {
  getSupportedCommentLanguages,
  getThinkTags,
  resolveCommentLanguage,
  stripCommentsWithInfo,
  stripGarbageNewLines,
  stripMarkdownFormatting,
  validateFiles,
} from "../../libs/LLM/index.ts";

/**
 * `telocity txt strip [source|-] [target] [options]`
 *
 * Runs a fixed cleanup pipeline over one text: delimiter extract/delete,
 * code comment stripping, markdown unformatting, and newline normalization.
 */
export default class TxtStripCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file", "file"] as const;
  }
  static get options() {
    return {
      startdelimiter: { type: "string", short: "s" },
      enddelimiter: { type: "string", short: "e" },
      params: { type: "string", short: "p", valueCompletion: "preset" },
      extracttag: { type: "boolean", short: "x" },
      compress: { type: "boolean", short: "c", default: false },
      brainrot: { type: "boolean", short: "b", default: false },
      unformat: { type: "boolean", short: "u", default: false },
      stripcomments: { type: "boolean", short: "C", default: false },
      lang: {
        type: "string",
        short: "l",
        completions: getSupportedCommentLanguages(),
      },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof TxtStripCommand;
    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });
    let { startdelimiter, enddelimiter } = argValues;

    const showHelp = () => {
      log(
        generateHelpText(
          a.s.help.commands.txt.subcommandHelp.strip,
          Cmd.options,
          {
            ReasoningTagParamList: getThinkTags(appConfig.PARAM_CONFIGS),
          },
        ),
      );
    };

    if (argValues.help) {
      showHelp();
      return 0;
    }

    if (argValues.params) {
      const paramsKey = argValues.params;
      const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];

      if (!modelConfig) {
        throw createError(
          simpleTemplate(a.s.e.lllm.undefinedParam, {
            ParamKey: paramsKey,
          }),
          { code: "UNDEFINED_PARAM" },
        );
      }

      startdelimiter ??= modelConfig.metadata?.stripTags?.start;
      enddelimiter ??= modelConfig.metadata?.stripTags?.end;
    }

    let sourcePath = "-";
    let targetPath = "";

    if (positionals[1]) {
      sourcePath = positionals[0]!;
      targetPath = positionals[1]!;
    } else if (positionals[0]) {
      if (!process.stdin.isTTY) {
        targetPath = positionals[0]!;
      } else {
        sourcePath = positionals[0]!;
      }
    } else if (process.stdin.isTTY) {
      exitOne();
      showHelp();
      errlog(red(a.s.e.lllm.sourceTargetRequired));
      return 1;
    }

    await validateFiles(sourcePath, targetPath);
    if (
      (startdelimiter && !enddelimiter) ||
      (!startdelimiter && enddelimiter)
    ) {
      exitOne();
      showHelp();
      errlog(red(a.s.e.c.st.delimiterPairRequired));
      return 1;
    }

    let explicitCommentLang: string | undefined;
    if (argValues.lang !== undefined) {
      const resolved = resolveCommentLanguage({ language: argValues.lang });
      if (!resolved) {
        throw createError(
          simpleTemplate(a.s.e.c.st.unsupportedCommentLanguage, {
            Language: argValues.lang,
            Supported: getSupportedCommentLanguages().join(", "),
          }),
          { code: "UNSUPPORTED_COMMENT_LANGUAGE" },
        );
      }
      explicitCommentLang = resolved;
    }

    let text = "";
    if (sourcePath === "-") {
      if (!process.stdin.isTTY) {
        text = await readStdin();
      }
    } else {
      text = await readFile(sourcePath, "utf-8");
    }

    const finalMessage = [];
    if (startdelimiter && enddelimiter) {
      const action = argValues.extracttag ? "extract" : "delete";
      const extractorRegex = new RegExp(
        `${RegExp.escape(startdelimiter)}(.*?)${RegExp.escape(enddelimiter)}`,
        "gs",
      );

      switch (action) {
        case "extract": {
          const matches = text.matchAll(extractorRegex);
          const extractedContents = [];
          for (const match of matches) {
            if (match[1]) {
              extractedContents.push(match[1].trim());
            }
          }
          text = extractedContents.join("\n\n");
          finalMessage.push(a.s.m.c.st.blockExtracted);
          break;
        }
        case "delete":
          text = text.replace(extractorRegex, "");
          finalMessage.push(a.s.m.c.st.blockDeleted);
          break;
      }
    }

    if (argValues.stripcomments) {
      const result = stripCommentsWithInfo(text, {
        language: explicitCommentLang,
        filePath: sourcePath !== "-" ? sourcePath : undefined,
      });
      if (result.language) {
        text = result.text;
        finalMessage.push(
          simpleTemplate(a.s.m.c.st.commentsStripped, {
            Language: result.language,
          }),
        );
      } else {
        finalMessage.push(a.s.m.c.st.commentsSkippedUnknownLanguage);
      }
    }

    if (argValues.unformat) {
      text = stripMarkdownFormatting(text);
      finalMessage.push(a.s.m.c.st.unformatted);
    }

    text = stripGarbageNewLines(text, {
      stripEmpty: argValues.compress,
      markdownBrainRot: argValues.brainrot,
    });

    try {
      if (targetPath) {
        await writeFile(targetPath, text, { flag: "wx" });
      } else {
        process.stdout.write(text + "\n");
      }
    } catch (err) {
      if (isEexistError(err)) {
        throw createError(
          simpleTemplate(a.s.e.lllm.targetFileExists, {
            TargetPath: targetPath,
          }),
          { code: "TARGET_EXISTS" },
        );
      }
      throw err;
    }

    if (targetPath) {
      if (argValues.compress) {
        finalMessage.push(a.s.m.c.st.compressed);
      }
      finalMessage.push(a.s.m.c.st.newlinesNormalized);
      log(finalMessage.join("\n"));
    } else {
      if (argValues.compress) {
        finalMessage.push(a.s.m.c.st.compressed);
      }
      finalMessage.push(a.s.m.c.st.newlinesNormalized);
      process.stderr.write(finalMessage.join("\n") + "\n");
    }
    return 0;
  }
}
