import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import { getLocaleInfoMap } from "../../src/cmap.ts";
import * as appCore from "../../src/libs/core/index.ts";
import { main } from "../../src/main.ts";
import {
  appState,
  initCoreTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
  withInteractiveState,
} from "../coretestutils.ts";

/**
 * Core `config` multitool integration suite:
 * - Bare `config` / `config --help` / unknown subcommand
 * - `config edit`, `config lang`, `config reset`
 * - `config wipe` CLI safety gates (no `-f`, no positional bypass, non-TTY refusal)
 */
describe("Config Multitool Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initCoreTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(() => {
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
  });

  const stateDir = () => appCore.AppStateSingleton.getInstance().STATE_DIR;
  const cfgPath = () => path.join(stateDir(), "config.json");
  const localePath = () => path.join(stateDir(), "locale.json");

  test("displays root help on bare `config` and `config --help` and rejects unknown subcommands", async () => {
    for (const args of [["config"], ["config", "--help"]]) {
      const output = await withCapturedConsole(async () => {
        const exitCode = await main(args, false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain(
        `Usage: ${appState.P_NAME} config <subcommand> [options]`,
      );
      expect(output).toContain("Subcommands:");
      expect(output).toContain("edit");
      expect(output).toContain("lang");
      expect(output).toContain("reset");
      expect(output).toContain("wipe");
    }

    let exitCode = -1;
    const unknownOut = await withCapturedConsole(async () => {
      exitCode = await main(["config", "does-not-exist"], false);
    });
    expect(exitCode).toBe(1);
    expect(unknownOut).toContain("Unknown config subcommand 'does-not-exist'");
  });

  describe("config edit", () => {
    test("displays help with --help without launching an editor", async () => {
      const launchSpy = vi.spyOn(appCore, "tryLaunch").mockResolvedValue(true);
      try {
        const output = await withCapturedConsole(async () => {
          expect(await main(["config", "edit", "--help"], false)).toBe(0);
        });
        expect(output).toContain(`Usage: ${appState.P_NAME} config edit`);
        expect(launchSpy).not.toHaveBeenCalled();
      } finally {
        launchSpy.mockRestore();
      }
    });

    test("opens the config file with the first available editor", async () => {
      const launchSpy = vi.spyOn(appCore, "tryLaunch").mockResolvedValue(true);

      try {
        const output = await withCapturedConsole(async () => {
          const exitCode = await main(["config", "edit"], false);
          expect(exitCode).toBe(0);
        });

        expect(output).toContain(cfgPath());
        expect(launchSpy).toHaveBeenCalledTimes(1);
        expect(launchSpy.mock.calls[0]?.[1]).toBe(cfgPath());
      } finally {
        launchSpy.mockRestore();
      }
    });

    test("reports when no editor can be launched", async () => {
      const launchSpy = vi.spyOn(appCore, "tryLaunch").mockResolvedValue(false);

      try {
        const output = await withCapturedConsole(async () => {
          const exitCode = await main(["config", "edit"], false);
          expect(exitCode).toBe(1);
        });

        expect(output).toContain(
          "No suitable text editor could be launched automatically.",
        );
        expect(launchSpy.mock.calls.length).toBeGreaterThan(1);
      } finally {
        launchSpy.mockRestore();
      }
    });
  });

  describe("config lang", () => {
    test("displays supported locales when called with no argument", async () => {
      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "lang"], false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain(
        `Usage: ${appState.P_NAME} config lang <locale>`,
      );
      expect(output).toContain("Supported locales");
      for (const locale of Object.keys(getLocaleInfoMap())) {
        expect(output).toContain(locale);
      }
    });

    test("persists a valid locale selection", async () => {
      const supported = Object.keys(getLocaleInfoMap());
      const targetLocale =
        supported.find((locale) => locale !== "en-US") ?? "en-US";

      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "lang", targetLocale], false);
        expect(exitCode).toBe(0);
      });

      const localeData = JSON.parse(
        await fs.readFile(localePath(), "utf-8"),
      ) as { locale: string };
      expect(localeData).toEqual({ locale: targetLocale });
      expect(output).toContain(
        `Locale successfully changed to ${targetLocale}.`,
      );
    });

    test("rejects an unsupported locale without writing a file", async () => {
      await fs.rm(localePath(), { force: true });

      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "lang", "de-DE"], false);
        expect(exitCode).toBe(1);
      });

      expect(output).toContain("Invalid locale: 'de-DE'.");
      await expect(fs.stat(localePath())).rejects.toThrow();
    });

    test("reports locale write failures", async () => {
      const localeDir = localePath();
      await fs.rm(localeDir, { recursive: true, force: true });
      await fs.mkdir(localeDir, { recursive: true });

      try {
        const output = await withCapturedConsole(async () => {
          const exitCode = await main(["config", "lang", "en-US"], false);
          expect(exitCode).toBe(1);
        });

        expect(output).toContain("Failed to write the locale file");
      } finally {
        await fs.rm(localeDir, { recursive: true, force: true });
      }
    });
  });

  describe("config reset", () => {
    test("displays help with --help without deleting files", async () => {
      await withCapturedConsole(async () => {
        await main(["config"], false);
      });
      const output = await withCapturedConsole(async () => {
        expect(await main(["config", "reset", "--help"], false)).toBe(0);
      });
      expect(output).toContain(`Usage: ${appState.P_NAME} config reset`);
      await expect(fs.stat(cfgPath())).resolves.toBeDefined();
    });

    test("force-removes both config and locale files", async () => {
      await withCapturedConsole(async () => {
        await main(["config"], false);
      });
      await fs.writeFile(
        localePath(),
        JSON.stringify({ locale: "en-US" }),
        "utf-8",
      );

      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "reset", "--force"], false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain("Configuration file(s) deleted successfully.");
      await expect(fs.stat(cfgPath())).rejects.toThrow();
      await expect(fs.stat(localePath())).rejects.toThrow();
    });

    test("removes only config.json when no locale override exists", async () => {
      await fs.rm(localePath(), { force: true });

      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "reset", "-f"], false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain("Configuration file(s) deleted successfully.");
      await expect(fs.stat(cfgPath())).rejects.toThrow();
    });

    test("refuses interactive removal in unattended mode", async () => {
      let exitCode = -1;
      const output = await withInteractiveState(false, () =>
        withCapturedConsole(async () => {
          exitCode = await main(["config", "reset"], false);
        }),
      );

      expect(exitCode).toBe(1);
      expect(output).toContain(
        "Interactive confirmation is not supported in unattended mode.",
      );
      await expect(fs.stat(cfgPath())).resolves.toBeDefined();
    });
  });

  describe("config wipe CLI safety gates", () => {
    test("displays help with exact confirmation phrase and touches nothing", async () => {
      const out = await withCapturedConsole(async () => {
        expect(await main(["config", "wipe", "--help"], false)).toBe(0);
      });
      expect(out).toContain(`Usage: ${appState.P_NAME} config wipe`);
      expect(out).toContain("I_KNOW_WHAT_I_AM_DOING");
      await expect(fs.stat(cfgPath())).resolves.toBeDefined();
    });

    test("refuses non-interactive/non-TTY execution, rejects --force, and rejects positional bypass", async () => {
      let exitCode = -1;

      // Non-interactive / non-TTY refuses cleanly.
      let out = await withInteractiveState(false, () =>
        withCapturedConsole(async () => {
          exitCode = await main(["config", "wipe"], false);
        }),
      );
      expect(exitCode).toBe(1);
      expect(out).toContain("interactive terminal (TTY)");

      // Rejects -f / --force (flag intentionally does not exist).
      out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "wipe", "-f"], false);
      });
      expect(exitCode).toBe(1);

      // Rejects passing I_KNOW_WHAT_I_AM_DOING as a CLI positional argument.
      out = await withCapturedConsole(async () => {
        exitCode = await main(
          ["config", "wipe", "I_KNOW_WHAT_I_AM_DOING"],
          false,
        );
      });
      expect(exitCode).toBe(1);

      // State directory contents remain completely untouched.
      await expect(fs.stat(cfgPath())).resolves.toBeDefined();
    });
  });

  describe("config loading and template substitution", () => {
    test("expands TEMPLATES placeholders, normalizes CRLF, and fails cleanly on invalid JSON", async () => {
      await fs.writeFile(
        cfgPath(),
        JSON.stringify({
          TEMPLATES: { GREET: "hello\r\nworld" },
          NESTED: { value: "prefix {{GREET}} {{UNKNOWN}}" },
          VERSION: 1,
        }),
        "utf-8",
      );

      const reloaded = (await appCore.reloadConfig()) as unknown as {
        TEMPLATES: Record<string, string>;
        NESTED: { value: string };
      };
      expect(reloaded.NESTED.value).toBe("prefix hello\nworld {{UNKNOWN}}");
      expect(reloaded.TEMPLATES["GREET"]).toBe("hello\r\nworld");

      await fs.writeFile(cfgPath(), "{ invalid json", "utf-8");
      await expect(appCore.reloadConfig()).rejects.toMatchObject({
        code: "CONFIG_LOAD_FAILED",
      });

      await fs.rm(cfgPath(), { force: true });
      await appCore.reloadConfig();
    });
  });
});
