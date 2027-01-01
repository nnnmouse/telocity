/*
 * SPDX-License-Identifier: MIT OR Apache-2.0 OR LicenseRef-MITNC-1.0
 *
 * Upstream portions and designs derived from:
 * - mini-swe-agent (https://github.com/swe-agent/mini-swe-agent) —
 *   Copyright (c) 2025 Kilian A. Lieret and Carlos E. Jimenez.
 *   Licensed under the MIT License (see LICENSE-SWE).
 * - oppi (https://github.com/huggingface/oppi) —
 *   Copyright The Hugging Face Team and individual contributors.
 *   Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0).
 *
 * This derivative library file (including telocity modifications) is
 * triple-licensed under MIT, Apache-2.0, and the repository LICENSE
 * (MIT + NO CLAUDE License / MITNC-1.0). Non-derivative parts of telocity
 * (such as CLI commands and UI) are licensed solely under LICENSE (MITNC-1.0).
 */
import type { ShellKind } from "./types.ts";

import { simpleTemplate } from "../core/index.ts";

export const DEFAULT_OBSERVATION_MAX_CHARS = 12000;

export const DEFAULT_BASH_TOOL_NAME = "bash";

/**
 * Built-in system prompt used when config supplies none. The tool descriptions
 * mirror `buildToolDefinitions` and the tool section of `docs/config.md`; keep
 * the three in step so the model is told the same capabilities it is given.
 */
export function buildDefaultSystemTemplate(
  imageSupport: boolean = false,
): string {
  const readDescription = imageSupport
    ? "- read: view a UTF-8 file with 1-based line numbers (use offset/limit for long files), or visually inspect a supported local image file (png, jpg/jpeg, gif, webp)."
    : "- read: view a UTF-8 file with 1-based line numbers (use offset/limit for long files). Image support is disabled in this text-only session; image files return metadata only and cannot be viewed visually.";
  const fetchDescription = imageSupport
    ? "- fetch: retrieve an HTTP/HTTPS URL (extracts readable text from HTML by default; pass `raw: true` for raw source), or visually inspect supported remote images (png, jpg/jpeg, gif, webp, up to 20MB)."
    : "- fetch: retrieve an HTTP/HTTPS URL (extracts readable text from HTML by default; pass `raw: true` for raw source).";

  return `You are an autonomous software engineering assistant that can interact with a computer.
Work until the task is fully done, verify your result, and then reply with a concise final answer (without tool calls) to finish.

Available tools: ${DEFAULT_BASH_TOOL_NAME}, read, edit, write, fetch.
- ${DEFAULT_BASH_TOOL_NAME}: runs a shell command in a fresh subshell (cd and env changes do not carry over). Pass optional \`timeout\` (seconds) for slow commands. Output over the limit keeps 1/3 head + 2/3 tail on line boundaries and saves the full log to a file.
${readDescription}
- edit: exact non-overlapping text replacements in one file; put all changes to a file in one call. Returns the changed lines with line numbers.
- write: create or overwrite a UTF-8 file.
${fetchDescription}
- Prefer \`read\`, \`edit\`, \`write\`, and \`fetch\` over \`${DEFAULT_BASH_TOOL_NAME}\` whenever possible.
- Prefer the facts the task and its files give you (dates, versions, paths, data) over assumptions.
- When the task is completely finished and verified, provide your final summary in plain text with no tool calls.`;
}

/**
 * Prompt that asks the model to write the compaction summary as a plain text
 * turn. The compaction call passes no tools, so a tool call in the reply would
 * be discarded.
 */
export const DEFAULT_COMPACTION_PROMPT_TEMPLATE = `Your context window is almost full, so the conversation so far will be replaced by a summary that you write now.
Write a detailed summary that allows you to continue working on the task without repeating any work that has already been done. It should be detailed enough to answer specific questions about what you did, what you found out, and why.

Organize your summary into these sections:

1. Task: what you were asked to do, including all requirements and constraints.
2. Approach: your overall plan and how you have gone about it so far.
3. Key decisions: important choices you made, alternatives you considered, and why you rejected them.
4. Files: every file you created, modified, or inspected (with full paths) and what changed in each.
5. Code details: relevant functions, classes, variables, and commands, and what they do.
6. Important outputs: command outputs, test results, and other observations you will need later.
7. Errors: problems you ran into and how you resolved them (or that they are still unresolved).
8. Current state and next steps: where you are now, what remains to be done, and what to do next.

Respond with the summary only. Do not call any tools.`;

/**
 * Replacement message installed after compaction: a user turn holding the
 * summary, rendered with `renderAgentTemplate` (which accepts the dot-prefixed
 * form used here). The system and task messages are still in the preserved
 * prefix, which is why the text says the task above still applies.
 */
export const DEFAULT_COMPACTION_SUMMARY_TEMPLATE = `[Context compaction] Your earlier work on this task was replaced by the summary below to free up context space. The task description above still applies, and the state of the environment (files, installed packages, etc.) is unchanged. Continue working on the task from where you left off.

<summary>
{{ .Summary }}
</summary>`;

/**
 * Windows-only shell guidance: the traps that differ between Git Bash, cmd,
 * and PowerShell (native programs cannot open `/tmp`, MSYS drive paths, missing
 * Linux utilities, `/`-flags rewritten by path conversion). Returns an empty
 * string off Windows so the templates can embed it unconditionally.
 */
export function buildWindowsEnvironmentRules(
  shellKind: ShellKind,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    return "";
  }

  if (shellKind === "posix") {
    return `<environment_rules>
You are running inside Git Bash / MSYS2 on Windows (NOT Linux). Follow these rules strictly:
1. Temporary files: Do NOT hardcode \`/tmp/...\` inside scripts or arguments passed to native Windows programs (\`node\`, \`python\`, \`tsc\`, etc.) because Windows executables cannot resolve POSIX \`/tmp\`. Use \`{{ .TempDir }}/...\`, \`$TMPDIR/...\`, or a relative file inside the working directory (e.g. \`./.tmp_test\`) and delete it when done.
2. Paths: Prefer relative paths (\`./file.js\`) or forward-slash Windows drive paths (\`{{ .Cwd }}/file.js\`). Never put MSYS2 drive paths (\`/c/...\`, \`/h/...\`) inside JS/Python/JSON code, and never use unquoted Windows backslashes (\`\\\`) in bash.
3. Linux-only assumptions: \`/proc\`, \`/etc\`, \`/var/tmp\`, \`sudo\`, and \`apt\` do not exist. Use \`/dev/null\` only for bash redirection (\`>/dev/null 2>&1\`), never inside native JS/Python file I/O.
4. Tools & flags: On Windows, \`python3\` may invoke a Microsoft Store stub; prefer \`python\` (or verify with \`command -v python\`). When passing \`/\`-prefixed flags to native Windows tools (e.g. \`taskkill /PID\`, \`cmd /c\`), prefix with \`MSYS_NO_PATHCONV=1\` or double the slash (\`//PID\`).
</environment_rules>

`;
  }

  return `<environment_rules>
You are running on Windows (NOT Linux). Follow these rules strictly:
1. Temporary files: \`/tmp\` does not exist on Windows. Use \`{{ .TempDir }}\` or a relative file inside the working directory and clean it up when done.
2. Linux-only assumptions: Do not use Linux-only paths or commands (\`/proc\`, \`/etc\`, \`/dev/null\`, \`sudo\`, \`apt\`).
3. Python: On Windows, \`python3\` may invoke a Microsoft Store stub; prefer \`python\` or \`py\`.
</environment_rules>

`;
}

/**
 * Task prompt wrapper: workflow guidance, the shell-specific way to combine
 * `cd`/env changes with a command, the host/shell system-info block filled from
 * template vars, and the Windows rules when applicable. The command rules are
 * repeated from the system prompt because they matter most at the point of
 * action.
 */
export function buildDefaultInstanceTemplate(
  shellKind: ShellKind,
  platform: NodeJS.Platform = process.platform,
  imageSupport: boolean = false,
): string {
  const persistenceTip =
    shellKind === "powershell"
      ? "However, you can prefix any shell command with `Set-Location /path/to/dir; ...` or set `$env:MY_VAR = 'value'; ...` within the same command."
      : shellKind === "cmd"
        ? "However, you can prefix any shell command with `cd /d C:\\path\\to\\dir && ...` within the same command."
        : "However, you can prefix any shell command with `MY_ENV_VAR=MY_VALUE cd /path/to/working/dir && ...` or write/load environment variables from files.";

  const windowsRules = buildWindowsEnvironmentRules(shellKind, platform);

  return `Please complete the following task: {{ .Task }}

You can inspect and edit files, fetch web resources, and run shell commands using the available tools.

## Recommended Workflow

This workflow should be done step-by-step so that you can iterate on your changes and any possible problems.

1. Analyze the working directory and codebase by reading relevant files (if any exist)
2. Plan your changes (if fixing a bug, create a minimal script or test to reproduce the issue first)
3. Implement your changes by creating or editing files
4. Verify your work by running tests, syntax checks, or exercising the code you changed
5. Check edge cases to ensure your solution is complete and robust
6. When finished and verified, respond directly with a concise summary of your changes and results (with no tool calls).

## Important Rules

1. Use the provided tools (\`${DEFAULT_BASH_TOOL_NAME}\`, \`read\`, \`edit\`, \`write\`, \`fetch\`) for all actions; prefer \`read\`, \`edit\`, \`write\`, and \`fetch\` over \`${DEFAULT_BASH_TOOL_NAME}\` when applicable.
2. Directory or environment variable changes are not persistent across \`${DEFAULT_BASH_TOOL_NAME}\` calls. Every shell command runs in a new subshell.
   ${persistenceTip}

<system_information>
OS: {{ .System }} {{ .Release }} ({{ .Machine }})
Shell: {{ .Shell }}
Working directory: {{ .Cwd }}
Temp directory: {{ .TempDir }}
Timeout: {{ .TimeoutSec }}s per command
Image support: ${imageSupport ? "enabled" : "disabled"}
</system_information>

${windowsRules}`.trimEnd();
}

/**
 * Renders agent templates. `simpleTemplate` runs first for the repo-standard
 * `{{ .Var }}` form; a second pass expands bare `{{ key }}` (and a capitalized
 * variant) so config templates may omit the dot. Unknown placeholders stay
 * visible, and because expansion happens after substitution, placeholders that
 * arrive inside a substituted value are expanded as well.
 */
export function renderAgentTemplate(
  template: string,
  vars: Record<string, string | number | boolean>,
): string {
  const firstPass = simpleTemplate(template, vars);
  return firstPass.replace(
    /\{\{\s*(\w+)\s*\}\}/g,
    (match: string, key: string): string => {
      if (Object.prototype.hasOwnProperty.call(vars, key)) {
        return String(vars[key]);
      }
      const capitalized = key.charAt(0).toUpperCase() + key.slice(1);
      if (Object.prototype.hasOwnProperty.call(vars, capitalized)) {
        return String(vars[capitalized]);
      }
      return match;
    },
  );
}
