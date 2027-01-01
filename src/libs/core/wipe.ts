/**
 * Guarded wipe implementation for `config wipe`.
 *
 * Layered defenses prevent catastrophic deletion even under a misconfigured
 * environment or symlinked state path:
 * 1. Interactive TTY gate (`isInteractive && isTty`) with no force/positional bypass.
 * 2. Strict `STATE_DIR` path validation (absolute, real non-symlink directory,
 *    not a filesystem root, not `home`/`tmp`/`cwd` or any ancestor of them, and
 *    matching the expected application basename).
 * 3. Exact, case-sensitive confirmation phrase (`I_KNOW_WHAT_I_AM_DOING`).
 * 4. Child-only deletion: `STATE_DIR` itself is preserved, and symlinks inside
 *    it are unlinked directly without following their targets.
 */
import { lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { simpleTemplate } from "./CLI.ts";
import { createError, x } from "./context.ts";

export const WIPE_CONFIRMATION_PHRASE = "I_KNOW_WHAT_I_AM_DOING" as const;

export interface SafeStateDirOptions {
  expectedBasename: string;
  homeDir?: string;
  tmpDir?: string;
  cwd?: string;
}

export interface WipeFlowOptions {
  stateDir: string;
  expectedBasename: string;
  isInteractive: boolean;
  isTty: boolean;
  homeDir?: string;
  tmpDir?: string;
  cwd?: string;
  prompt: (entries: string[], resolvedStateDir: string) => Promise<string>;
}

export type WipeFlowResult =
  | { status: "empty"; stateDir: string }
  | { status: "aborted"; stateDir: string; entries: string[] }
  | { status: "wiped"; stateDir: string; deletedCount: number };

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrAncestor(candidate: string, protectedPath: string): boolean {
  const c = normalizeForCompare(candidate);
  const t = normalizeForCompare(protectedPath);
  if (c === t) return true;
  const rel = path.relative(c, t);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Validates that `stateDir` is a safe, real application state directory before
 * listing or removing anything inside it.
 *
 * @throws `UNSAFE_STATE_DIR` if any path, symlink, ancestor, or basename
 * invariant fails.
 */
export async function assertSafeStateDirForWipe(
  stateDir: string,
  options: SafeStateDirOptions,
): Promise<string> {
  const { a } = x;
  const fail = (reason: string): never => {
    throw createError(
      simpleTemplate(a.s.e.c.cfg.unsafeStateDir, {
        Path: stateDir || "(empty)",
        Reason: reason,
      }),
      { code: "UNSAFE_STATE_DIR" },
    );
  };

  if (typeof stateDir !== "string" || stateDir.trim() === "") {
    fail("path is empty");
  }
  if (!path.isAbsolute(stateDir)) {
    fail("path is not absolute");
  }

  const resolved = path.resolve(stateDir);
  const root = path.parse(resolved).root;
  if (normalizeForCompare(resolved) === normalizeForCompare(root)) {
    fail("path is a filesystem root");
  }

  const expected = options.expectedBasename.trim().toLowerCase();
  if (!expected || path.basename(resolved).toLowerCase() !== expected) {
    fail(`directory basename must be '${options.expectedBasename}'`);
  }

  let stats;
  try {
    stats = await lstat(resolved);
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.cfg.unsafeStateDir, {
        Path: resolved,
        Reason: err instanceof Error ? err.message : String(err),
      }),
      { code: "UNSAFE_STATE_DIR", cause: err },
    );
  }

  if (stats.isSymbolicLink()) {
    fail("state directory cannot be a symbolic link");
  }
  if (!stats.isDirectory()) {
    fail("path is not a directory");
  }

  const real = await realpath(resolved);
  const realRoot = path.parse(real).root;
  if (normalizeForCompare(real) === normalizeForCompare(realRoot)) {
    fail("resolved path is a filesystem root");
  }

  const protectedPaths = [
    options.homeDir ?? os.homedir(),
    options.tmpDir ?? os.tmpdir(),
    options.cwd ?? process.cwd(),
  ].filter((p): p is string => typeof p === "string" && p.trim() !== "");

  for (const protectedPath of protectedPaths) {
    if (
      isSameOrAncestor(resolved, protectedPath) ||
      isSameOrAncestor(real, protectedPath)
    ) {
      fail(
        `path equals or is an ancestor of protected path '${protectedPath}'`,
      );
    }
  }

  return resolved;
}

/**
 * Deletes every direct child inside an already-validated `resolvedStateDir`
 * without deleting `resolvedStateDir` itself and without following symlinks.
 */
export async function wipeStateDirectoryContents(
  resolvedStateDir: string,
): Promise<number> {
  const entries = await readdir(resolvedStateDir, { withFileTypes: true });
  let deletedCount = 0;

  for (const entry of entries) {
    if (entry.name === "." || entry.name === "..") continue;
    const childPath = path.join(resolvedStateDir, entry.name);
    // Belt-and-suspenders containment check.
    if (
      normalizeForCompare(path.dirname(childPath)) !==
      normalizeForCompare(resolvedStateDir)
    ) {
      continue;
    }

    if (entry.isSymbolicLink()) {
      await unlink(childPath);
    } else {
      await rm(childPath, { recursive: true, force: true });
    }
    deletedCount++;
  }

  return deletedCount;
}

/**
 * Full interactive wipe flow: enforces TTY interactivity, validates `stateDir`,
 * previews top-level entries, requires exact `I_KNOW_WHAT_I_AM_DOING` input,
 * and deletes only children of `stateDir`.
 */
export async function executeWipeFlow(
  options: WipeFlowOptions,
): Promise<WipeFlowResult> {
  const { a } = x;

  if (!options.isInteractive || !options.isTty) {
    throw createError(a.s.e.c.cfg.wipeRequiresInteractiveTty, {
      code: "INTERACTIVE_NOT_SUPPORTED",
    });
  }

  const resolvedStateDir = await assertSafeStateDirForWipe(options.stateDir, {
    expectedBasename: options.expectedBasename,
    homeDir: options.homeDir,
    tmpDir: options.tmpDir,
    cwd: options.cwd,
  });

  const dirents = await readdir(resolvedStateDir, { withFileTypes: true });
  const entryNames = dirents
    .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
    .sort((aName, bName) => aName.localeCompare(bName));

  if (entryNames.length === 0) {
    return { status: "empty", stateDir: resolvedStateDir };
  }

  const answer = await options.prompt(entryNames, resolvedStateDir);
  if (answer.trim() !== WIPE_CONFIRMATION_PHRASE) {
    return {
      status: "aborted",
      stateDir: resolvedStateDir,
      entries: entryNames,
    };
  }

  const deletedCount = await wipeStateDirectoryContents(resolvedStateDir);
  return { status: "wiped", stateDir: resolvedStateDir, deletedCount };
}
