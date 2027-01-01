/**
 * Registry <-> i18n <-> completion parity contract. Walks `getCommand(true)`
 * recursively and asserts:
 * - Every non-hidden top-level alias matches `enUS.help.generic.commandDescriptions` 1-to-1.
 * - Every command and nested subcommand has a matching `enUS.help.commands...` section
 *   whose `flags` keys match `CommandClass.options` 1-to-1 with non-empty descriptions.
 * - Every multitool's `static subcommands` matches both `subcommands` and `subcommandHelp`.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type {
  CommandConstructor,
  HelpSection,
} from "../../src/libs/types/index.ts";

import { enUS, getCommand } from "../../src/cmap.ts";
import { configInit } from "../../src/libs/core/index.ts";
import {
  initCoreTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../coretestutils.ts";

async function verifyCommandParity(
  pathLabel: string,
  CommandClass: CommandConstructor,
  helpSection: HelpSection | undefined,
): Promise<void> {
  expect(helpSection, `Missing help section for '${pathLabel}'`).toBeDefined();
  if (!helpSection) return;

  const optionKeys = Object.keys(CommandClass.options ?? {}).sort();
  const flagHelpKeys = Object.keys(helpSection.flags ?? {}).sort();
  expect(flagHelpKeys, `Option/flag help mismatch for '${pathLabel}'`).toEqual(
    optionKeys,
  );

  for (const key of flagHelpKeys) {
    expect(
      (helpSection.flags?.[key] ?? "").trim().length,
      `Empty flag description for '${pathLabel} --${key}'`,
    ).toBeGreaterThan(0);
  }

  const subcommands = CommandClass.subcommands;
  if (subcommands && Object.keys(subcommands).length > 0) {
    const subKeys = Object.keys(subcommands).sort();
    expect(
      Object.keys(helpSection.subcommands ?? {}).sort(),
      `Subcommand description mismatch for '${pathLabel}'`,
    ).toEqual(subKeys);
    expect(
      Object.keys(helpSection.subcommandHelp ?? {}).sort(),
      `subcommandHelp mismatch for '${pathLabel}'`,
    ).toEqual(subKeys);

    for (const sub of subKeys) {
      const SubClass = await subcommands[sub]!();
      await verifyCommandParity(
        `${pathLabel} ${sub}`,
        SubClass,
        helpSection.subcommandHelp?.[sub],
      );
    }
  }
}

describe("CLI registry and en-US help parity", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initCoreTest();
    testEnv = await setupTestEnvironment();
    await configInit(false);
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("every registered command and nested subcommand matches en-US help 1-to-1", async () => {
    const commandMap = await getCommand(true);
    const visibleTopLevel: string[] = [];

    for (const [alias, loader] of Object.entries(commandMap)) {
      if (alias === "_default") continue;
      const CommandClass = await loader();
      if (!CommandClass.hidden) {
        visibleTopLevel.push(alias);
      }
      if (alias === "help") continue;

      const helpCommands = enUS.help.commands as Record<string, HelpSection>;
      await verifyCommandParity(alias, CommandClass, helpCommands[alias]);
    }

    expect(visibleTopLevel.sort()).toEqual(
      Object.keys(enUS.help.generic.commandDescriptions).sort(),
    );

    // No orphaned top-level help.commands entries
    const expectedHelpCommands = visibleTopLevel
      .filter((a) => a !== "help")
      .sort();
    expect(Object.keys(enUS.help.commands).sort()).toEqual(
      expectedHelpCommands,
    );
  });
});
