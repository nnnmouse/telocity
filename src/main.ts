import type { AppState, CommandConstructor } from "./libs/types/index.ts";

import { getCommand } from "./cmap.ts";
import {
  AppStateSingleton,
  configInit,
  errlog,
  exitOne,
  log,
  red,
  simpleTemplate,
} from "./libs/core/index.ts";
import { destroyFallbackGlobalContext } from "./libs/LLM/LLMNetwork.ts";

/**
 * Loads and runs one command by alias. `_default` is the sentinel for a bare
 * invocation and is rewritten to `help`. An unknown alias is reported, marked
 * with `exitOne()`, and returns 1. Otherwise the command's own return value is
 * forwarded: a command that reports failure without throwing now fails the
 * process too. Errors thrown by the command propagate to `main`.
 *
 * Commands declaring `static subcommands` resolve nested subcommands lazily
 * when the token immediately following the command matches a registered key.
 */
export async function applyCommand(
  commandAlias: string,
  argv: string[],
): Promise<number> {
  const appState = AppStateSingleton.getInstance();
  if (commandAlias === "_default") commandAlias = "help";

  const InitialCommand = await getCommand(commandAlias);
  if (!InitialCommand) {
    exitOne();
    errlog(
      red(
        simpleTemplate(appState.s.e.lcli.commandNotImplemented, {
          CommandAlias: commandAlias,
        }),
      ),
    );
    return 1;
  }

  let ActiveCommand: CommandConstructor = InitialCommand;
  let currentArgs = argv;
  let cmdIndex = currentArgs.indexOf(commandAlias);
  while (ActiveCommand.subcommands && cmdIndex !== -1) {
    const nextToken = currentArgs[cmdIndex + 1];
    if (!nextToken || nextToken.startsWith("-")) break;
    if (!Object.hasOwn(ActiveCommand.subcommands, nextToken)) break;
    const subLoader = ActiveCommand.subcommands[nextToken];
    if (!subLoader) break;
    ActiveCommand = await subLoader();
    currentArgs = currentArgs.slice(cmdIndex + 1);
    cmdIndex = 0;
  }

  const commandInstance = new ActiveCommand();
  const commandCode = await commandInstance.execute(currentArgs);
  return commandCode ?? 0;
}

/**
 * CLI entry point. Config boots before argv is inspected, so even `--version`
 * and `help` create `STATE_DIR` and a default `config.json` on a fresh
 * machine. The command alias is the first argument that does not start with
 * "-", which is why `--version` is only honored before the alias; the full
 * argv, alias included, is handed to the command, which either slices it off
 * or treats it as `positionals[0]`.
 *
 * Exit contract: the returned number is the command's own code (0 on success)
 * or 1 for a thrown failure. `bin/start.ts` assigns it to `process.exitCode`,
 * so `return 1` and `exitOne()` both surface as a failing process. The
 * fallback network context is destroyed in `finally` so a half-used HTTP/2
 * session cannot keep the process alive.
 */
export async function main(
  argv?: string[],
  isInteractive: boolean = true,
): Promise<number> {
  let cmdAlias: string | undefined;
  let showVersion = false;

  try {
    const appState = await configInit(isInteractive);
    const args = argv ?? process.argv.slice(2);

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];

      if (arg === "--version") {
        showVersion = true;
        continue;
      }

      if (cmdAlias === undefined && arg!.charCodeAt(0) !== 45) {
        cmdAlias = arg;
        break;
      }
    }

    if (showVersion) {
      log(red(`${appState.P_NAME}: ${appState.P_VERSION}`));
      return 0;
    }
    cmdAlias ??= "_default";

    return await applyCommand(cmdAlias, args);
  } catch (err) {
    exitOne();

    let safeAppState: AppState | undefined;
    try {
      safeAppState = AppStateSingleton.getInstance();
    } catch {
      // Ignored: if init failed, we have no strings
    }

    if (err instanceof Error) {
      errlog(red(err.message));
      if (err.cause instanceof Error) {
        const causePrefix = safeAppState?.s?.e?.lcli?.causePrefix ?? "> Cause:";
        errlog(red(`${causePrefix} ${err.cause.message}`));
      }
      if ((process.env["DEBUG"] || process.env["VERBOSE"]) && err.stack) {
        errlog(err.stack);
      }
    } else {
      errlog(red(String(err)));
    }
    return 1;
  } finally {
    destroyFallbackGlobalContext();
  }
}
