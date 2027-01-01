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
import type { ChildProcess } from "node:child_process";

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  AgentEnvironment,
  AgentExecuteOptions,
  ExecutionOutput,
  LocalEnvironmentConfig,
  ShellCommand,
  ShellKind,
  ShellSpec,
} from "./types.ts";

import { createError, x } from "../core/index.ts";

export const DEFAULT_ENV_VARS: Readonly<Record<string, string>> = Object.freeze(
  {
    PAGER: "cat",
    MANPAGER: "cat",
    GIT_PAGER: "cat",
    LESS: "-R",
    PIP_PROGRESS_BAR: "off",
    TQDM_DISABLE: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    GIT_TERMINAL_PROMPT: "0",
  },
);

const DEFAULT_TIMEOUT_SEC = 30;
const DEFAULT_MAX_CAPTURE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of Linux SigIgn mask
const STOP_GRACE_MS = 2000;
let posixLogCounter = 0;

type AvailabilityChecker = (filePath: string) => boolean;

function isExecutableAvailable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rewrites a Git Bash/MSYS drive path (`/c/work/file`) to its Windows form when
 * that literal path does not exist on the host. The existence probe is what
 * keeps a real POSIX path untouched; it tests the input path, not the converted
 * one. Only single-letter drive forms are handled, and only on win32.
 */
export function normalizeWindowsMsysPath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
  isAvailable: AvailabilityChecker = isExecutableAvailable,
): string {
  if (platform !== "win32" || !inputPath) {
    return inputPath;
  }
  const match = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(inputPath);
  if (!match || isAvailable(inputPath)) {
    return inputPath;
  }
  const drive = match[1]!.toUpperCase();
  const rest = (match[2] ?? "").replace(/\//g, "\\");
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

function findOnPath(
  executableName: string,
  envPath: string | undefined,
  platform: NodeJS.Platform,
  isAvailable: AvailabilityChecker = isExecutableAvailable,
): string | null {
  if (!envPath) return null;
  const separator = platform === "win32" ? ";" : ":";
  const dirs = envPath.split(separator).filter(Boolean);
  for (const dir of dirs) {
    const candidate =
      platform === "win32"
        ? path.win32.join(dir, executableName)
        : path.posix.join(dir, executableName);
    if (isAvailable(candidate)) {
      return candidate;
    }
  }
  return null;
}

function upgradeGitBashWrapper(
  candidate: string,
  isAvailable: AvailabilityChecker,
): string {
  const match = /^(.*)[\\/]bin[\\/](bash|sh)\.exe$/i.exec(candidate);
  if (!match) return candidate;
  const prefix = match[1]!;
  if (/[\\/]usr$/i.test(prefix)) {
    return candidate;
  }
  const upgraded = path.win32.join(prefix, "usr", "bin", `${match[2]!}.exe`);
  return isAvailable(upgraded) ? upgraded : candidate;
}

/**
 * Finds the executable for a POSIX shell reference on Windows. Probe order: the
 * literal path (with or without `.exe`), Git's `EXEPATH` root, `PATH`, then the
 * standard Git for Windows install roots. A Git `bin\bash.exe` wrapper is
 * upgraded to `usr\bin\bash.exe`, and `usr\bin` entries win over other PATH
 * matches, which avoids both the wrapper and the WSL launcher in `System32`.
 */
export function resolveWindowsPosixShell(
  shellRef: string,
  env: NodeJS.ProcessEnv = process.env,
  isAvailable: AvailabilityChecker = isExecutableAvailable,
): string | null {
  const trimmed = shellRef.trim();
  if (!trimmed) return null;

  const rawBase = trimmed.replace(/^.*[\\/]/, "").toLowerCase();
  if (!rawBase) return null;
  const exeName = rawBase.endsWith(".exe") ? rawBase : `${rawBase}.exe`;

  // 1. Direct existing path (or existing path with .exe suffix)
  if (isAvailable(trimmed)) {
    return upgradeGitBashWrapper(trimmed, isAvailable);
  }
  if (
    !trimmed.toLowerCase().endsWith(".exe") &&
    isAvailable(`${trimmed}.exe`)
  ) {
    return upgradeGitBashWrapper(`${trimmed}.exe`, isAvailable);
  }

  // 2. Git Bash sets EXEPATH to the Git root (e.g. C:\Program Files\Git)
  const exePathRoot = env["EXEPATH"];
  if (exePathRoot) {
    const usrBin = path.win32.join(exePathRoot, "usr", "bin", exeName);
    if (isAvailable(usrBin)) return usrBin;
    const bin = path.win32.join(exePathRoot, "bin", exeName);
    if (isAvailable(bin)) return upgradeGitBashWrapper(bin, isAvailable);
  }

  // 3. Search PATH, preferring Git/MSYS2 usr\bin over bin wrappers and legacy WSL System32\bash.exe
  const pathVar = env["PATH"] ?? env["Path"];
  if (pathVar) {
    const dirs = pathVar.split(";").filter(Boolean);
    const usrBinMatches: string[] = [];
    const otherMatches: string[] = [];
    const systemMatches: string[] = [];

    for (const dir of dirs) {
      const candidate = path.win32.join(dir, exeName);
      if (!isAvailable(candidate)) continue;
      const upgraded = upgradeGitBashWrapper(candidate, isAvailable);
      const lower = upgraded.toLowerCase();
      if (lower.includes("\\system32\\") || lower.includes("\\windowsapps\\")) {
        systemMatches.push(upgraded);
      } else if (lower.includes("\\usr\\bin\\")) {
        usrBinMatches.push(upgraded);
      } else {
        otherMatches.push(upgraded);
      }
    }

    if (usrBinMatches[0]) return usrBinMatches[0];
    if (otherMatches[0]) return otherMatches[0];
    if (systemMatches[0]) return systemMatches[0];
  }

  // 4. Well-known Git for Windows installation locations
  const standardRoots = [
    env["ProgramFiles"] ? path.win32.join(env["ProgramFiles"], "Git") : null,
    env["ProgramFiles(x86)"]
      ? path.win32.join(env["ProgramFiles(x86)"], "Git")
      : null,
    env["LocalAppData"]
      ? path.win32.join(env["LocalAppData"], "Programs", "Git")
      : null,
  ].filter((root): root is string => Boolean(root));

  for (const root of standardRoots) {
    const usrBin = path.win32.join(root, "usr", "bin", exeName);
    if (isAvailable(usrBin)) return usrBin;
    const bin = path.win32.join(root, "bin", exeName);
    if (isAvailable(bin)) return bin;
  }

  return null;
}

function classifyShellName(shellPath: string): ShellKind {
  const base = shellPath
    .replace(/^.*[\\/]/, "")
    .toLowerCase()
    .replace(/\.exe$/i, "");
  if (base === "pwsh" || base === "powershell") {
    return "powershell";
  }
  if (base === "cmd") {
    return "cmd";
  }
  return "posix";
}

function buildShellSpec(
  executable: string,
  kind: ShellKind,
  platform: NodeJS.Platform = process.platform,
): ShellSpec {
  const displayName = executable.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
  if (kind === "powershell") {
    return {
      executable,
      argsForCommand: (command) => [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        command,
      ],
      argsForScriptFile: (scriptPath) => [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
      ],
      scriptExtension: ".ps1",
      kind,
      displayName,
    };
  }
  if (kind === "cmd") {
    return {
      executable,
      argsForCommand: (command) => ["/d", "/s", "/c", command],
      argsForScriptFile: (scriptPath) => ["/d", "/c", scriptPath],
      scriptExtension: ".cmd",
      kind,
      displayName,
    };
  }
  return {
    executable,
    argsForCommand: (command) => ["-c", command],
    argsForScriptFile: (scriptPath) => [
      platform === "win32" ? scriptPath.replace(/\\/g, "/") : scriptPath,
    ],
    scriptExtension: ".sh",
    kind,
    displayName,
  };
}

/**
 * Script text for a temp file, tailored per shell: LF with a trailing newline
 * for POSIX, a UTF-8 BOM for PowerShell with platform newlines (CRLF on
 * Windows, where PowerShell otherwise guesses the encoding), and `@echo off`
 * plus CRLF for cmd. Input CRLF is normalized first so a caller's line endings
 * do not double up.
 */
export function formatScriptContent(
  command: string,
  kind: ShellKind,
  platform: NodeJS.Platform = process.platform,
): string {
  const lfNormalized = command.replace(/\r\n?/g, "\n");
  if (kind === "posix") {
    return lfNormalized.endsWith("\n") ? lfNormalized : `${lfNormalized}\n`;
  }
  if (kind === "powershell") {
    const nl = platform === "win32" ? "\r\n" : "\n";
    const normalized =
      nl === "\r\n" ? lfNormalized.replace(/\n/g, "\r\n") : lfNormalized;
    const body = normalized.endsWith(nl) ? normalized : `${normalized}${nl}`;
    return `\uFEFF${body}`;
  }
  const crlf = lfNormalized.replace(/\n/g, "\r\n");
  const body = crlf.endsWith("\r\n") ? crlf : `${crlf}\r\n`;
  return `@echo off\r\n${body}`;
}

/**
 * Chooses the shell for the environment. An explicit `shell` wins (and on
 * Windows a POSIX choice is resolved to a real Git/MSYS executable). Otherwise,
 * on Windows: `SHELL` if usable, `bash` when `MSYSTEM` says Git Bash is active,
 * `pwsh.exe`, `powershell.exe`, then `ComSpec`/cmd.exe. Elsewhere: `/bin/bash`
 * when present, otherwise `/bin/sh`.
 */
export function resolveShellSpec(
  explicitShell?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isAvailable: AvailabilityChecker = isExecutableAvailable,
): ShellSpec {
  if (explicitShell && explicitShell.trim() !== "") {
    const trimmed = explicitShell.trim();
    const kind = classifyShellName(trimmed);
    if (platform === "win32" && kind === "posix") {
      const resolved = resolveWindowsPosixShell(trimmed, env, isAvailable);
      return buildShellSpec(resolved ?? trimmed, kind, platform);
    }
    return buildShellSpec(trimmed, kind, platform);
  }

  if (platform === "win32") {
    const envShell = env["SHELL"];
    if (envShell && envShell.trim() !== "") {
      const kind = classifyShellName(envShell);
      if (kind === "posix") {
        const resolved = resolveWindowsPosixShell(envShell, env, isAvailable);
        if (resolved) {
          return buildShellSpec(resolved, kind, platform);
        }
      } else if (isAvailable(envShell)) {
        return buildShellSpec(envShell, kind, platform);
      }
    }

    if (env["MSYSTEM"]) {
      const msysBash = resolveWindowsPosixShell("bash", env, isAvailable);
      if (msysBash) {
        return buildShellSpec(msysBash, "posix", platform);
      }
    }

    const pathVar = env["PATH"] ?? env["Path"];
    const pwshPath = findOnPath("pwsh.exe", pathVar, platform, isAvailable);
    if (pwshPath) {
      return buildShellSpec(pwshPath, "powershell", platform);
    }

    const powershellPath = findOnPath(
      "powershell.exe",
      pathVar,
      platform,
      isAvailable,
    );
    if (powershellPath) {
      return buildShellSpec(powershellPath, "powershell", platform);
    }

    const comSpec = env["ComSpec"] ?? "cmd.exe";
    return buildShellSpec(comSpec, "cmd", platform);
  }

  if (isAvailable("/bin/bash")) {
    return buildShellSpec("/bin/bash", "posix", platform);
  }
  return buildShellSpec("/bin/sh", "posix", platform);
}

async function removeTempScript(scriptPath: string): Promise<void> {
  try {
    await unlink(scriptPath);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    if (code === "ENOENT") return;
    if (
      process.platform === "win32" &&
      (code === "EBUSY" || code === "EPERM")
    ) {
      // Windows may still hold the file briefly (antivirus, open handles).
      const retry = setTimeout(() => {
        void unlink(scriptPath).catch(() => {});
      }, 150);
      retry.unref();
    }
  }
}

export function groupMembers(pgid: number): number[] {
  if (process.platform === "win32") return [];
  if (existsSync("/proc/self/stat")) {
    const pids: number[] = [];
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          if (Number(fields[2]) === pgid) {
            pids.push(Number(entry));
          }
        } catch {
          /* process exited during scan */
        }
      }
    } catch {
      /* ignore */
    }
    return pids;
  }

  try {
    const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], {
      encoding: "utf8",
    });
    return (ps.stdout || "")
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(
        (pair): pair is [number, number] =>
          pair.length >= 2 && pair[1] === pgid && (pair[0] ?? 0) > 0,
      )
      .map(([pid]) => pid);
  } catch {
    return [];
  }
}

/**
 * On Linux, asynchronous commands started with `&` in a non-interactive shell run with
 * SIGINT ignored, and that mask persists across exec.
 */
export function isBackgroundJob(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const mask = /SigIgn:\s*([0-9a-f]+)/i.exec(status)?.[1];
    return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
  } catch {
    return false;
  }
}

function sendSignalSafe(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    /* process may have exited */
  }
}

/**
 * Stops a timed-out POSIX command the way Ctrl-C would: SIGINT to the whole
 * process group, a short grace period, then SIGKILL. Processes that ignore
 * SIGINT (`isBackgroundJob`) are skipped so `command &` jobs outlive the
 * timeout; the shell itself is killed last if it is still alive.
 */
async function stopForeground(
  pgid: number,
  isExited: () => boolean,
  graceMs: number = STOP_GRACE_MS,
): Promise<void> {
  sendSignalSafe(-pgid, "SIGINT");
  const deadline = Date.now() + graceMs;
  while (!isExited() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const pid of groupMembers(pgid)) {
    if (!isBackgroundJob(pid)) {
      sendSignalSafe(pid, "SIGKILL");
    }
  }
  if (!isExited()) {
    sendSignalSafe(pgid, "SIGKILL");
  }
}

function readLogSnapshot(logPath: string, maxCaptureBytes: number): string {
  let readFd: number | undefined;
  try {
    const size = statSync(logPath).size;
    if (size === 0) return "";
    const decoder = new TextDecoder("utf-8", { fatal: false });
    readFd = openSync(logPath, "r");

    if (size <= maxCaptureBytes) {
      const buf = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(readFd, buf, offset, size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return decoder.decode(buf.subarray(0, offset));
    }

    const headCap = Math.floor(maxCaptureBytes / 2);
    const tailCap = maxCaptureBytes - headCap;
    const headBuf = Buffer.alloc(headCap);
    const tailBuf = Buffer.alloc(tailCap);
    const headRead = readSync(readFd, headBuf, 0, headCap, 0);
    const tailRead = readSync(readFd, tailBuf, 0, tailCap, size - tailCap);
    const omittedBytes = Math.max(0, size - headRead - tailRead);
    return `${decoder.decode(headBuf.subarray(0, headRead))}\n[${omittedBytes} bytes omitted from capture buffer]\n${decoder.decode(tailBuf.subarray(0, tailRead))}`;
  } catch {
    return "";
  } finally {
    if (readFd !== undefined) {
      try {
        closeSync(readFd);
      } catch {
        /* ignore */
      }
    }
  }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

/**
 * Prepends the resolved Git/MSYS shell's directory to `PATH` for a POSIX shell,
 * so commands in the script can find sibling tools (sed, grep, ...) even when
 * Git was never added to PATH. No-op for non-Windows or non-POSIX.
 */
export function ensureWindowsPosixShellOnPath(
  env: NodeJS.ProcessEnv,
  shellExecutable: string,
  shellKind: ShellKind,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32" || shellKind !== "posix") {
    return env;
  }
  if (!/^[a-zA-Z]:[\\/]/.test(shellExecutable)) {
    return env;
  }
  const shellDir = path.win32.dirname(shellExecutable);
  const pathKey =
    Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  const normalizedDir = shellDir.replace(/[\\/]+$/, "").toLowerCase();
  const entries = currentPath
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const alreadyPresent = entries.some(
    (entry) => entry.replace(/[\\/]+$/, "").toLowerCase() === normalizedDir,
  );
  if (alreadyPresent) {
    return env;
  }
  return {
    ...env,
    [pathKey]: currentPath ? `${shellDir};${currentPath}` : shellDir,
  };
}

/**
 * Rewrites `TMPDIR`/`TMP`/`TEMP` to forward-slash form for a Git Bash shell, so
 * the shell and native Windows children agree on the temp path. Only affects
 * Windows plus POSIX shell kind.
 */
export function normalizeWindowsPosixTempEnv(
  env: NodeJS.ProcessEnv,
  shellKind: ShellKind,
  platform: NodeJS.Platform = process.platform,
  tempDir: string = os.tmpdir(),
): NodeJS.ProcessEnv {
  if (platform !== "win32" || shellKind !== "posix") {
    return env;
  }
  const normalizedTemp = tempDir.replace(/\\/g, "/");
  return {
    ...env,
    TMPDIR: normalizedTemp,
    TMP: normalizedTemp,
    TEMP: normalizedTemp,
  };
}

/**
 * Post-mortem hints for common Windows failures: a native program unable to
 * open a POSIX `/tmp` path, the Microsoft Store `python3` stub, and MSYS path
 * conversion rewriting `/`-flags into Git install paths. Only consulted on a
 * nonzero exit; the text becomes the observation's `<hint>`.
 */
export function detectWindowsExecutionHint(
  output: string,
  returncode: number,
  tempDir: string,
  shellKind: ShellKind,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32" || returncode === 0 || !output) {
    return undefined;
  }

  const hints: string[] = [];
  const displayTemp =
    shellKind === "posix" ? tempDir.replace(/\\/g, "/") : tempDir;

  if (
    /(?:ENOENT|No such file or directory|cannot find the path|FileNotFoundError)/i.test(
      output,
    ) &&
    /(?:^|[\s'"`(])(?:\/tmp(?:\/|$|\b)|\\tmp\\|[a-zA-Z]:[\\/]tmp[\\/])/i.test(
      output,
    )
  ) {
    hints.push(
      `Native Windows executables (node, python, etc.) cannot access POSIX '/tmp'. Use '${displayTemp}' or a relative path inside the working directory instead.`,
    );
  }

  if (
    /Python was not found; run without arguments to install from the Microsoft Store/i.test(
      output,
    )
  ) {
    hints.push(
      "On Windows, 'python3' often points to the Microsoft Store stub. Use 'python' or 'py' instead.",
    );
  }

  if (shellKind === "posix" && /Program Files[\\/]Git[\\/]/i.test(output)) {
    hints.push(
      "MSYS2/Git Bash may have rewritten a '/'-prefixed Windows flag into a path under Git's install directory. Prefix the command with 'MSYS_NO_PATHCONV=1' or double the leading slash (e.g. '//PID').",
    );
  }

  return hints.length > 0 ? hints.join("\n") : undefined;
}

/**
 * Runs one shell command per call in a fresh subshell: a temporary script file,
 * the configured shell, cwd, and env, with output captured head/tail and a
 * per-command timeout. Non-Windows hosts capture to a file and settle on
 * `exit` so background children cannot hold the call open; Windows pipes
 * output and kills the tree with `taskkill`. Aborts reject with `ABORT_ERR`;
 * timeouts resolve with `timedOut`. The environment merges `process.env` with
 * the configured env (configured wins) on top of non-interactive defaults
 * (pagers, progress bars, UTF-8 Python).
 */
export class LocalEnvironment implements AgentEnvironment {
  public readonly cwd: string;
  public readonly env: Record<string, string>;
  public readonly timeoutSec: number;
  public readonly shellSpec: ShellSpec;
  public readonly shellKind: ShellKind;
  private readonly maxCaptureBytes: number;

  public constructor(config: LocalEnvironmentConfig = {}) {
    this.cwd = config.cwd
      ? path.resolve(normalizeWindowsMsysPath(config.cwd))
      : process.cwd();
    this.env = { ...DEFAULT_ENV_VARS, ...(config.env ?? {}) };
    this.timeoutSec = config.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    this.shellSpec = resolveShellSpec(config.shell);
    this.shellKind = this.shellSpec.kind;
    this.maxCaptureBytes = config.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
  }

  public async execute(
    action: ShellCommand,
    options: AgentExecuteOptions = {},
  ): Promise<ExecutionOutput> {
    const command = action.command ?? "";
    const cwd = options.cwd
      ? path.resolve(normalizeWindowsMsysPath(options.cwd))
      : this.cwd;
    const timeoutSec = options.timeoutSec ?? this.timeoutSec;
    const signal = options.signal;

    const mergedEnv = normalizeWindowsPosixTempEnv(
      ensureWindowsPosixShellOnPath(
        {
          ...process.env,
          ...this.env,
        },
        this.shellSpec.executable,
        this.shellSpec.kind,
      ),
      this.shellSpec.kind,
    );

    const output = await this.runSubprocess(
      command,
      cwd,
      mergedEnv,
      timeoutSec,
      signal,
    );
    const hint = detectWindowsExecutionHint(
      output.output,
      output.returncode,
      os.tmpdir(),
      this.shellSpec.kind,
    );
    if (hint) {
      output.hint = hint;
    }
    return output;
  }

  /**
   * Writes the command to a temp script, spawns the shell on the script, and
   * resolves once the child exits or the timeout/abort path settles. Timeout
   * escalates to SIGINT plus SIGKILL on POSIX (keeping background jobs) or a
   * tree kill, with a safety timer in case the child never emits
   * `close`/`exit`. The temp script and capture file are removed on every
   * settle path.
   */
  private async runSubprocess(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutSec: number,
    signal?: AbortSignal,
  ): Promise<ExecutionOutput> {
    if (signal?.aborted) {
      throw createError(x.a.s.e.lcli.processingAborted, {
        code: "ABORT_ERR",
        immediateExitCode: false,
      });
    }

    // Write command to a temporary script file instead of passing via -c/-Command/argv.
    // This avoids OS/shell command-line truncation limits (e.g. 8 KiB on Git Bash/cmd.exe,
    // 32 KiB on Windows CreateProcessW, 128 KiB MAX_ARG_STRLEN on Linux), prevents Windows
    // quote-escaping corruption, and keeps child stdin closed so subcommands never consume
    // subsequent lines of the script.
    const scriptName = `telocity-swe-${randomBytes(8).toString("hex")}${this.shellSpec.scriptExtension}`;
    const scriptPath = path.join(os.tmpdir(), scriptName);
    const scriptContent = formatScriptContent(command, this.shellSpec.kind);

    try {
      await writeFile(scriptPath, scriptContent, {
        encoding: "utf-8",
        mode: 0o600,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        output: "",
        returncode: -1,
        exceptionInfo: `An error occurred while preparing the command script: ${message}`,
        extra: {
          exceptionType: err instanceof Error ? err.name : "Error",
          exception: message,
        },
      };
    }

    if (signal?.aborted) {
      await removeTempScript(scriptPath);
      throw createError(x.a.s.e.lcli.processingAborted, {
        code: "ABORT_ERR",
        immediateExitCode: false,
      });
    }

    return new Promise<ExecutionOutput>((resolve, reject) => {
      const usePosixOutputFile = process.platform !== "win32";
      let outputLogPath: string | undefined;
      let outputLogFd: number | undefined;

      if (usePosixOutputFile) {
        try {
          const logDir = path.join(os.tmpdir(), "telocity-swe-output");
          mkdirSync(logDir, { recursive: true });
          outputLogPath = path.join(
            logDir,
            `exec-${process.pid}-${++posixLogCounter}.log`,
          );
          outputLogFd = openSync(outputLogPath, "w");
        } catch {
          outputLogPath = undefined;
          outputLogFd = undefined;
        }
      }

      let child: ChildProcess;
      try {
        child = spawn(
          this.shellSpec.executable,
          this.shellSpec.argsForScriptFile(scriptPath),
          {
            cwd,
            env,
            stdio:
              outputLogFd !== undefined
                ? ["ignore", outputLogFd, outputLogFd]
                : ["ignore", "pipe", "pipe"],
            detached: usePosixOutputFile,
            windowsHide: true,
          },
        );
      } catch (err) {
        if (outputLogFd !== undefined) {
          try {
            closeSync(outputLogFd);
          } catch {
            /* ignore */
          }
        }
        if (outputLogPath) {
          void removeTempScript(outputLogPath);
        }
        void removeTempScript(scriptPath);
        const message = err instanceof Error ? err.message : String(err);
        resolve({
          output: "",
          returncode: -1,
          exceptionInfo: `An error occurred while executing the command: ${message}`,
          extra: {
            exceptionType: err instanceof Error ? err.name : "Error",
            exception: message,
          },
        });
        return;
      }

      if (outputLogFd !== undefined) {
        // Close parent's copy immediately; background children keep writing to the open file inode
        try {
          closeSync(outputLogFd);
        } catch {
          /* ignore */
        }
        outputLogFd = undefined;
      }

      const headCap = Math.floor(this.maxCaptureBytes / 2);
      const tailCap = this.maxCaptureBytes - headCap;
      const headChunks: Buffer[] = [];
      let headBytes = 0;
      const tailChunks: Buffer[] = [];
      let tailBytes = 0;
      let overflowed = false;
      let totalBytes = 0;

      const appendChunk = (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (!overflowed && headBytes + chunk.length <= headCap) {
          headChunks.push(chunk);
          headBytes += chunk.length;
          return;
        }
        if (!overflowed && headBytes < headCap) {
          const remaining = headCap - headBytes;
          headChunks.push(chunk.subarray(0, remaining));
          headBytes += remaining;
          const rest = chunk.subarray(remaining);
          overflowed = true;
          if (rest.length > 0) {
            tailChunks.push(rest);
            tailBytes += rest.length;
          }
        } else {
          overflowed = true;
          tailChunks.push(chunk);
          tailBytes += chunk.length;
        }

        while (tailBytes > tailCap && tailChunks.length > 1) {
          const dropped = tailChunks.shift()!;
          tailBytes -= dropped.length;
        }
        if (tailBytes > tailCap && tailChunks.length === 1) {
          const only = tailChunks[0]!;
          tailChunks[0] = only.subarray(only.length - tailCap);
          tailBytes = tailChunks[0].length;
        }
      };

      const collectOutput = (): string => {
        if (outputLogPath) {
          return readLogSnapshot(outputLogPath, this.maxCaptureBytes);
        }
        const decoder = new TextDecoder("utf-8", { fatal: false });
        const headBuf = Buffer.concat(headChunks, headBytes);
        if (!overflowed) {
          return decoder.decode(headBuf);
        }
        const tailBuf = Buffer.concat(tailChunks, tailBytes);
        const omittedBytes = Math.max(0, totalBytes - headBytes - tailBytes);
        if (omittedBytes === 0) {
          return decoder.decode(Buffer.concat([headBuf, tailBuf]));
        }
        return `${decoder.decode(headBuf)}\n[${omittedBytes} bytes omitted from capture buffer]\n${decoder.decode(tailBuf)}`;
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        appendChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        appendChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      let settled = false;
      let exited = false;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (forceSettleTimer) {
          clearTimeout(forceSettleTimer);
          forceSettleTimer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (result: ExecutionOutput) => {
        if (settled) return;
        settled = true;
        cleanup();
        const removals: Promise<void>[] = [removeTempScript(scriptPath)];
        if (outputLogPath) {
          removals.push(removeTempScript(outputLogPath));
        }
        void Promise.allSettled(removals).finally(() => {
          resolve(result);
        });
      };

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        settled = true;
        cleanup();
        killProcessTree(child);
        void removeTempScript(scriptPath);
        if (outputLogPath) {
          void removeTempScript(outputLogPath);
        }
        reject(
          createError(x.a.s.e.lcli.processingAborted, {
            code: "ABORT_ERR",
            immediateExitCode: false,
          }),
        );
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutSec > 0) {
        timeoutTimer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          if (usePosixOutputFile && child.pid) {
            void stopForeground(child.pid, () => exited);
          } else {
            killProcessTree(child);
          }
          // Safety net in case the child doesn't emit 'close' promptly after kill
          forceSettleTimer = setTimeout(() => {
            finish({
              output: collectOutput(),
              returncode: -1,
              exceptionInfo: `Command timed out after ${timeoutSec}s.`,
              timedOut: true,
              extra: {
                exceptionType: "TimeoutError",
                timeoutSec,
              },
            });
          }, STOP_GRACE_MS + 500);
          forceSettleTimer.unref();
        }, timeoutSec * 1000);
        timeoutTimer.unref();
      }

      child.on("error", (err: Error) => {
        if (aborted) return;
        finish({
          output: collectOutput(),
          returncode: -1,
          exceptionInfo: `An error occurred while executing the command: ${err.message}`,
          extra: {
            exceptionType: err.name,
            exception: err.message,
          },
        });
      });

      const onFinish = (code: number | null, sig: NodeJS.Signals | null) => {
        exited = true;
        if (aborted) return;
        const captured = collectOutput();
        if (timedOut) {
          finish({
            output: captured,
            returncode: -1,
            exceptionInfo: `Command timed out after ${timeoutSec}s.`,
            timedOut: true,
            extra: {
              exceptionType: "TimeoutError",
              timeoutSec,
            },
          });
          return;
        }
        const returncode = code ?? (sig ? -1 : 0);
        finish({
          output: captured,
          returncode,
          exceptionInfo: sig ? `Process terminated by signal ${sig}.` : "",
        });
      };

      // When using a file for stdout/stderr on POSIX, settle on 'exit' so detached
      // background children cannot keep the shell call open waiting for pipe EOF.
      child.on(outputLogPath ? "exit" : "close", onFinish);
    });
  }

  /**
   * Prompt variables describing the host and shell. Values appear in
   * capitalized and lower-case spellings, and paths are shown with forward
   * slashes for a Git Bash shell so the model can paste them into commands.
   */
  public getTemplateVars(): Record<string, string> {
    const sysType = os.type();
    const release = os.release();
    const version = os.version();
    const machine = os.machine();
    const rawTempDir = os.tmpdir();
    const rawHomeDir = os.homedir();
    const isWindowsPosix =
      process.platform === "win32" && this.shellSpec.kind === "posix";
    const displayCwd = isWindowsPosix ? this.cwd.replace(/\\/g, "/") : this.cwd;
    const displayTempDir = isWindowsPosix
      ? rawTempDir.replace(/\\/g, "/")
      : rawTempDir;
    const displayHomeDir = isWindowsPosix
      ? rawHomeDir.replace(/\\/g, "/")
      : rawHomeDir;
    const displayShell = isWindowsPosix
      ? `${this.shellSpec.displayName} (Git Bash / MSYS2 on Windows)`
      : this.shellSpec.displayName;

    return {
      System: sysType,
      Release: release,
      Version: version,
      Machine: machine,
      Cwd: displayCwd,
      TempDir: displayTempDir,
      HomeDir: displayHomeDir,
      Shell: displayShell,
      ShellKind: this.shellSpec.kind,
      TimeoutSec: String(this.timeoutSec),
      system: sysType,
      release,
      version,
      machine,
      cwd: displayCwd,
      temp_dir: displayTempDir,
      home_dir: displayHomeDir,
      shell: displayShell,
      timeout_sec: String(this.timeoutSec),
    };
  }

  public serialize(): Record<string, unknown> {
    return {
      cwd: this.cwd,
      timeout_sec: this.timeoutSec,
      shell: this.shellSpec.executable,
      shell_kind: this.shellSpec.kind,
      environment_type: "LocalEnvironment",
    };
  }
}
