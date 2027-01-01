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
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentMessage, ExecutionOutput, ShellKind } from "./types.ts";

import {
  DEFAULT_BASH_TOOL_NAME,
  DEFAULT_OBSERVATION_MAX_CHARS,
} from "./templates.ts";

let savedOutputCounter = 0;

/**
 * Normalizes captured output for the model: CRLF becomes LF, and within a line
 * only the text after the last CR is kept, so progress bars do not replay every
 * redraw.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] !== "") return parts[i]!;
      }
      return "";
    })
    .join("\n");
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export interface TruncateMiddleResult {
  head: string;
  tail: string;
  elidedChars: number;
  firstOmittedLine: number;
  lastOmittedLine: number;
  totalLines: number;
  truncated: boolean;
}

/**
 * Truncates long output keeping 1/3 head and 2/3 tail snapped to line
 * boundaries. When snapping would waste more than half a budget it falls back
 * to a raw character cut, so a line longer than the budget still leaves a
 * usable head. The line numbers describe the elided range for the
 * model-facing notice.
 */
export function truncateMiddle(
  text: string,
  limit: number,
): TruncateMiddleResult {
  if (text.length < limit) {
    const totalLines = countLines(text);
    return {
      head: text,
      tail: "",
      elidedChars: 0,
      firstOmittedLine: 0,
      lastOmittedLine: 0,
      totalLines,
      truncated: false,
    };
  }

  const headBudget = Math.floor(limit / 3);
  const tailBudget = limit - headBudget;

  let headEnd = text.lastIndexOf("\n", headBudget);
  if (headEnd < headBudget / 2) {
    headEnd = headBudget;
  } else {
    headEnd += 1;
  }

  let tailStart = text.indexOf("\n", text.length - tailBudget);
  if (
    tailStart === -1 ||
    tailStart - (text.length - tailBudget) > tailBudget / 2
  ) {
    tailStart = text.length - tailBudget;
  } else {
    tailStart += 1;
  }

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const totalLines = countLines(text);
  const firstOmittedLine =
    countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
  const lastOmittedLine = Math.max(
    firstOmittedLine,
    totalLines -
      countLines(tail) +
      (tail.startsWith("\n") || (tailStart > 0 && text[tailStart - 1] === "\n")
        ? 0
        : 1),
  );

  return {
    head,
    tail,
    elidedChars: Math.max(0, tailStart - headEnd),
    firstOmittedLine,
    lastOmittedLine,
    totalLines,
    truncated: true,
  };
}

/**
 * Writes the full pre-truncation output under the temp dir and returns its
 * path, slash-normalized for Git Bash. The observation keeps only the
 * middle-truncated excerpt, so this file is the searchable copy; nothing ever
 * cleans these files up. Returns undefined if the write fails, leaving the
 * observation with no saved-log hint.
 */
function saveFullOutputFile(
  rawOutput: string,
  shellKind?: ShellKind,
): string | undefined {
  try {
    const dir = path.join(os.tmpdir(), "telocity-swe-output");
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(
      dir,
      `run-${process.pid}-${++savedOutputCounter}.log`,
    );
    writeFileSync(filePath, rawOutput, "utf-8");
    if (process.platform === "win32" && shellKind === "posix") {
      return filePath.replace(/\\/g, "/");
    }
    return filePath;
  } catch {
    return undefined;
  }
}

/**
 * Builds the user-role correction appended after a bad response. A truncated
 * answer (`finish_reason=length`/`max_output_tokens`) gets a shorter, different
 * instruction than malformed tool calls: there the fix is brevity, not syntax.
 */
export function formatFormatErrorMessage(options: {
  error: string;
  finishReason?: string;
  diagnostic?: string;
}): string {
  const { error, finishReason, diagnostic } = options;

  if (finishReason === "length" || finishReason === "max_output_tokens") {
    return `Your previous response reached the output token limit (finish_reason=${finishReason}) before completing, so it was cut off. Respond more concisely with a valid tool call or final answer. If you need to think more, do so briefly.`;
  }

  return `Format error:

<error>
${error}
</error>
${diagnostic ? `\n${diagnostic}\n` : ""}
Please call one of the available tools (\`${DEFAULT_BASH_TOOL_NAME}\`, \`read\`, \`edit\`, \`write\`, \`fetch\`) with valid JSON object arguments, or reply with a plain-text final summary (no tool calls) when the task is complete.`;
}

export interface FormatObservationOptions {
  toolCallId?: string;
  saveFullOutput?: boolean;
  shellKind?: ShellKind;
}

/**
 * Renders one tool result as the user-role observation the model sees.
 *
 * The XML-ish wire format is what the model reads: optional `<exception>`,
 * `<returncode>`, then either `<output>` or a `<warning>` plus
 * `<output_head>`/`<elided_chars>`/`<output_tail>` triple, and `<hint>` for
 * platform or timeout advice. When truncation kicks in, only the excerpt goes
 * into `content`; `extra.rawOutput` keeps the full text for the trajectory and
 * `extra.fullOutputPath` points at the saved log. Images travel in
 * `extra.images` and are replayed by `prepareApiMessages`, not in the text.
 */
export function formatObservationMessage(
  output: ExecutionOutput,
  maxOutputChars: number = DEFAULT_OBSERVATION_MAX_CHARS,
  options: FormatObservationOptions = {},
): AgentMessage {
  const parts: string[] = [];

  if (output.exceptionInfo) {
    parts.push(`<exception>${output.exceptionInfo}</exception>`);
  }

  parts.push(`<returncode>${output.returncode}</returncode>`);

  const rawOutput = collapseCarriageReturns(output.output ?? "");
  let fullOutputPath: string | undefined;

  const truncated = truncateMiddle(rawOutput, maxOutputChars);
  if (!truncated.truncated) {
    parts.push(`<output>\n${truncated.head}</output>`);
  } else {
    if (options.saveFullOutput !== false) {
      fullOutputPath = saveFullOutputFile(rawOutput, options.shellKind);
    }
    const searchHint = fullOutputPath
      ? options.shellKind === "powershell"
        ? ` Full output (${truncated.totalLines} lines) saved to: ${fullOutputPath}. Search with Select-String -Path "${fullOutputPath}" -Pattern "PATTERN" or inspect ranges with Get-Content.`
        : ` Full output (${truncated.totalLines} lines) saved to: ${fullOutputPath}. Search with grep -n PATTERN "${fullOutputPath}" or print a range with sed -n 'START,ENDp' "${fullOutputPath}".`
      : "";

    parts.push(`<warning>
The output of your last command was too long.
Please try a different command that produces less output.
If you're looking at a file you can try using head, tail, or targeted line ranges to view a smaller number of lines selectively.
If you're using grep or find and it produced too much output, you can use a more selective search pattern.
${searchHint || "If you really need to see something from the full command's output, you can redirect output to a file and then search in that file."}
</warning>
<output_head>
${truncated.head}
</output_head>
<elided_chars>
${truncated.elidedChars} characters elided (lines ${truncated.firstOmittedLine}-${truncated.lastOmittedLine} of ${truncated.totalLines})
</elided_chars>
<output_tail>
${truncated.tail}
</output_tail>`);
  }

  if (output.hint) {
    parts.push(`<hint>\n${output.hint}\n</hint>`);
  } else if (output.timedOut) {
    parts.push(
      `<hint>\nThe command hit its timeout. Re-run with a narrower scope, redirect verbose output to a file, run long jobs in the background, or restart with a larger -T/--timeout.\n</hint>`,
    );
  }

  return {
    role: "user",
    content: parts.join("\n"),
    extra: {
      rawOutput,
      returncode: output.returncode,
      timestamp: Temporal.Now.instant().epochMilliseconds / 1000,
      exceptionInfo: output.exceptionInfo,
      ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(output.extra ?? {}),
      ...(output.images && output.images.length > 0
        ? { images: output.images }
        : {}),
    },
  };
}
