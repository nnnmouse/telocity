import { randomBytes } from "node:crypto";
import {
  rename,
  unlink,
  writeFile,
  stat,
  glob as nodeGlob,
} from "node:fs/promises";
import path from "node:path";

import { createError, x } from "../core/index.ts";
import { type RunConcurOpts } from "../types/index.ts";

type TaskFn<R = unknown> = () => Promise<R>;
type ResultOf<T> = T extends () => Promise<infer R> ? R : never;

/**
 * Runs the task functions with a bounded number of workers and resolves to
 * results index-aligned with `tasks`. `concurrency` defaults to 1 and is
 * clamped to at least 1. Failure is fail-fast: the first rejection rejects the
 * returned promise and no further tasks are started, but tasks already running
 * are not cancelled and their outcomes are discarded.
 */
export function runConcur<T extends readonly TaskFn[]>(
  tasks: T,
  options?: { concurrency?: number },
): Promise<{ [K in keyof T]: ResultOf<T[K]> }>;

export function runConcur<T extends readonly TaskFn[]>(
  tasks: T,
  options: { concurrency?: number; allSettled: true },
): Promise<{ [K in keyof T]: PromiseSettledResult<ResultOf<T[K]>> }>;

export function runConcur<T extends readonly TaskFn[]>(
  tasks: T,
  options?: RunConcurOpts,
): Promise<unknown> {
  const concurrency = Math.max(1, Math.floor(options?.concurrency ?? 1));
  const allSettled = options?.allSettled ?? false;

  const len = tasks.length;
  if (len === 0) {
    return Promise.resolve([]) as Promise<{ [K in keyof T]: ResultOf<T[K]> }>;
  }

  return new Promise((resolve, reject) => {
    const results: unknown[] = Array.from({ length: len });
    const workerCount = Math.min(concurrency, len);

    let nextIndex = 0;
    let settledCount = 0;
    let hasRejected = false;

    async function worker(): Promise<void> {
      while (true) {
        if (hasRejected) return;

        const i = nextIndex++;
        if (i >= len) return;

        try {
          const value = await tasks[i]!();
          if (hasRejected) return;
          results[i] = allSettled
            ? ({
                status: "fulfilled",
                value,
              } as PromiseFulfilledResult<unknown>)
            : value;
        } catch (reason) {
          if (allSettled) {
            results[i] = {
              status: "rejected",
              reason,
            } as PromiseRejectedResult;
          } else {
            if (!hasRejected) {
              hasRejected = true;
              reject(
                reason instanceof Error ? reason : new Error(String(reason)),
              );
            }
            return;
          }
        } finally {
          settledCount++;
          if (settledCount === len) {
            if (!hasRejected) {
              resolve(results as { [K in keyof T]: unknown });
            }
          }
        }
      }
    }

    for (let i = 0; i < workerCount; i++) {
      void worker();
    }
  });
}

/**
 * Settles with `promise`, or rejects with an `ABORT_ERR` error as soon as
 * `signal` aborts. Only the wait is cancelled: the underlying promise keeps
 * running and its later outcome is ignored. The abort error is constructed
 * with `immediateExitCode: false` because an abort is a normal control path,
 * not a failure that should mark the process.
 */
export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const abortMsg = x.a.s.e.lcli.processingAborted;
  if (signal.aborted) {
    return Promise.reject(
      createError(abortMsg, {
        code: "ABORT_ERR",
        immediateExitCode: false,
      }),
    );
  }
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      reject(
        createError(abortMsg, {
          code: "ABORT_ERR",
          immediateExitCode: false,
        }),
      );
    };

    signal.addEventListener("abort", handleAbort);

    promise.then(
      (val) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", handleAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Writes through a random `.name.<suffix>.tmp` file in the same directory,
 * created exclusively (`wx`), then renames it over `filePath`, so concurrent
 * readers see either the old content or the new one and never a partial file.
 * The parent directory must already exist. There is no fsync, so the rename is
 * atomic but not guaranteed to survive a power loss; on any failure the temp
 * file is removed before the error is rethrown.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  encoding: BufferEncoding = "utf-8",
): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const randomSuffix = randomBytes(4).toString("hex");
  const tempFilePath = path.join(dir, `.${base}.${randomSuffix}.tmp`);

  try {
    await writeFile(tempFilePath, data, { encoding, flag: "wx" });
    await rename(tempFilePath, filePath);
  } catch (err) {
    try {
      await unlink(tempFilePath);
    } catch {
      /* nothing */
    }
    throw err;
  }
}

function globToRegex(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/");

  // Escape standard regex characters except our glob wildcards *, **, and ?
  p = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");

  // Replace globstars with temporary safe placeholders (no asterisks)
  p = p.replace(/\*\*\//g, "__GLOBSTAR_SLASH__");
  // Hazard: the next line looks like a typo (`\text` matches a tab followed
  // by "ext"), so a bare `**` is never converted to a globstar; it falls
  // through to the single-wildcard rule below and becomes two non-separator
  // wildcards. Only a `**` followed by a slash gets recursive semantics.
  p = p.replace(/\*\text\*/g, "__GLOBSTAR__");

  // Convert single wildcards safely
  p = p.replace(/\*/g, "[^/]*");
  p = p.replace(/\?/g, "[^/]");

  // Swap the safe placeholders back for their actual RegExp equivalents
  p = p.replace(/__GLOBSTAR_SLASH__/g, "(?:.*/)?");
  p = p.replace(/__GLOBSTAR__/g, ".*");

  return new RegExp(`^${p}$`);
}

function getPathSegments(posixPath: string): string[] {
  const parts = posixPath.split("/");
  const segments: string[] = [];
  let current = "";
  for (const part of parts) {
    if (!part) continue;
    current = current ? `${current}/${part}` : part;
    segments.push(current);
  }
  return segments;
}

/**
 * Thin wrapper over `fs.glob` adding ignore filtering, directory skipping, and
 * absolute output. Results are relative to `cwd` (or absolute), in the order
 * the glob streams them without sorting, deduplicated across patterns.
 *
 * `ignore` patterns are matched segment-wise against every cumulative prefix
 * of the POSIX-normalized relative path, so a bare `*.log` only matches at the
 * top level; use a leading `**` segment to ignore at any depth. The `patterns`
 * themselves go straight to `fs.glob` and never through the ignore matcher.
 *
 * `nodir` stats each match and drops directories as well as entries that
 * disappear between the glob and the stat.
 */
export async function miniGlob(
  patterns: string | string[],
  options: {
    cwd?: string;
    ignore?: string[];
    nodir?: boolean;
    absolute?: boolean;
  } = {},
): Promise<string[]> {
  const cwd = options.cwd || process.cwd();
  const ignoreRegexes = (options.ignore || []).map(globToRegex);
  const patternArray = Array.isArray(patterns) ? patterns : [patterns];
  const results: string[] = [];

  for (const pattern of patternArray) {
    const stream = nodeGlob(pattern, { cwd });

    for await (const relativePath of stream) {
      const posixPath = relativePath.replace(/\\/g, "/");

      const pathSegments = getPathSegments(posixPath);

      const isIgnored = ignoreRegexes.some((rx) =>
        pathSegments.some((segment) => rx.test(segment)),
      );

      if (isIgnored) {
        continue;
      }

      const fullPath = path.resolve(cwd, relativePath);

      if (options.nodir) {
        try {
          const stats = await stat(fullPath);
          if (stats.isDirectory()) {
            continue;
          }
        } catch {
          continue;
        }
      }

      results.push(options.absolute ? fullPath : relativePath);
    }
  }

  return [...new Set(results)];
}
