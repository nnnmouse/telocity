// oxlint-disable require-await
/**
 * Shared core harness for unit and integration tests: one-time app state,
 * isolated temp state directories, console capture, and interactivity toggling.
 *
 * Tests call `initCoreTest()` before using `appState`. The `shared` Vitest
 * project runs several files in one module registry (`isolate: false`), so
 * every helper here must stay idempotent and restore what it overrides.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";

import * as appCore from "../src/libs/core/index.ts";

let coreInitialized = false;
export let appState: Awaited<ReturnType<typeof appCore.AppStateSingleton.init>>;

/**
 * Runs `fn` with `log`, `errlog`, and raw stdout/stderr redirected into a
 * buffer and returns everything written, newline-joined. Overrides are restored
 * in `finally`, so a failing command does not leak its console capture.
 */
export async function withCapturedConsole(fn: () => Promise<void>) {
  const capturedChunks: string[] = [];
  const spies: ReturnType<typeof vi.spyOn>[] = [];

  const captureString = (chunk: string | Buffer): void => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
    capturedChunks.push(str);
  };

  spies.push(
    vi.spyOn(appCore, "log").mockImplementation((...msgs: unknown[]) => {
      const line = msgs.map((msg) => String(msg)).join(" ");
      capturedChunks.push(line);
    }),
    vi.spyOn(appCore, "errlog").mockImplementation((...msgs: unknown[]) => {
      const line = msgs.map((msg) => String(msg)).join(" ");
      capturedChunks.push(line);
    }),
  );

  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;

  process.stdout.write = ((chunk: string | Buffer): boolean => {
    captureString(chunk);
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: string | Buffer): boolean => {
    captureString(chunk);
    return true;
  }) as typeof process.stderr.write;

  try {
    await fn();
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    spies.forEach((spy) => spy.mockRestore());
  }

  return capturedChunks.join("\n");
}

/** Paths created by `setupTestEnvironment`, plus the state dir to restore. */
export type TestEnvironment = {
  tmpDir: string;
  outDir: string;
  targetFile: string;
  originalStateDir: string;
};

/**
 * Creates a temp workspace and points `appState.STATE_DIR` into it, keeping
 * config and state writes away from the real profile.
 */
export async function setupTestEnvironment(): Promise<TestEnvironment> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "integration-test-"));
  const outDir = path.join(tmpDir, "output");
  await fs.mkdir(outDir, { recursive: true });
  const targetFile = path.join(outDir, "processed.txt");

  const originalStateDir = appState.STATE_DIR;
  Object.defineProperty(appState, "STATE_DIR", {
    value: path.join(tmpDir, "state"),
    writable: true,
    configurable: true,
  });
  await fs.mkdir(appState.STATE_DIR, { recursive: true });

  return { tmpDir, outDir, targetFile, originalStateDir };
}

/**
 * Restores `STATE_DIR` before deleting the temp tree. Accepts a partial
 * environment so a failed setup can still be cleaned up.
 */
export async function teardownTestEnvironment({
  tmpDir,
  originalStateDir,
}: Partial<TestEnvironment>): Promise<void> {
  if (originalStateDir) {
    const state = appCore.AppStateSingleton.getInstance();
    Object.defineProperty(state, "STATE_DIR", {
      value: originalStateDir,
      writable: true,
      configurable: true,
    });
  }

  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Sets the interactive flag for the duration of `fn`. The getter has no public
 * setter, so this reaches through to the private `_isInteractive` field and
 * restores it afterwards.
 */
export async function withInteractiveState<T>(
  isInteractive: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const state = appCore.AppStateSingleton.getInstance();
  const original = state.isInteractive;

  Object.defineProperty(state, "_isInteractive", {
    value: isInteractive,
    writable: true,
    configurable: true,
  });

  try {
    return await fn();
  } finally {
    Object.defineProperty(state, "_isInteractive", {
      value: original,
      writable: true,
      configurable: true,
    });
  }
}

/**
 * Initializes the singleton app state once per module registry.
 */
export async function initCoreTest() {
  if (coreInitialized) return;
  appState = await appCore.AppStateSingleton.init(true);
  coreInitialized = true;
}
