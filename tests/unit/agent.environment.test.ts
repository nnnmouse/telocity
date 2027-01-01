/**
 * Host-independent cases for the shell, MSYS path, and script-format helpers:
 * platform, env, and executable availability are injected, so nothing here
 * probes the real PATH and the file stays pure enough for the shared
 * `isolate: false` project. BOM and CRLF in formatted scripts are executable
 * bytes (PowerShell encoding, cmd line endings), not formatting to normalize.
 */
import { describe, expect, test } from "vitest";

import {
  formatScriptContent,
  normalizeWindowsMsysPath,
  resolveShellSpec,
} from "../../src/libs/agent/environment.ts";

/**
 * Availability stub for `resolveShellSpec` and `normalizeWindowsMsysPath`:
 * only the listed targets exist, compared case-insensitively so casing never
 * decides a case, and every other probe reports missing. That is what keeps
 * these cases host-independent.
 */
function availableOnly(...targets: string[]): (candidate: string) => boolean {
  const normalized = new Set(targets.map((target) => target.toLowerCase()));
  return (candidate) => normalized.has(candidate.toLowerCase());
}

describe("normalizeWindowsMsysPath", () => {
  test("leaves paths untouched on non-Windows platforms", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(normalizeWindowsMsysPath("/c/work", platform, () => false)).toBe(
        "/c/work",
      );
    }
  });

  test("returns empty input unchanged", () => {
    expect(normalizeWindowsMsysPath("", "win32", () => false)).toBe("");
  });

  test("converts unresolved MSYS drive paths on Windows", () => {
    const unavailable = () => false;

    expect(normalizeWindowsMsysPath("/c/work/dir", "win32", unavailable)).toBe(
      "C:\\work\\dir",
    );
    expect(normalizeWindowsMsysPath("/d", "win32", unavailable)).toBe("D:\\");
    expect(
      normalizeWindowsMsysPath("/C/already/caps", "win32", unavailable),
    ).toBe("C:\\already\\caps");
  });

  test("keeps a path that already resolves or is not MSYS-style", () => {
    expect(normalizeWindowsMsysPath("/c/work", "win32", () => true)).toBe(
      "/c/work",
    );
    expect(normalizeWindowsMsysPath("C:\\work", "win32", () => false)).toBe(
      "C:\\work",
    );
  });
});

describe("resolveShellSpec", () => {
  // Explicit wins even when availability reports missing: the probe gates
  // auto-discovery and Git/MSYS resolution, not the requested shell.
  test("uses an explicitly requested shell", () => {
    expect(resolveShellSpec("bash", "linux", {}, () => false)).toMatchObject({
      executable: "bash",
      kind: "posix",
    });
    expect(
      resolveShellSpec(
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
        "win32",
        {},
        () => false,
      ),
    ).toMatchObject({ kind: "powershell" });
    expect(resolveShellSpec("cmd.exe", "win32", {}, () => false)).toMatchObject(
      {
        kind: "cmd",
      },
    );
  });

  test("prefers pwsh, then powershell, then ComSpec on Windows", () => {
    const pwsh = resolveShellSpec(
      undefined,
      "win32",
      { PATH: "C:\\tools" },
      availableOnly("C:\\tools\\pwsh.exe"),
    );
    expect(pwsh).toMatchObject({ kind: "powershell" });
    expect(pwsh.executable).toContain("pwsh.exe");

    const powershell = resolveShellSpec(
      undefined,
      "win32",
      { PATH: "C:\\tools" },
      availableOnly("C:\\tools\\powershell.exe"),
    );
    expect(powershell.executable).toContain("powershell.exe");

    const comSpec = resolveShellSpec(
      undefined,
      "win32",
      { PATH: "C:\\tools", ComSpec: "D:\\Windows\\system32\\cmd.exe" },
      () => false,
    );
    expect(comSpec).toMatchObject({ kind: "cmd" });
    expect(comSpec.executable).toBe("D:\\Windows\\system32\\cmd.exe");
  });

  test("honours a POSIX SHELL on Windows when it resolves", () => {
    const spec = resolveShellSpec(
      undefined,
      "win32",
      {
        SHELL: "C:\\Program Files\\Git\\bin\\bash.exe",
        PATH: "C:\\Program Files\\Git\\usr\\bin",
      },
      () => true,
    );

    expect(spec.kind).toBe("posix");
    expect(spec.executable.toLowerCase()).toContain("bash");
  });

  test("falls back to bash then sh on POSIX platforms", () => {
    expect(
      resolveShellSpec(undefined, "linux", {}, availableOnly("/bin/bash")),
    ).toMatchObject({ executable: "/bin/bash", kind: "posix" });

    expect(resolveShellSpec(undefined, "linux", {}, () => false)).toMatchObject(
      {
        executable: "/bin/sh",
        kind: "posix",
      },
    );
  });
});

describe("formatScriptContent", () => {
  test("writes POSIX scripts with a single trailing newline", () => {
    expect(formatScriptContent("echo hi\r\nexit 0", "posix", "linux")).toBe(
      "echo hi\nexit 0\n",
    );
    expect(formatScriptContent("echo hi\n", "posix", "darwin")).toBe(
      "echo hi\n",
    );
  });

  test("writes PowerShell scripts with a BOM and platform newlines", () => {
    const windows = formatScriptContent(
      "Write-Host 'hi'",
      "powershell",
      "win32",
    );
    expect(windows.startsWith("\uFEFF")).toBe(true);
    expect(windows.endsWith("\r\n")).toBe(true);
    expect(windows).toContain("Write-Host 'hi'");

    const posixHost = formatScriptContent(
      "Write-Host 'hi'",
      "powershell",
      "linux",
    );
    expect(posixHost.startsWith("\uFEFF")).toBe(true);
    expect(posixHost).not.toContain("\r\n");
    expect(posixHost.endsWith("\n")).toBe(true);
  });

  test("writes cmd scripts with echo disabled and CRLF endings", () => {
    const script = formatScriptContent("echo hi\n", "cmd", "win32");

    expect(script.startsWith("@echo off\r\n")).toBe(true);
    expect(script.endsWith("echo hi\r\n")).toBe(true);
    expect(script.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
