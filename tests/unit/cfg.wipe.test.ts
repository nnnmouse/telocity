/**
 * Isolated unit tests for `src/libs/cfg/wipe.ts`.
 *
 * Every test operates strictly inside a fresh temp tree created under
 * `os.tmpdir()` and never references `appState.STATE_DIR` or the user's real
 * profile. Covers all path-safety guardrails, symlink non-traversal, TTY
 * gating, and exact case-sensitive phrase matching.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import {
  assertSafeStateDirForWipe,
  executeWipeFlow,
  WIPE_CONFIRMATION_PHRASE,
} from "../../src/libs/cfg/index.ts";
import { initTest } from "../testutils.ts";

describe("cfg wipe safety & behavior", () => {
  const createdTempRoots: string[] = [];

  beforeAll(async () => {
    await initTest();
  });

  afterEach(async () => {
    while (createdTempRoots.length > 0) {
      const root = createdTempRoots.pop()!;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function makeSandbox(): Promise<{
    root: string;
    stateDir: string;
    outsideDir: string;
    preciousFile: string;
    preciousSubFile: string;
  }> {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "telocity-wipe-unit-"),
    );
    createdTempRoots.push(root);

    const stateDir = path.join(root, "telocity");
    const outsideDir = path.join(root, "outside");
    const outsideSub = path.join(outsideDir, "precious-dir");
    await fs.mkdir(path.join(stateDir, "models"), { recursive: true });
    await fs.mkdir(path.join(stateDir, "openrouter", "batches"), {
      recursive: true,
    });
    await fs.mkdir(outsideSub, { recursive: true });

    await fs.writeFile(path.join(stateDir, "config.json"), '{"v":1}', "utf-8");
    await fs.writeFile(
      path.join(stateDir, "locale.json"),
      '{"locale":"en-US"}',
      "utf-8",
    );
    await fs.writeFile(
      path.join(stateDir, "models", "qwen.bin"),
      "bin",
      "utf-8",
    );
    await fs.writeFile(
      path.join(stateDir, "openrouter", "batches", "abc.json"),
      "{}",
      "utf-8",
    );
    await fs.writeFile(path.join(stateDir, "dead.lock"), "{}", "utf-8");

    const preciousFile = path.join(outsideDir, "precious.txt");
    const preciousSubFile = path.join(outsideSub, "keep.txt");
    await fs.writeFile(preciousFile, "do-not-delete", "utf-8");
    await fs.writeFile(preciousSubFile, "keep-me", "utf-8");

    return { root, stateDir, outsideDir, preciousFile, preciousSubFile };
  }

  test("rejects dangerous, non-directory, wrong-basename, and symlinked state paths", async () => {
    const { root, outsideDir } = await makeSandbox();

    const fsRoot = path.parse(os.tmpdir()).root;
    const wrongName = path.join(root, "not-telocity");
    await fs.mkdir(wrongName, { recursive: true });

    const fileNamedTelocity = path.join(outsideDir, "telocity");
    await fs.writeFile(fileNamedTelocity, "file", "utf-8");

    const symlinkParent = path.join(root, "symholder");
    await fs.mkdir(symlinkParent, { recursive: true });
    const symlinkedStateDir = path.join(symlinkParent, "telocity");
    await fs.symlink(
      path.join(outsideDir, "precious-dir"),
      symlinkedStateDir,
      process.platform === "win32" ? "junction" : "dir",
    );

    const dangerousCases: Array<[string, string]> = [
      ["empty", ""],
      ["relative", "telocity"],
      ["filesystem root", fsRoot],
      ["home dir", os.homedir()],
      ["tmp dir", os.tmpdir()],
      ["cwd", process.cwd()],
      ["ancestor of cwd", path.dirname(process.cwd())],
      ["wrong basename", wrongName],
      ["missing dir", path.join(root, "does-not-exist", "telocity")],
      ["regular file", fileNamedTelocity],
      ["symlinked state dir", symlinkedStateDir],
    ];

    for (const [label, candidate] of dangerousCases) {
      await expect(
        assertSafeStateDirForWipe(candidate, { expectedBasename: "telocity" }),
        label,
      ).rejects.toMatchObject({ code: "UNSAFE_STATE_DIR" });
    }

    // Also reject a directory whose basename happens to match `telocity` when it
    // is an ancestor of cwd or home.
    const fakeCwdInside = path.join(root, "telocity", "nested", "project");
    await fs.mkdir(fakeCwdInside, { recursive: true });
    await expect(
      assertSafeStateDirForWipe(path.join(root, "telocity"), {
        expectedBasename: "telocity",
        cwd: fakeCwdInside,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_STATE_DIR" });
  });

  test("refuses non-interactive or non-TTY execution without prompting or deleting", async () => {
    const { stateDir } = await makeSandbox();
    const promptSpy = vi.fn().mockResolvedValue(WIPE_CONFIRMATION_PHRASE);

    await expect(
      executeWipeFlow({
        stateDir,
        expectedBasename: "telocity",
        isInteractive: false,
        isTty: true,
        prompt: promptSpy,
      }),
    ).rejects.toMatchObject({ code: "INTERACTIVE_NOT_SUPPORTED" });

    await expect(
      executeWipeFlow({
        stateDir,
        expectedBasename: "telocity",
        isInteractive: true,
        isTty: false,
        prompt: promptSpy,
      }),
    ).rejects.toMatchObject({ code: "INTERACTIVE_NOT_SUPPORTED" });

    expect(promptSpy).not.toHaveBeenCalled();
    expect(await fs.readdir(stateDir)).toContain("config.json");
  });

  test("aborts and leaves every file intact on any confirmation mismatch", async () => {
    const { stateDir } = await makeSandbox();

    for (const wrongAnswer of [
      "",
      "y",
      "yes",
      "i_know_what_i_am_doing",
      "I_KNOW_WHAT_I_AM_DOING!",
      "delete",
    ]) {
      const res = await executeWipeFlow({
        stateDir,
        expectedBasename: "telocity",
        isInteractive: true,
        isTty: true,
        prompt: () => Promise.resolve(wrongAnswer),
      });
      expect(res.status, wrongAnswer).toBe("aborted");
    }

    const entries = await fs.readdir(stateDir);
    expect(entries).toContain("config.json");
    expect(entries).toContain("models");
    expect(entries).toContain("openrouter");
  });

  test("deletes all children on exact phrase, preserves STATE_DIR itself, and never follows symlinks outside", async () => {
    const { stateDir, outsideDir, preciousFile, preciousSubFile } =
      await makeSandbox();

    // Place a symlink/junction inside stateDir pointing to outside/precious-dir.
    const innerLink = path.join(stateDir, "linked-outside");
    await fs.symlink(
      path.join(outsideDir, "precious-dir"),
      innerLink,
      process.platform === "win32" ? "junction" : "dir",
    );

    const promptSpy = vi
      .fn()
      .mockResolvedValue(`  ${WIPE_CONFIRMATION_PHRASE}  `);

    const result = await executeWipeFlow({
      stateDir,
      expectedBasename: "telocity",
      isInteractive: true,
      isTty: true,
      prompt: promptSpy,
    });

    expect(result.status).toBe("wiped");
    if (result.status === "wiped") {
      expect(result.deletedCount).toBe(6);
    }

    // STATE_DIR itself MUST remain intact, just empty.
    const dirStats = await fs.lstat(stateDir);
    expect(dirStats.isDirectory()).toBe(true);
    expect(await fs.readdir(stateDir)).toEqual([]);

    // External files and symlink targets MUST remain completely untouched.
    expect(await fs.readFile(preciousFile, "utf-8")).toBe("do-not-delete");
    expect(await fs.readFile(preciousSubFile, "utf-8")).toBe("keep-me");

    // Re-running on an already empty state dir reports empty without prompting.
    const secondPrompt = vi.fn();
    const emptyRes = await executeWipeFlow({
      stateDir,
      expectedBasename: "telocity",
      isInteractive: true,
      isTty: true,
      prompt: secondPrompt,
    });
    expect(emptyRes.status).toBe("empty");
    expect(secondPrompt).not.toHaveBeenCalled();
  });
});
