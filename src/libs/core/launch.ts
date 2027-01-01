import { spawn } from "node:child_process";

/**
 * Minimal view of a child process needed to settle a launch attempt.
 * Exists so the lifetime/timeout logic can be tested without spawning.
 */
export interface LaunchChild {
  on(event: "error", listener: () => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  removeAllListeners(): unknown;
  unref(): void;
}

/**
 * Resolves once the child exits, fails to spawn, or the timeout elapses.
 * The first outcome wins; later signals are ignored.
 *
 * A `null` close code (terminated by a signal) counts as success, and the
 * timeout resolves true too: the caller is asking "did it start without dying
 * immediately", not "did it stay running". Only a successful outcome detaches
 * the caller with `unref()`, so a launch never keeps this process alive, and
 * the listeners are removed on every outcome.
 */
export function awaitLaunch(
  child: LaunchChild,
  timeout = 200,
): Promise<boolean> {
  return new Promise((resolve) => {
    let handled = false;

    const finalize = (success: boolean) => {
      if (handled) return;
      handled = true;
      if (success) child.unref();
      child.removeAllListeners();
      resolve(success);
    };

    child.on("error", () => finalize(false));
    child.on("close", (code) => finalize(code === 0 || code === null));

    const timer = setTimeout(() => finalize(true), timeout);
    const clearHandlers = () => clearTimeout(timer);
    child.on("error", clearHandlers);
    child.on("close", clearHandlers);
  });
}

/**
 * Spawns `<cmd> "<filePath>"` through a shell as a detached child with
 * inherited stdio and reports whether it looks like it launched, via
 * `awaitLaunch`. The timeout is an acceptance heuristic: a command that hangs
 * is reported as success, and a failure that happens after the check is never
 * observed. The file path is interpolated into shell text and protected only
 * by the surrounding double quotes.
 */
export function tryLaunch(
  cmd: string,
  filePath: string,
  timeout = 200,
): Promise<boolean> {
  const launchCommand = `${cmd} "${filePath}"`;
  const child = spawn(launchCommand, {
    stdio: "inherit",
    shell: true,
    detached: true,
  });

  return awaitLaunch(child, timeout);
}
