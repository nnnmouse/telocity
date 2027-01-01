import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import type { AgentAction, AgentMode, PermissionDecision } from "./types.ts";

import { isEnoentError } from "../core/index.ts";
import { normalizeWindowsMsysPath } from "./environment.ts";

const MAX_SYMLINK_HOPS = 32;

/**
 * Resolves a model-supplied path against `cwd` for tool I/O. Only lexical
 * cleanup happens here: MSYS drive paths are normalized first, then the path is
 * resolved with the target platform's rules. Symlinks are not followed; callers
 * that gate file access use `evaluateWorkspacePath`, which canonicalizes.
 */
export function resolveToolPath(
  cwd: string,
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeWindowsMsysPath(rawPath, platform);
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  return pathImpl.resolve(cwd, normalized);
}

/**
 * Lexical containment test between a root and a target path, with no
 * filesystem lookup. The root itself is inside; an escaped relative result
 * (`..`) or an absolute one (a different Windows drive) is outside. Comparison
 * is case-insensitive on win32.
 */
export function isPathInsideRoot(
  canonicalRoot: string,
  canonicalTarget: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const root =
    platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const target =
    platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;
  const rel = pathImpl.relative(root, target);
  if (rel === "") {
    return true;
  }
  return (
    rel !== ".." &&
    !rel.startsWith(`..${pathImpl.sep}`) &&
    !pathImpl.isAbsolute(rel)
  );
}

/**
 * Resolves an absolute path to its canonical location by following symlinks
 * through the deepest existing ancestor (including dangling leaf symlinks).
 * This prevents symlink escapes for both existing files and not-yet-created files.
 */
export async function resolveCanonicalPath(
  targetPath: string,
): Promise<string> {
  let current = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const real = await realpath(current);
      return trailingSegments.length > 0
        ? path.join(real, ...trailingSegments.reverse())
        : real;
    } catch (err) {
      if (!isEnoentError(err)) {
        throw err;
      }

      try {
        const st = await lstat(current);
        if (st.isSymbolicLink()) {
          if (++hops > MAX_SYMLINK_HOPS) {
            throw new Error("Too many symbolic links while resolving path", {
              cause: err,
            });
          }
          const linkTarget = await readlink(current);
          current = path.resolve(path.dirname(current), linkTarget);
          continue;
        }
      } catch (lstatErr) {
        if (!isEnoentError(lstatErr)) {
          throw lstatErr;
        }
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return trailingSegments.length > 0
          ? path.join(current, ...trailingSegments.reverse())
          : current;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export interface WorkspacePathCheck {
  resolvedPath: string;
  inWorkspace: boolean;
}

/**
 * Evaluates whether `rawPath` (resolved relative to `workspaceRoot`) stays within
 * `workspaceRoot`. Fails closed (`inWorkspace: false`) on any resolution error.
 * `resolvedPath` is the canonical target when resolution succeeds and the
 * lexical target otherwise.
 */
export async function evaluateWorkspacePath(
  workspaceRoot: string,
  rawPath: string,
): Promise<WorkspacePathCheck> {
  const lexicalTarget = resolveToolPath(workspaceRoot, rawPath);
  try {
    const [canonicalRoot, canonicalTarget] = await Promise.all([
      resolveCanonicalPath(workspaceRoot),
      resolveCanonicalPath(lexicalTarget),
    ]);
    return {
      resolvedPath: canonicalTarget,
      inWorkspace: isPathInsideRoot(canonicalRoot, canonicalTarget),
    };
  } catch {
    return {
      resolvedPath: lexicalTarget,
      inWorkspace: false,
    };
  }
}

/**
 * First-class permission policy for all SWE agent tools:
 * - `yolo`: never prompts.
 * - `human`: auto-allows `read`/`edit`/`write` inside `workspaceRoot` and `fetch`;
 *            always prompts on out-of-workspace file ops and on `bash`.
 * - `confirm`: always prompts on every tool (while still annotating out-of-workspace file paths).
 *
 * Decisions are advisory: `executeTool` resolves paths again and does its own
 * I/O without consulting the result, so replacing a file or symlink between
 * the check and execution is not detected (TOCTOU). `yolo` returns before any
 * path resolution, so `resolvedPath`/`inWorkspace` are absent there. `bash`
 * commands are never inspected, which is why bash always prompts outside
 * `yolo`.
 */
export async function evaluateActionPermission(
  action: AgentAction,
  mode: AgentMode,
  workspaceRoot: string,
): Promise<PermissionDecision> {
  if (mode === "yolo") {
    return {
      action,
      requiresConfirmation: false,
      reason: "yolo_mode",
    };
  }

  switch (action.toolName) {
    case "bash":
      return {
        action,
        requiresConfirmation: true,
        reason:
          mode === "confirm" ? "confirm_mode" : "bash_requires_confirmation",
      };

    case "fetch":
      return {
        action,
        requiresConfirmation: mode === "confirm",
        reason: mode === "confirm" ? "confirm_mode" : "fetch_allowed",
      };

    case "read":
    case "edit":
    case "write": {
      const check = await evaluateWorkspacePath(workspaceRoot, action.path);
      if (!check.inWorkspace) {
        return {
          action,
          requiresConfirmation: true,
          reason: "outside_workspace",
          resolvedPath: check.resolvedPath,
          inWorkspace: false,
        };
      }
      if (mode === "confirm") {
        return {
          action,
          requiresConfirmation: true,
          reason: "confirm_mode",
          resolvedPath: check.resolvedPath,
          inWorkspace: true,
        };
      }
      return {
        action,
        requiresConfirmation: false,
        reason: "in_workspace",
        resolvedPath: check.resolvedPath,
        inWorkspace: true,
      };
    }
  }
}

/**
 * Evaluates a whole tool batch for the interactive gate. Results keep batch
 * order, so a decision can be shown next to the action it covers.
 */
export async function evaluateActionsPermissions(
  actions: readonly AgentAction[],
  mode: AgentMode,
  workspaceRoot: string,
): Promise<PermissionDecision[]> {
  return await Promise.all(
    actions.map((action) =>
      evaluateActionPermission(action, mode, workspaceRoot),
    ),
  );
}
