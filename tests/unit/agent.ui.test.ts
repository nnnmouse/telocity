/**
 * `TerminalAgentUI` prompt contract: a clean EOF resolves `null` (end of
 * input), not an empty answer. Without the normalization, Ctrl+D at a
 * confirmation prompt counted as Enter and approved pending actions.
 *
 * A `PassThrough` pair is injected through the constructor seam so the tests
 * never touch the real stdin/stdout.
 */
import { PassThrough } from "node:stream";
import { beforeAll, describe, expect, test } from "vitest";

import { TerminalAgentUI } from "../../src/libs/agent/interactive.ts";
import { initTest, withCapturedConsole } from "../testutils.ts";

function makeUi(): { input: PassThrough; ui: TerminalAgentUI } {
  const input = new PassThrough();
  const output = new PassThrough();
  return { input, ui: new TerminalAgentUI({ input, output }) };
}

describe("TerminalAgentUI prompt EOF handling", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("prompt resolves null when stdin ends without an answer", async () => {
    const { input, ui } = makeUi();
    const pending = ui.prompt("> ");
    input.end();

    await expect(pending).resolves.toBeNull();
  });

  test("promptMultiline resolves null when stdin ends before any line", async () => {
    const { input, ui } = makeUi();
    let resolved: string | null = "unset";
    await withCapturedConsole(async () => {
      const pending = ui.promptMultiline("> ");
      input.end();
      resolved = await pending;
    });

    expect(resolved).toBeNull();
  });

  test("prompt still resolves a typed answer", async () => {
    const { input, ui } = makeUi();
    const pending = ui.prompt("> ");
    input.write("hello\n");

    await expect(pending).resolves.toBe("hello");
  });

  test("promptMultiline still submits lines terminated by '.'", async () => {
    const { input, ui } = makeUi();
    let resolved: string | null = null;
    await withCapturedConsole(async () => {
      const pending = ui.promptMultiline("> ");
      input.write("first\nsecond\n.\n");
      resolved = await pending;
    });

    expect(resolved).toBe("first\nsecond");
  });
});
