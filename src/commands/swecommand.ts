import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { AgentMode, ContextMode } from "../libs/agent/index.ts";
import type { Command, SweConfig } from "../libs/types/index.ts";

import {
  InteractiveSweAgent,
  LocalEnvironment,
  normalizeWindowsMsysPath,
  SwePresetController,
  TerminalAgentUI,
} from "../libs/agent/index.ts";
import {
  config as appConfig,
  createError,
  dim,
  errlog,
  exitOne,
  generateHelpText,
  isEnoentError,
  log,
  customParseArgs as parseArgs,
  readStdin,
  red,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";
import {
  getDefaultModelForCommand,
  getPresetHelpText,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveFileContent,
  stripGarbageNewLines,
  validateFiles,
} from "../libs/LLM/index.ts";

const VALID_MODES = new Set<string>(["confirm", "yolo", "human"]);
const VALID_CONTEXT_MODES = new Set<string>(["full", "truncate", "compact"]);

function parseNonNegativeInt(
  raw: string,
  errTemplate: string,
  code: string,
): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw createError(simpleTemplate(errTemplate, { Value: raw }), { code });
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw createError(simpleTemplate(errTemplate, { Value: raw }), { code });
  }
  return num;
}

function parseNonNegativeFloat(
  raw: string,
  errTemplate: string,
  code: string,
): number {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(num) || num < 0) {
    throw createError(simpleTemplate(errTemplate, { Value: raw }), { code });
  }
  return num;
}

function parsePositiveNumber(
  raw: string,
  errTemplate: string,
  code: string,
  integerOnly: boolean = false,
): number {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (
    trimmed === "" ||
    !Number.isFinite(num) ||
    num <= 0 ||
    (integerOnly && !Number.isInteger(num))
  ) {
    throw createError(simpleTemplate(errTemplate, { Value: raw }), { code });
  }
  return num;
}

function resolveIntOption(
  cliValue: string | undefined,
  configValue: number | undefined,
  fallback: number,
  errTemplate: string,
  code: string,
): number {
  if (cliValue !== undefined) {
    return parseNonNegativeInt(cliValue, errTemplate, code);
  }
  if (configValue !== undefined) {
    return parseNonNegativeInt(String(configValue), errTemplate, code);
  }
  return fallback;
}

function resolveFloatOption(
  cliValue: string | undefined,
  configValue: number | undefined,
  fallback: number,
  errTemplate: string,
  code: string,
): number {
  if (cliValue !== undefined) {
    return parseNonNegativeFloat(cliValue, errTemplate, code);
  }
  if (configValue !== undefined) {
    return parseNonNegativeFloat(String(configValue), errTemplate, code);
  }
  return fallback;
}

function resolvePositiveOption(
  cliValue: string | undefined,
  configValue: number | undefined,
  fallback: number,
  errTemplate: string,
  code: string,
  integerOnly: boolean = false,
): number {
  if (cliValue !== undefined) {
    return parsePositiveNumber(cliValue, errTemplate, code, integerOnly);
  }
  if (configValue !== undefined) {
    return parsePositiveNumber(
      String(configValue),
      errTemplate,
      code,
      integerOnly,
    );
  }
  return fallback;
}

/**
 * Runs the autonomous coding agent in a workspace. The task comes from the
 * positional (literal or file), `-i/--file` context (appended to it), or piped
 * stdin when the positional is `-` or absent; `-i` wins over stdin. With no
 * task, an interactive run prompts for one, while a non-interactive run
 * prints help and exits 1.
 *
 * Option precedence is CLI first, then `config.SWE`, then the built-in default
 * for mode, limits, context mode, and timeout; when neither supplies templates
 * or a shell, the built-in templates and auto-detected shell apply. On-disk
 * `SWE` numbers are re-parsed by the CLI validators,
 * so a bad config value fails with the CLI error code. `human` and `confirm`
 * require an interactive stdin (`INTERACTIVE_NOT_SUPPORTED` otherwise), and
 * `-y` cannot be combined with an explicit non-yolo `--mode`.
 * `truncate`/`compact` context modes need a positive effective window (CLI
 * `-K`, preset metadata, or `SWE.contextWindow`), and the preset must not
 * resolve to the legacy `completions` endpoint because the agent needs native
 * tool calling.
 *
 * Every started run saves a mini-swe-agent trajectory: `-o` or
 * `SWE.outputPath` if set, else `STATE_DIR/last_swe_run.traj.json`. A run
 * exits 0 only when it ends `Submitted` or `UserExit`; a limit, timeout,
 * repeated format error, or uncaught failure marks the process failed, and
 * the trajectory is still written. Declining the initial task prompt also
 * exits 0.
 */
export default class SweCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get defaultChunkSize() {
    return 200000;
  }
  static get defaultMode() {
    return "human" as const;
  }
  static get defaultStepLimit() {
    return 0;
  }
  static get defaultCostLimit() {
    return 3;
  }
  static get defaultTimeLimit() {
    return 0;
  }
  static get defaultTimeout() {
    return 30;
  }
  static get defaultContextMode() {
    return "full" as const;
  }
  static get helpReplacements() {
    const sweDefaults: SweConfig | undefined = appConfig.SWE;
    return {
      DefaultModel: getDefaultModelForCommand("swe"),
      DefaultMode: sweDefaults?.mode ?? this.defaultMode,
      StepLimit: String(sweDefaults?.stepLimit ?? this.defaultStepLimit),
      CostLimit: String(sweDefaults?.costLimit ?? this.defaultCostLimit),
      TimeLimit: String(
        sweDefaults?.wallTimeLimitSeconds ?? this.defaultTimeLimit,
      ),
      Timeout: String(sweDefaults?.timeout ?? this.defaultTimeout),
      ContextMode: sweDefaults?.contextMode ?? this.defaultContextMode,
    };
  }
  static get options() {
    return {
      file: { type: "string", short: "i", valueCompletion: "file" },
      outfile: { type: "string", short: "o", valueCompletion: "file" },
      model: { type: "string", short: "m" },
      params: {
        type: "string",
        short: "p",
        default: getDefaultModelForCommand("swe"),
        valueCompletion: "preset",
      },
      url: { type: "string", short: "u" },
      apikey: { type: "string", short: "k" },
      reason: { type: "boolean", short: "r" },
      effort: REASONING_EFFORT_CLI_OPTION,
      image: { type: "boolean", short: "I" },
      yolo: { type: "boolean", short: "y" },
      mode: {
        type: "string",
        short: "M",
        completions: ["human", "confirm", "yolo"] as const,
      },
      steplimit: { type: "string", short: "s" },
      costlimit: { type: "string", short: "l" },
      timelimit: { type: "string", short: "W" },
      timeout: { type: "string", short: "T" },
      cwd: { type: "string", short: "d", valueCompletion: "directory" },
      shell: { type: "string", short: "S" },
      context: {
        type: "string",
        short: "C",
        completions: ["full", "truncate", "compact"] as const,
      },
      contextwindow: { type: "string", short: "K" },
      exitimmediately: { type: "boolean", short: "e" },
      sysprompt: { type: "string", short: "Y", valueCompletion: "file" },
      prompt: { type: "string", short: "P", valueCompletion: "file" },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof SweCommand;
    const { values: argValues, positionals } = parseArgs({
      args: argv,
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    const sweHelp = () => {
      const replacements = {
        ModelParamList: getPresetHelpText(appConfig.PARAM_CONFIGS),
        ...SweCommand.helpReplacements,
      };
      const helpText = generateHelpText(
        a.s.help.commands.swe,
        Cmd.options,
        replacements,
      );
      log(helpText);
    };

    if (argValues.help) {
      sweHelp();
      return 0;
    }

    const sweConfig: SweConfig = appConfig.SWE ?? {};

    // Resolve and validate agent mode (CLI > config.SWE.mode > "human")
    let mode: AgentMode = SweCommand.defaultMode;
    if (argValues.mode !== undefined) {
      if (!VALID_MODES.has(argValues.mode)) {
        throw createError(
          simpleTemplate(a.s.e.c.swe.invalidMode, { Value: argValues.mode }),
          { code: "INVALID_AGENT_MODE" },
        );
      }
      if (argValues.yolo && argValues.mode !== "yolo") {
        throw createError(a.s.e.c.swe.conflictingMode, {
          code: "CONFLICTING_AGENT_MODE",
        });
      }
      mode = argValues.mode as AgentMode;
    } else if (argValues.yolo) {
      mode = "yolo";
    } else if (sweConfig.mode !== undefined) {
      if (!VALID_MODES.has(sweConfig.mode)) {
        throw createError(
          simpleTemplate(a.s.e.c.swe.invalidMode, { Value: sweConfig.mode }),
          { code: "INVALID_AGENT_MODE" },
        );
      }
      mode = sweConfig.mode;
    }

    const initialEffort = parseReasoningEffortArg(argValues.effort);

    // Validate limits and execution options (CLI > config.SWE > hardcoded defaults)
    const stepLimit = resolveIntOption(
      argValues.steplimit,
      sweConfig.stepLimit,
      SweCommand.defaultStepLimit,
      a.s.e.c.swe.invalidStepLimit,
      "INVALID_STEP_LIMIT",
    );
    const costLimit = resolveFloatOption(
      argValues.costlimit,
      sweConfig.costLimit,
      SweCommand.defaultCostLimit,
      a.s.e.c.swe.invalidCostLimit,
      "INVALID_COST_LIMIT",
    );
    const wallTimeLimitSeconds = resolveIntOption(
      argValues.timelimit,
      sweConfig.wallTimeLimitSeconds,
      SweCommand.defaultTimeLimit,
      a.s.e.c.swe.invalidTimeLimit,
      "INVALID_TIME_LIMIT",
    );
    const commandTimeoutSec = resolvePositiveOption(
      argValues.timeout,
      sweConfig.timeout,
      SweCommand.defaultTimeout,
      a.s.e.c.swe.invalidTimeout,
      "INVALID_COMMAND_TIMEOUT",
    );

    // Validate context strategy (CLI > config.SWE.contextMode > "full")
    const rawContextMode =
      argValues.context ??
      sweConfig.contextMode ??
      SweCommand.defaultContextMode;
    if (!VALID_CONTEXT_MODES.has(rawContextMode)) {
      throw createError(
        simpleTemplate(a.s.e.c.swe.invalidContextMode, {
          Value: rawContextMode,
        }),
        { code: "INVALID_CONTEXT_MODE" },
      );
    }
    const contextMode = rawContextMode as ContextMode;

    // Validate explicit CLI contextWindow if provided
    let cliContextWindow: number | undefined;
    if (argValues.contextwindow !== undefined) {
      cliContextWindow = parsePositiveNumber(
        argValues.contextwindow,
        a.s.e.c.swe.invalidContextWindow,
        "INVALID_CONTEXT_WINDOW",
        true,
      );
    }

    // Validate working directory / workspace root if explicitly provided
    let resolvedCwd: string | undefined;
    if (argValues.cwd) {
      resolvedCwd = path.resolve(normalizeWindowsMsysPath(argValues.cwd));
      try {
        const stats = await stat(resolvedCwd);
        if (!stats.isDirectory()) {
          throw createError(
            simpleTemplate(a.s.e.c.swe.invalidCwd, { Path: resolvedCwd }),
            { code: "INVALID_CWD" },
          );
        }
      } catch (err) {
        if (isEnoentError(err)) {
          throw createError(
            simpleTemplate(a.s.e.c.swe.invalidCwd, { Path: resolvedCwd }),
            { code: "INVALID_CWD", cause: err },
          );
        }
        throw err;
      }
    }

    const ui = new TerminalAgentUI();
    const canPrompt = ui.isInteractiveInput();

    if ((mode === "confirm" || mode === "human") && !canPrompt) {
      throw createError(a.s.e.lcli.notInteractive, {
        code: "INTERACTIVE_NOT_SUPPORTED",
      });
    }

    // Build preset controller early so preset validation, endpoint compatibility,
    // metadata.contextWindow, and --effort checks fail fast
    const controller = new SwePresetController({
      paramsKey: argValues.params,
      initialReasoningToggle: !!argValues.reason,
      initialEffort,
      cliModel: argValues.model,
      cliUrl: argValues.url,
      cliApiKey: argValues.apikey,
      cliContextWindow,
      cliImageSupport: !!argValues.image,
      defaultChunkSize: SweCommand.defaultChunkSize,
    });

    try {
      const effectiveContextWindow = controller.model.contextWindow;
      if (
        (contextMode === "truncate" || contextMode === "compact") &&
        (effectiveContextWindow === undefined || effectiveContextWindow <= 0)
      ) {
        throw createError(a.s.e.c.swe.contextWindowRequired, {
          code: "CONTEXT_WINDOW_REQUIRED",
        });
      }

      // Resolve task from positional arg, --file, stdin, or interactive prompt
      const rawPositional = positionals[1] ?? "";
      const readFromStdinPositional = rawPositional === "-";

      let fileContext = "";
      if (argValues.file) {
        const fpath = argValues.file;
        try {
          await validateFiles(fpath);
          const rawFileContent = await readFile(fpath, "utf-8");
          fileContext = stripGarbageNewLines(rawFileContent);
        } catch (err) {
          if (isEnoentError(err)) {
            throw createError(
              simpleTemplate(a.s.e.lllm.fileNotFound, { FilePath: fpath }),
              { code: "SOURCE_FILE_NOT_FOUND", cause: err },
            );
          }
          throw err;
        }
      } else if (
        readFromStdinPositional ||
        (!rawPositional && a.isInteractive && !process.stdin.isTTY)
      ) {
        fileContext = stripGarbageNewLines(await readStdin());
      }

      const positionalTask =
        rawPositional && !readFromStdinPositional
          ? await resolveFileContent(rawPositional)
          : "";

      let task =
        positionalTask && fileContext
          ? `${positionalTask.trimEnd()}\n\n${fileContext}`
          : positionalTask || fileContext;

      if (!task.trim() && !canPrompt) {
        exitOne();
        sweHelp();
        errlog(red(a.s.e.lllm.promptMissing));
        return 1;
      }

      const customSystemTemplate = argValues.sysprompt
        ? await resolveFileContent(argValues.sysprompt)
        : sweConfig.systemTemplate
          ? await resolveFileContent(sweConfig.systemTemplate)
          : undefined;
      const customInstanceTemplate = argValues.prompt
        ? await resolveFileContent(argValues.prompt)
        : sweConfig.instanceTemplate
          ? await resolveFileContent(sweConfig.instanceTemplate)
          : undefined;

      const extraInstructionParts: string[] = [];
      if (sweConfig.extraInstructions?.trim()) {
        extraInstructionParts.push(
          await resolveFileContent(sweConfig.extraInstructions),
        );
      }
      const platformKey =
        process.platform === "win32" ||
        process.platform === "linux" ||
        process.platform === "darwin"
          ? process.platform
          : undefined;
      const rawPlatformInstructions = platformKey
        ? sweConfig.platformInstructions?.[platformKey]
        : undefined;
      if (rawPlatformInstructions?.trim()) {
        extraInstructionParts.push(
          await resolveFileContent(rawPlatformInstructions),
        );
      }
      const extraInstructions =
        extraInstructionParts.length > 0
          ? extraInstructionParts.join("\n\n")
          : undefined;

      const env = new LocalEnvironment({
        cwd: resolvedCwd,
        timeoutSec: commandTimeoutSec,
        shell: argValues.shell ?? sweConfig.shell,
      });
      controller.model.setShellKind(env.shellKind);
      controller.model.setDefaultTimeoutSec(commandTimeoutSec);

      const outputPath =
        argValues.outfile ??
        (sweConfig.outputPath && sweConfig.outputPath.trim() !== ""
          ? sweConfig.outputPath
          : path.join(a.STATE_DIR, "last_swe_run.traj.json"));

      const configConfirmExit = sweConfig.confirmExit ?? true;
      const confirmExit =
        !argValues.exitimmediately && configConfirmExit && canPrompt;

      const agent = new InteractiveSweAgent(controller.model, env, {
        ui,
        runtimeController: controller,
        mode,
        confirmExit,
        stepLimit,
        costLimit,
        wallTimeLimitSeconds,
        maxConsecutiveFormatErrors: sweConfig.maxConsecutiveFormatErrors ?? 3,
        outputPath,
        contextMode,
        // The agent captures `options.contextWindow ?? model.contextWindow` at
        // construction, so a preset/SWE window is pinned for this run; only an
        // absent window lets selection fall back to the model's live value.
        contextWindow: cliContextWindow,
        contextThreshold: sweConfig.contextThreshold,
        contextKeepRatio: sweConfig.contextKeepRatio,
        systemTemplate: customSystemTemplate,
        instanceTemplate: customInstanceTemplate,
        extraInstructions,
      });

      if (!task.trim() && canPrompt) {
        const prompted = await agent.promptForTask();
        if (prompted === null) {
          log(dim(a.s.m.c.swe.exitedByUser));
          return 0;
        }
        task = prompted;
      }

      const result = await agent.run(task);

      log(
        dim(
          simpleTemplate(a.s.m.c.swe.runSummary, {
            Status: result.exitStatus || "Unknown",
            Steps: result.steps,
            Cost: result.cost.toFixed(4),
            Tokens: result.totalTokens,
          }),
        ),
      );

      if (result.outputPath) {
        log(
          simpleTemplate(a.s.m.c.swe.savedTrajectory, {
            OutputPath: path.resolve(result.outputPath),
          }),
        );
      }

      if (
        result.exitStatus !== "Submitted" &&
        result.exitStatus !== "UserExit"
      ) {
        exitOne();
        return 1;
      }

      return 0;
    } finally {
      await controller.shutdown();
    }
  }
}
