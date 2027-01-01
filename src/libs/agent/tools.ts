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
/**
 * Tool execution for the SWE agent. The action union lives in `types.ts`, the
 * permission gate in `policy.ts`, and the terminal previews in
 * `interactive.ts`; add or change a tool in all four places. Arguments arrive
 * as loosely typed JSON from the model, so `normalizeToolAction` is
 * deliberately forgiving about aliases and numeric strings. Execution failures
 * resolve as an `ExecutionOutput` with a nonzero returncode; only an abort
 * rejects.
 */
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { ToolDefinition } from "../types/index.ts";
import type {
  AgentAction,
  AgentEnvironment,
  EditAgentAction,
  ExecutionOutput,
  FetchAgentAction,
  FileAgentAction,
  FileTextEdit,
  ReadAgentAction,
  WriteAgentAction,
} from "./types.ts";

import {
  atomicWriteFile,
  createError,
  isEnoentError,
  x,
} from "../core/index.ts";
import {
  buildImageAttachment,
  IMAGE_MAX_BYTES,
  IMAGE_MIME_BY_EXT,
  loadImageFromFile,
  normalizeImageMime,
  normalizeMimeType,
  readBoundedResponseBody,
} from "./images.ts";
import { resolveToolPath } from "./policy.ts";
import { DEFAULT_BASH_TOOL_NAME } from "./templates.ts";

export const BASH_TOOL_NAME = DEFAULT_BASH_TOOL_NAME;
export const READ_TOOL_NAME = "read";
export const EDIT_TOOL_NAME = "edit";
export const WRITE_TOOL_NAME = "write";
export const FETCH_TOOL_NAME = "fetch";

export const MAX_BASH_TIMEOUT_SEC = 24 * 3600;
export const DEFAULT_FETCH_TIMEOUT_SEC = 30;
export const MAX_FETCH_TIMEOUT_SEC = 120;
// Fetch applies independent caps: bytes downloaded, then characters returned.
// Image attachments use their own, larger download cap.
export const FETCH_MAX_DOWNLOAD_BYTES = 1024 * 1024; // 1 MiB
export const FETCH_IMAGE_MAX_DOWNLOAD_BYTES = IMAGE_MAX_BYTES; // 20 MiB
export const FETCH_MAX_OUTPUT_CHARS = 50 * 1024; // 50 KB
// Read caps bound the text returned per call, not the file size; a large file
// is read in offset/limit slices.
export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 50 * 1024;
export const READ_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES;
export const EDIT_DIFF_MAX_CHARS = 3000;

// Models emit several spellings for one argument (file_path, old_string, ...).
// Rewriting to the canonical name before validation keeps one vocabulary in
// schemas and error text; a canonical field wins over its alias.
const PATH_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  file_path: "path",
  filePath: "path",
  filename: "path",
  file: "path",
  absolute_path: "path",
});

const BASH_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  cmd: "command",
  script: "command",
  timeout_seconds: "timeout",
  timeoutSeconds: "timeout",
  timeout_sec: "timeout",
});

const READ_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ...PATH_ALIASES,
  start_line: "offset",
  line: "offset",
  lines: "limit",
  max_lines: "limit",
});

const EDIT_FIELD_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  old_string: "oldText",
  new_string: "newText",
  old_str: "oldText",
  new_str: "newText",
  old: "oldText",
  new: "newText",
});

const WRITE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ...PATH_ALIASES,
  contents: "content",
  text: "content",
  data: "content",
});

const FETCH_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  uri: "url",
  href: "url",
  link: "url",
  timeout_seconds: "timeout",
  timeoutSeconds: "timeout",
  timeout_sec: "timeout",
});

function aliasRecord(
  input: Record<string, unknown>,
  map: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  for (const [from, to] of Object.entries(map)) {
    if (from in out && !(to in out)) {
      out[to] = out[from];
    }
    if (from in out) {
      delete out[from];
    }
  }
  return out;
}

function asPositiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return "invalid";
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function formatMissingParamsError(
  tool: string,
  given: Record<string, unknown>,
  params: Record<string, string>,
  required: string[],
): string | null {
  const missing = required.filter(
    (name) =>
      given[name] === undefined ||
      given[name] === null ||
      (typeof given[name] === "string" && given[name] === ""),
  );
  if (missing.length === 0) return null;

  const unknown = Object.keys(given).filter((k) => !(k in params));
  const expected = Object.entries(params)
    .map(
      ([name, type]) =>
        `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`,
    )
    .join(", ");

  return (
    `${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
    (unknown.length > 0
      ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.`
      : "") +
    ` ${tool} takes: ${expected}.`
  );
}

/**
 * Tool schemas for the active endpoint family: Responses-style definitions are
 * flat while chat-style ones nest under `function`. Descriptions are
 * model-facing and mirror the prose in `templates.ts` and `docs/config.md`;
 * image wording depends on the session's image support.
 */
export function buildToolDefinitions(
  endpoint: string,
  options: { defaultTimeoutSec?: number; imageSupport?: boolean } = {},
): ToolDefinition[] {
  const timeoutNote =
    options.defaultTimeoutSec !== undefined
      ? ` Stopped after ${options.defaultTimeoutSec}s unless timeout is set.`
      : "";
  const readImageNote = options.imageSupport
    ? " For supported image files (png, jpg/jpeg, gif, webp), attaches the image for visual inspection."
    : " Image support is disabled; image files return metadata only.";
  const fetchImageNote = options.imageSupport
    ? " For supported image URLs (png, jpg/jpeg, gif, webp, up to 20MB), attaches the image for visual inspection."
    : "";

  const specs = [
    {
      name: BASH_TOOL_NAME,
      description:
        `Execute a shell command in a fresh subshell (cd and env changes do not persist).${timeoutNote} ` +
        `Output over the limit keeps 1/3 head and 2/3 tail on line boundaries and saves the full log to a file.`,
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The shell command to execute.",
          },
          timeout: {
            type: "number",
            description: "Optional per-command timeout in seconds.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
    {
      name: READ_TOOL_NAME,
      description: `Read a UTF-8 text file with 1-based line numbers (up to ${READ_MAX_LINES} lines or ${Math.floor(READ_MAX_BYTES / 1024)}KB per call; use offset/limit for more).${readImageNote}`,
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Path to the file to read (relative to cwd or absolute).",
          },
          offset: {
            type: "number",
            description: "Optional 1-based starting line number.",
          },
          limit: {
            type: "number",
            description: "Optional maximum number of lines to return.",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: EDIT_TOOL_NAME,
      description:
        "Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file; edits must not overlap. Put all changes to one file in a single call. Returns the changed lines with line numbers.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Path to the file to edit (relative to cwd or absolute).",
          },
          edits: {
            type: "array",
            description: "List of non-overlapping exact replacements.",
            items: {
              type: "object",
              properties: {
                oldText: { type: "string" },
                newText: { type: "string" },
              },
              required: ["oldText", "newText"],
              additionalProperties: false,
            },
          },
        },
        required: ["path", "edits"],
        additionalProperties: false,
      },
    },
    {
      name: WRITE_TOOL_NAME,
      description:
        "Create or overwrite a UTF-8 text file (creating parent directories as needed). Reports lines and bytes written.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Path to the file to write (relative to cwd or absolute).",
          },
          content: {
            type: "string",
            description: "Full UTF-8 file content to write.",
          },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
    {
      name: FETCH_TOOL_NAME,
      description: `Fetch an HTTP or HTTPS URL via GET and return its status, content type, and decoded text body (HTML is converted to readable plain text unless raw=true).${fetchImageNote}`,
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The http:// or https:// URL to fetch.",
          },
          raw: {
            type: "boolean",
            description:
              "Optional; if true, return raw response text without HTML-to-text conversion.",
          },
          timeout: {
            type: "number",
            description: `Optional request timeout in seconds (default ${DEFAULT_FETCH_TIMEOUT_SEC}, max ${MAX_FETCH_TIMEOUT_SEC}).`,
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
  ];

  if (endpoint === "responses" || endpoint === "openrouter-responses") {
    return specs.map((s) => ({
      type: "function" as const,
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    }));
  }

  return specs.map((s) => ({
    type: "function" as const,
    function: {
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    },
  }));
}

export interface NormalizedToolActionResult {
  action?: AgentAction;
  error?: string;
}

/**
 * Turns raw model arguments into a typed `AgentAction`, or an error string.
 * Errors stay strings instead of throwing so `query` can build a `FormatError`
 * that keeps the assistant turn. Aliases are forgiven, numbers may arrive as
 * numeric strings, timeouts are clamped to their caps, read ranges are floored,
 * and the flat oldText/newText edit form is accepted as a one-edit batch.
 */
export function normalizeToolAction(
  rawToolName: string,
  parsedArgs: Record<string, unknown>,
  toolCallId: string,
): NormalizedToolActionResult {
  const name = rawToolName.trim().toLowerCase();

  if (name === BASH_TOOL_NAME) {
    const args = aliasRecord(parsedArgs, BASH_ALIASES);
    const err = formatMissingParamsError(
      BASH_TOOL_NAME,
      args,
      { command: "string", timeout: "seconds" },
      ["command"],
    );
    if (err) return { error: err };
    if (typeof args["command"] !== "string" || !args["command"].trim()) {
      return {
        error: `${BASH_TOOL_NAME}: parameter "command" must be a non-empty string.`,
      };
    }
    let timeoutSec: number | undefined;
    if (args["timeout"] !== undefined) {
      const parsedTimeout = asPositiveNumber(args["timeout"]);
      if (parsedTimeout === undefined) {
        return {
          error: `${BASH_TOOL_NAME}: invalid timeout "${String(args["timeout"])}". Give a positive number of seconds.`,
        };
      }
      timeoutSec = Math.min(parsedTimeout, MAX_BASH_TIMEOUT_SEC);
    }
    return {
      action: {
        toolName: BASH_TOOL_NAME,
        toolCallId,
        command: args["command"].trim(),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      },
    };
  }

  if (name === READ_TOOL_NAME) {
    const args = aliasRecord(parsedArgs, READ_ALIASES);
    const err = formatMissingParamsError(
      READ_TOOL_NAME,
      args,
      {
        path: "string",
        offset: "first line, 1-based",
        limit: "number of lines",
      },
      ["path"],
    );
    if (err) return { error: err };
    if (typeof args["path"] !== "string" || !args["path"].trim()) {
      return {
        error: `${READ_TOOL_NAME}: parameter "path" must be a non-empty string.`,
      };
    }
    const filePath = args["path"].trim();
    const offset =
      args["offset"] !== undefined
        ? asPositiveNumber(args["offset"])
        : undefined;
    const limit =
      args["limit"] !== undefined ? asPositiveNumber(args["limit"]) : undefined;
    if (args["offset"] !== undefined && offset === undefined) {
      return {
        error: `${READ_TOOL_NAME}: invalid offset "${String(args["offset"])}". Give a positive 1-based line number.`,
      };
    }
    if (args["limit"] !== undefined && limit === undefined) {
      return {
        error: `${READ_TOOL_NAME}: invalid limit "${String(args["limit"])}". Give a positive number of lines.`,
      };
    }
    const flooredOffset = offset !== undefined ? Math.floor(offset) : undefined;
    const flooredLimit = limit !== undefined ? Math.floor(limit) : undefined;
    const rangeSuffix =
      flooredOffset !== undefined || flooredLimit !== undefined
        ? ` (offset=${flooredOffset ?? 1}${flooredLimit !== undefined ? `, limit=${flooredLimit}` : ""})`
        : "";
    return {
      action: {
        toolName: READ_TOOL_NAME,
        toolCallId,
        path: filePath,
        ...(flooredOffset !== undefined ? { offset: flooredOffset } : {}),
        ...(flooredLimit !== undefined ? { limit: flooredLimit } : {}),
        summary: `read ${filePath}${rangeSuffix}`,
      },
    };
  }

  if (name === EDIT_TOOL_NAME) {
    let args = aliasRecord(parsedArgs, PATH_ALIASES);
    args = aliasRecord(args, EDIT_FIELD_ALIASES);
    if (
      args["edits"] === undefined &&
      typeof args["oldText"] === "string" &&
      typeof args["newText"] === "string"
    ) {
      args["edits"] = [{ oldText: args["oldText"], newText: args["newText"] }];
      delete args["oldText"];
      delete args["newText"];
    }
    if (Array.isArray(args["edits"])) {
      args["edits"] = args["edits"].map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? aliasRecord(item as Record<string, unknown>, EDIT_FIELD_ALIASES)
          : item,
      );
    }
    const err = formatMissingParamsError(
      EDIT_TOOL_NAME,
      args,
      { path: "string", edits: "list of {oldText, newText}" },
      ["path", "edits"],
    );
    if (err) return { error: err };
    if (typeof args["path"] !== "string" || !args["path"].trim()) {
      return {
        error: `${EDIT_TOOL_NAME}: parameter "path" must be a non-empty string.`,
      };
    }
    if (!Array.isArray(args["edits"]) || args["edits"].length === 0) {
      return {
        error: `${EDIT_TOOL_NAME}: parameter "edits" must be a non-empty array of {oldText, newText}.`,
      };
    }
    const normalizedEdits: FileTextEdit[] = [];
    for (let i = 0; i < args["edits"].length; i++) {
      const entry = args["edits"][i] as Record<string, unknown> | undefined;
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry["oldText"] !== "string" ||
        typeof entry["newText"] !== "string"
      ) {
        return {
          error: `${EDIT_TOOL_NAME}: edits[${i}] must be an object with string "oldText" and "newText".`,
        };
      }
      if (entry["oldText"] === "") {
        return {
          error: `${EDIT_TOOL_NAME}: edits[${i}].oldText must not be empty.`,
        };
      }
      normalizedEdits.push({
        oldText: entry["oldText"],
        newText: entry["newText"],
      });
    }
    const filePath = args["path"].trim();
    return {
      action: {
        toolName: EDIT_TOOL_NAME,
        toolCallId,
        path: filePath,
        edits: normalizedEdits,
        summary: `edit ${filePath} (${normalizedEdits.length} replacement${normalizedEdits.length === 1 ? "" : "s"})`,
      },
    };
  }

  if (name === WRITE_TOOL_NAME) {
    const args = aliasRecord(parsedArgs, WRITE_ALIASES);
    const err = formatMissingParamsError(
      WRITE_TOOL_NAME,
      args,
      { path: "string", content: "string" },
      ["path", "content"],
    );
    if (err) return { error: err };
    if (typeof args["path"] !== "string" || !args["path"].trim()) {
      return {
        error: `${WRITE_TOOL_NAME}: parameter "path" must be a non-empty string.`,
      };
    }
    if (typeof args["content"] !== "string") {
      return {
        error: `${WRITE_TOOL_NAME}: parameter "content" must be a string.`,
      };
    }
    const filePath = args["path"].trim();
    const lines = countLines(args["content"]);
    return {
      action: {
        toolName: WRITE_TOOL_NAME,
        toolCallId,
        path: filePath,
        content: args["content"],
        summary: `write ${filePath} (${lines} line${lines === 1 ? "" : "s"})`,
      },
    };
  }

  if (name === FETCH_TOOL_NAME) {
    const args = aliasRecord(parsedArgs, FETCH_ALIASES);
    const err = formatMissingParamsError(
      FETCH_TOOL_NAME,
      args,
      {
        url: "http:// or https:// URL",
        raw: "boolean",
        timeout: "seconds",
      },
      ["url"],
    );
    if (err) return { error: err };
    if (typeof args["url"] !== "string" || !args["url"].trim()) {
      return {
        error: `${FETCH_TOOL_NAME}: parameter "url" must be a non-empty string.`,
      };
    }
    const rawUrl = args["url"].trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return {
        error: `${FETCH_TOOL_NAME}: invalid URL "${rawUrl}". Provide a full http:// or https:// URL.`,
      };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return {
        error: `${FETCH_TOOL_NAME}: unsupported URL scheme "${parsedUrl.protocol}". Only http:// and https:// are allowed.`,
      };
    }
    const rawFlag = asOptionalBoolean(args["raw"]);
    if (rawFlag === "invalid") {
      return {
        error: `${FETCH_TOOL_NAME}: parameter "raw" must be a boolean.`,
      };
    }
    let timeoutSec: number | undefined;
    if (args["timeout"] !== undefined) {
      const parsedTimeout = asPositiveNumber(args["timeout"]);
      if (parsedTimeout === undefined) {
        return {
          error: `${FETCH_TOOL_NAME}: invalid timeout "${String(args["timeout"])}". Give a positive number of seconds.`,
        };
      }
      timeoutSec = Math.min(parsedTimeout, MAX_FETCH_TIMEOUT_SEC);
    }
    const flags: string[] = [];
    if (rawFlag) flags.push("raw");
    if (timeoutSec !== undefined) flags.push(`timeout=${timeoutSec}s`);
    const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
    return {
      action: {
        toolName: FETCH_TOOL_NAME,
        toolCallId,
        url: parsedUrl.toString(),
        ...(rawFlag !== undefined ? { raw: rawFlag } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        summary: `fetch ${parsedUrl.toString()}${suffix}`,
      },
    };
  }

  return {
    error: `Unknown tool "${rawToolName}". Available tools: ${BASH_TOOL_NAME}, ${READ_TOOL_NAME}, ${EDIT_TOOL_NAME}, ${WRITE_TOOL_NAME}, ${FETCH_TOOL_NAME}.`,
  };
}

/**
 * Model-facing diff rebuilt from the original snapshot; the hunk list is
 * truncated at `EDIT_DIFF_MAX_CHARS`. `-` and before-context lines number the
 * original snapshot; `+` and after-context lines number the post-edit text, so
 * every hunk applies the cumulative shift of earlier edits.
 */
function buildEditDiff(
  original: string,
  matches: Array<{ start: number; end: number; newText: string }>,
): string {
  const normOrig = original.replace(/\r\n/g, "\n");
  const hunks: string[] = [];
  let charShift = 0;

  for (const m of matches) {
    const beforeOrig = original.slice(0, m.start).replace(/\r\n/g, "\n");
    const oldChunk = original.slice(m.start, m.end).replace(/\r\n/g, "\n");
    const newChunk = m.newText.replace(/\r\n/g, "\n");
    const startLine = beforeOrig.split("\n").length;
    const oldLines = oldChunk.split("\n");
    const newLines = newChunk.split("\n");

    const origLines = normOrig.split("\n");
    const ctxBeforeStart = Math.max(0, startLine - 3);
    const hunkLines: string[] = [];
    for (let ln = ctxBeforeStart; ln < startLine - 1; ln++) {
      hunkLines.push(`  ${ln + 1}: ${origLines[ln] ?? ""}`);
    }
    for (let i = 0; i < oldLines.length; i++) {
      hunkLines.push(`- ${startLine + i}: ${oldLines[i]}`);
    }
    for (let i = 0; i < newLines.length; i++) {
      hunkLines.push(`+ ${startLine + i + charShift}: ${newLines[i]}`);
    }
    const ctxAfterStart = startLine - 1 + oldLines.length;
    const ctxAfterEnd = Math.min(origLines.length, ctxAfterStart + 2);
    for (let ln = ctxAfterStart; ln < ctxAfterEnd; ln++) {
      hunkLines.push(
        `  ${ln + 1 + charShift + (newLines.length - oldLines.length)}: ${origLines[ln] ?? ""}`,
      );
    }
    charShift += newLines.length - oldLines.length;
    hunks.push(hunkLines.join("\n"));
  }

  const combined = hunks.join("\n...\n");
  if (combined.length <= EDIT_DIFF_MAX_CHARS) {
    return combined;
  }
  return `${combined.slice(0, EDIT_DIFF_MAX_CHARS)}\n[... diff truncated; read the file to see the rest]`;
}

function findExactMatch(
  haystack: string,
  needle: string,
): { start: number; end: number; count: number } {
  const firstIdx = haystack.indexOf(needle);
  if (firstIdx === -1) {
    return { start: -1, end: -1, count: 0 };
  }
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += Math.max(1, needle.length);
  }
  return { start: firstIdx, end: firstIdx + needle.length, count };
}

/**
 * Reads a UTF-8 text file for the model. Lines are numbered from 1 and CRLF is
 * normalized to LF; NUL bytes mean binary and are refused. Output is capped by
 * both lines and bytes, and a footer names the next offset when the rest was
 * not shown. An offset past EOF is a normal result. Image extensions take a
 * separate path: metadata when image support is off, an attachment when the
 * format is supported, and a notice for recognized formats the model cannot
 * take (`.bmp`).
 */
async function executeReadTool(
  action: ReadAgentAction,
  cwd: string,
  options: { imageSupport?: boolean } = {},
): Promise<ExecutionOutput> {
  const rawPath = action.path;
  const resolved = resolveToolPath(cwd, rawPath);

  try {
    const info = await stat(resolved);
    if (info.isDirectory()) {
      return {
        output: "",
        returncode: 1,
        exceptionInfo: `Cannot read "${rawPath}": path is a directory.`,
      };
    }

    const ext = path.extname(resolved).toLowerCase();
    if (ext in IMAGE_MIME_BY_EXT) {
      const mime = IMAGE_MIME_BY_EXT[ext]!;
      if (!options.imageSupport) {
        return {
          output: `Image ${rawPath} [${mime}] (image content is not supported in text-only SWE mode).`,
          returncode: 0,
          exceptionInfo: "",
        };
      }

      const loaded = await loadImageFromFile(resolved, {
        maxBytes: READ_IMAGE_MAX_BYTES,
        sourceLabel: rawPath,
      });
      if (!loaded.ok) {
        if (loaded.code === "UNSUPPORTED_FORMAT") {
          return {
            output: loaded.message,
            returncode: 0,
            exceptionInfo: "",
          };
        }
        return {
          output: "",
          returncode: 1,
          exceptionInfo: loaded.message,
        };
      }
      return {
        output: `Image ${rawPath} [${loaded.attachment.mimeType}] (${loaded.attachment.bytes} bytes) attached.`,
        returncode: 0,
        exceptionInfo: "",
        images: [loaded.attachment],
      };
    }

    const rawBuf = await readFile(resolved);
    if (rawBuf.includes(0)) {
      return {
        output: "",
        returncode: 1,
        exceptionInfo: `Cannot read "${rawPath}": file appears to be binary (${rawBuf.length} bytes).`,
      };
    }

    const text = rawBuf.toString("utf-8").replace(/\r\n/g, "\n");
    const lines = text.split("\n");
    const totalLines =
      lines.length > 0 && lines[lines.length - 1] === ""
        ? lines.length - 1
        : lines.length;
    const offset =
      action.offset !== undefined && action.offset >= 1
        ? Math.floor(action.offset)
        : 1;
    const limit =
      action.limit !== undefined && action.limit >= 1
        ? Math.min(Math.floor(action.limit), READ_MAX_LINES)
        : READ_MAX_LINES;

    if (offset > Math.max(1, totalLines)) {
      return {
        output: `(File "${rawPath}" has ${totalLines} lines; requested offset ${offset} is past EOF.)`,
        returncode: 0,
        exceptionInfo: "",
      };
    }

    const startIdx = offset - 1;
    const endIdx = Math.min(totalLines, startIdx + limit);
    const outLines: string[] = [];
    let usedBytes = 0;
    let stoppedEarly = false;
    let lastLineShown = startIdx;

    for (let i = startIdx; i < endIdx; i++) {
      const formatted = `${i + 1}: ${lines[i] ?? ""}`;
      const lineBytes = Buffer.byteLength(formatted, "utf-8") + 1;
      if (outLines.length > 0 && usedBytes + lineBytes > READ_MAX_BYTES) {
        stoppedEarly = true;
        break;
      }
      outLines.push(formatted);
      usedBytes += lineBytes;
      lastLineShown = i + 1;
    }

    let output = outLines.join("\n");
    if (lastLineShown < totalLines) {
      const nextOffset = lastLineShown + 1;
      const reason = stoppedEarly
        ? `byte limit (${Math.floor(READ_MAX_BYTES / 1024)}KB) reached`
        : `showing lines ${offset}-${lastLineShown} of ${totalLines}`;
      output += `\n\n[... ${reason}. Use read with offset=${nextOffset} to continue.]`;
    }
    return { output, returncode: 0, exceptionInfo: "" };
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        output: "",
        returncode: 1,
        exceptionInfo: `File not found: "${rawPath}".`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      output: "",
      returncode: 1,
      exceptionInfo: `Failed to read "${rawPath}": ${msg}`,
    };
  }
}

/**
 * Exact text replacement in one file. Every `oldText` must match exactly once
 * in the original snapshot and matches must not overlap; all validation
 * happens before the write, so a rejected edit leaves the file untouched.
 * Matching is CRLF-aware (an LF-only oldText is adapted to a CRLF file) and
 * replacements are applied back-to-front so the original offsets stay valid.
 * The write is an atomic overwrite, so the previous content is not backed up.
 * Returns a model-facing line diff.
 */
async function executeEditTool(
  action: EditAgentAction,
  cwd: string,
): Promise<ExecutionOutput> {
  const rawPath = action.path;
  const resolved = resolveToolPath(cwd, rawPath);
  const edits = action.edits;

  try {
    const rawContent = await readFile(resolved, "utf-8");
    const fileUsesCrlf = rawContent.includes("\r\n");

    const resolvedMatches: Array<{
      start: number;
      end: number;
      newText: string;
    }> = [];

    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i]!;
      let needle = edit.oldText;
      let newText = edit.newText;
      if (fileUsesCrlf && !needle.includes("\r\n") && needle.includes("\n")) {
        needle = needle.replace(/\n/g, "\r\n");
        newText = newText.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      }
      const match = findExactMatch(rawContent, needle);
      if (match.count === 0) {
        return {
          output: "",
          returncode: 1,
          exceptionInfo: `edit failed on "${rawPath}": edits[${i}].oldText did not match any text in the file. Read the file to verify exact whitespace and content.`,
        };
      }
      if (match.count > 1) {
        return {
          output: "",
          returncode: 1,
          exceptionInfo: `edit failed on "${rawPath}": edits[${i}].oldText matched ${match.count} times. Include more surrounding context so it matches exactly once.`,
        };
      }
      resolvedMatches.push({
        start: match.start,
        end: match.end,
        newText,
      });
    }

    resolvedMatches.sort((a, b) => a.start - b.start);
    for (let i = 1; i < resolvedMatches.length; i++) {
      if (resolvedMatches[i]!.start < resolvedMatches[i - 1]!.end) {
        return {
          output: "",
          returncode: 1,
          exceptionInfo: `edit failed on "${rawPath}": edits overlap. Combine overlapping changes into a single replacement.`,
        };
      }
    }

    // Apply replacements from back to front so offsets stay exact
    let updated = rawContent;
    for (let i = resolvedMatches.length - 1; i >= 0; i--) {
      const m = resolvedMatches[i]!;
      updated = updated.slice(0, m.start) + m.newText + updated.slice(m.end);
    }

    await atomicWriteFile(resolved, updated);
    const diff = buildEditDiff(rawContent, resolvedMatches);
    return {
      output: `Edited ${rawPath} (${resolvedMatches.length} replacement${resolvedMatches.length === 1 ? "" : "s"}). Changed lines (- old, + new):\n${diff}`,
      returncode: 0,
      exceptionInfo: "",
    };
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        output: "",
        returncode: 1,
        exceptionInfo: `File not found: "${rawPath}". Use write to create a new file.`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      output: "",
      returncode: 1,
      exceptionInfo: `Failed to edit "${rawPath}": ${msg}`,
    };
  }
}

/**
 * Creates or overwrites a file, creating parent directories. This is a silent
 * atomic overwrite: existing content is not backed up, and any confirmation
 * already happened in the policy layer.
 */
async function executeWriteTool(
  action: WriteAgentAction,
  cwd: string,
): Promise<ExecutionOutput> {
  const rawPath = action.path;
  const resolved = resolveToolPath(cwd, rawPath);
  const content = action.content;

  try {
    await mkdir(path.dirname(resolved), { recursive: true });
    await atomicWriteFile(resolved, content);
    const lines = countLines(content);
    const bytes = Buffer.byteLength(content, "utf-8");
    return {
      output: `Wrote ${rawPath} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).`,
      returncode: 0,
      exceptionInfo: "",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      output: "",
      returncode: 1,
      exceptionInfo: `Failed to write "${rawPath}": ${msg}`,
    };
  }
}

export async function executeFileTool(
  action: FileAgentAction,
  cwd: string,
  options: { imageSupport?: boolean } = {},
): Promise<ExecutionOutput> {
  switch (action.toolName) {
    case READ_TOOL_NAME:
      return await executeReadTool(action, cwd, options);
    case EDIT_TOOL_NAME:
      return await executeEditTool(action, cwd);
    case WRITE_TOOL_NAME:
      return await executeWriteTool(action, cwd);
  }
}

function createAbortError(): Error {
  let msg = "Processing aborted.";
  try {
    msg = x.a.s.e.lcli.processingAborted;
  } catch {
    /* AppState may not be initialized in standalone unit tests */
  }
  return createError(msg, {
    code: "ABORT_ERR",
    immediateExitCode: false,
  });
}

function getTelocityUserAgent(): string {
  try {
    return `telocity/${x.a.P_VERSION}`;
  } catch {
    return "telocity";
  }
}

function decodeHtmlEntities(text: string): string {
  const named: Readonly<Record<string, string>> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const cp = Number.parseInt(entity.slice(2), 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (entity.startsWith("#")) {
        const cp = Number.parseInt(entity.slice(1), 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      return named[entity.toLowerCase()] ?? match;
    },
  );
}

/**
 * Best-effort HTML-to-text: strips comments, script/style/head/svg, turns
 * headings and list items into markdown-ish lines, decodes a small set of named
 * entities plus numeric references, and collapses whitespace. This is a regex
 * pass, not a parser: table layout, inline formatting, and whitespace inside
 * `<pre>` are lost. Whether conversion runs at all is the caller's `raw` flag
 * in `executeFetchTool`.
 */
export function extractTextFromHtml(html: string): {
  title?: string;
  text: string;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim()
    : undefined;

  let body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi,
      "",
    )
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

  body = body
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, level: string) => {
      const hashes = "#".repeat(Math.min(6, Math.max(1, Number(level))));
      return `\n\n${hashes} `;
    })
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n---\n")
    .replace(
      /<\/(?:p|div|section|article|main|header|footer|nav|aside|tr|table|pre|blockquote|ul|ol|dl|dt|dd)>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, "");

  const decoded = decodeHtmlEntities(body)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    ...(title ? { title } : {}),
    text: decoded,
  };
}

function isBinaryContentType(contentType: string): boolean {
  const mime = normalizeMimeType(contentType);
  if (!mime) return false;
  if (mime === "image/svg+xml") return false;
  if (
    mime.startsWith("image/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime.startsWith("font/")
  ) {
    return true;
  }
  return (
    mime === "application/octet-stream" ||
    mime === "application/pdf" ||
    mime === "application/zip" ||
    mime === "application/gzip" ||
    mime === "application/x-gzip" ||
    mime === "application/x-tar" ||
    mime === "application/wasm"
  );
}

function decodeBufferWithContentType(buf: Buffer, contentType: string): string {
  const match = /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType);
  const charset = match?.[1]?.trim();
  if (charset) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(buf);
    } catch {
      /* fall back to utf-8 */
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

export interface ExecuteFetchToolOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxDownloadBytes?: number;
  maxImageDownloadBytes?: number;
  maxOutputChars?: number;
  imageSupport?: boolean;
}

/**
 * GET fetch for the model. The URL was validated in `normalizeToolAction`; a
 * redirect landing on another scheme is re-checked here. HTML is reduced to
 * readable text unless `raw` is set, the charset comes from `Content-Type`
 * (falling back to UTF-8), and bodies that look binary are summarized instead
 * of dumped. Downloads and rendered text have separate caps; a supported image
 * response is attached when the session has image support, and an oversized
 * image is refused. Non-2xx still returns the body with a nonzero returncode.
 * An abort rejects (the only throwing path); a timeout resolves `timedOut`.
 */
export async function executeFetchTool(
  action: FetchAgentAction,
  options: ExecuteFetchToolOptions = {},
): Promise<ExecutionOutput> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const timeoutSec = action.timeoutSec ?? DEFAULT_FETCH_TIMEOUT_SEC;
  const maxDownloadBytes = options.maxDownloadBytes ?? FETCH_MAX_DOWNLOAD_BYTES;
  const maxImageDownloadBytes =
    options.maxImageDownloadBytes ?? FETCH_IMAGE_MAX_DOWNLOAD_BYTES;
  const maxOutputChars = options.maxOutputChars ?? FETCH_MAX_OUTPUT_CHARS;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchFn(action.url, {
      method: "GET",
      redirect: "follow",
      signal: combinedSignal,
      headers: {
        "User-Agent": getTelocityUserAgent(),
        Accept:
          "text/markdown, text/plain;q=0.9, text/html;q=0.8, application/json;q=0.8, */*;q=0.5",
      },
    });

    const finalUrl = response.url || action.url;
    try {
      const parsedFinal = new URL(finalUrl);
      if (
        parsedFinal.protocol !== "http:" &&
        parsedFinal.protocol !== "https:"
      ) {
        return {
          output: "",
          returncode: 1,
          exceptionInfo: `Fetch redirected to unsupported URL scheme "${parsedFinal.protocol}".`,
        };
      }
    } catch {
      /* ignore empty/mock response.url */
    }

    const contentType = response.headers?.get("content-type") ?? "";
    const mime = normalizeMimeType(contentType);
    const statusLine = response.statusText
      ? `${response.status} ${response.statusText}`
      : String(response.status);
    const supportedImageMime =
      options.imageSupport && response.ok
        ? normalizeImageMime(mime)
        : undefined;

    if (supportedImageMime) {
      const { buffer, truncated: downloadTruncated } =
        await readBoundedResponseBody(response, maxImageDownloadBytes);
      const headerLines = [
        finalUrl !== action.url
          ? `URL: ${finalUrl} (redirected from ${action.url})`
          : `URL: ${finalUrl}`,
        `Status: ${statusLine}`,
        ...(contentType ? [`Content-Type: ${contentType}`] : []),
      ];
      if (downloadTruncated) {
        return {
          output: `${headerLines.join("\n")}\n\n[Image exceeds ${Math.floor(maxImageDownloadBytes / (1024 * 1024))}MB limit and was not attached.]`,
          returncode: 1,
          exceptionInfo: `Image at "${finalUrl}" exceeds the ${Math.floor(maxImageDownloadBytes / (1024 * 1024))}MB limit.`,
        };
      }
      const attachment = buildImageAttachment(
        buffer,
        supportedImageMime,
        finalUrl,
      );
      return {
        output: `${headerLines.join("\n")}\n\nImage ${finalUrl} [${supportedImageMime}] (${buffer.length} bytes) attached.`,
        returncode: 0,
        exceptionInfo: "",
        images: [attachment],
      };
    }

    const { buffer, truncated: downloadTruncated } =
      await readBoundedResponseBody(response, maxDownloadBytes);

    const headerLines = [
      finalUrl !== action.url
        ? `URL: ${finalUrl} (redirected from ${action.url})`
        : `URL: ${finalUrl}`,
      `Status: ${statusLine}`,
      ...(contentType ? [`Content-Type: ${contentType}`] : []),
    ];

    if (isBinaryContentType(contentType) || buffer.includes(0)) {
      const isUnsupportedImage =
        options.imageSupport && mime.startsWith("image/");
      const bodyNotice = isUnsupportedImage
        ? `[Image ${finalUrl} [${mime}] (${buffer.length} bytes${downloadTruncated ? ", truncated at download limit" : ""}) cannot be attached visually (supported formats: png, jpg/jpeg, gif, webp).]`
        : `[Binary response (${buffer.length} bytes${downloadTruncated ? ", truncated at download limit" : ""}) cannot be displayed as text.]`;
      const summary = `${headerLines.join("\n")}\n\n${bodyNotice}`;
      return {
        output: summary,
        returncode: response.ok ? 0 : 1,
        exceptionInfo: response.ok
          ? ""
          : `HTTP ${statusLine} while fetching "${action.url}".`,
      };
    }

    const rawText = decodeBufferWithContentType(buffer, contentType);
    const isHtml = mime === "text/html" || mime === "application/xhtml+xml";

    let bodyText: string;
    if (isHtml && !action.raw) {
      const extracted = extractTextFromHtml(rawText);
      if (extracted.title) {
        headerLines.push(`Title: ${extracted.title}`);
      }
      bodyText = extracted.text;
    } else {
      bodyText = rawText.replace(/\r\n?/g, "\n");
    }

    const truncationNotes: string[] = [];
    if (bodyText.length > maxOutputChars) {
      bodyText = bodyText.slice(0, maxOutputChars);
      truncationNotes.push(
        `output truncated at ${Math.floor(maxOutputChars / 1024)}KB`,
      );
    }
    if (downloadTruncated) {
      truncationNotes.push(
        `download stopped at ${Math.floor(maxDownloadBytes / 1024)}KB limit`,
      );
    }
    if (truncationNotes.length > 0) {
      bodyText += `\n\n[... ${truncationNotes.join("; ")}.]`;
    }

    const output = `${headerLines.join("\n")}\n\n${bodyText}`;
    if (!response.ok) {
      return {
        output,
        returncode: 1,
        exceptionInfo: `HTTP ${statusLine} while fetching "${action.url}".`,
      };
    }

    return {
      output,
      returncode: 0,
      exceptionInfo: "",
    };
  } catch (err) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    if (
      timeoutSignal.aborted ||
      (err instanceof Error && err.name === "TimeoutError")
    ) {
      return {
        output: "",
        returncode: 1,
        exceptionInfo: `Fetch timed out after ${timeoutSec}s for "${action.url}".`,
        timedOut: true,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      output: "",
      returncode: 1,
      exceptionInfo: `Failed to fetch "${action.url}": ${msg}`,
    };
  }
}

export interface ToolExecutionContext {
  cwd: string;
  env: AgentEnvironment;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  imageSupport?: boolean;
}

/**
 * Dispatches one action to its tool. `bash` goes to the environment (see
 * `LocalEnvironment`); file tools resolve paths against `cwd` and do their own
 * I/O. No permission check runs here: gating is the caller's job
 * (`evaluateActionPermission`), and paths are resolved again at execution, so a
 * policy decision is advisory. Failures resolve in the output; only an abort
 * rejects.
 */
export async function executeTool(
  action: AgentAction,
  ctx: ToolExecutionContext,
): Promise<ExecutionOutput> {
  switch (action.toolName) {
    case BASH_TOOL_NAME:
      return await ctx.env.execute(action, {
        signal: ctx.signal,
        ...(action.timeoutSec !== undefined
          ? { timeoutSec: action.timeoutSec }
          : {}),
      });
    case READ_TOOL_NAME:
    case EDIT_TOOL_NAME:
    case WRITE_TOOL_NAME:
      return await executeFileTool(action, ctx.cwd, {
        imageSupport: ctx.imageSupport,
      });
    case FETCH_TOOL_NAME:
      return await executeFetchTool(action, {
        signal: ctx.signal,
        fetchImpl: ctx.fetchImpl,
        imageSupport: ctx.imageSupport,
      });
  }
}
