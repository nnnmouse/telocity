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

import * as appCore from "../../src/libs/core/index.ts";
import {
  hashBatchContent,
  listLocalBatchStates,
  saveBatchState,
} from "../../src/libs/openrouter/index.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
  withInteractiveState,
} from "../testutils.ts";

const MODEL_NAMES = ["qwen", "index", "deepseek"] as const;

/**
 * Revamped `cfg` multitool integration suite:
 * - Bare `cfg` / `cfg --help` / unknown subcommand
 * - `cfg edit`, `cfg lang`, `cfg reset`
 * - `cfg models` (migrated from retired top-level `rm` + `-l/--list`)
 * - `cfg or` (local OpenRouter batch ledger listing and cleanup)
 * - `cfg wipe` CLI safety gates (no `-f`, no positional bypass, non-TTY refusal)
 * - Nested completions (`co`) and retirement of top-level `rm`
 */
describe("Config Multitool Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(async () => {
    process.env["LC_ALL"] = "en_US.UTF-8";
    process.env["LANG"] = "en_US.UTF-8";
    await fs.rm(modelsDir(), { recursive: true, force: true });
    await fs.mkdir(modelsDir(), { recursive: true });
    await fs.rm(orBatchesDir(), { recursive: true, force: true });
  });

  const stateDir = () => appCore.AppStateSingleton.getInstance().STATE_DIR;
  const cfgPath = () => path.join(stateDir(), "config.json");
  const localePath = () => path.join(stateDir(), "locale.json");
  const modelsDir = () => path.join(stateDir(), "models");
  const orBatchesDir = () => path.join(stateDir(), "openrouter", "batches");

  async function createModelFiles(
    modelName: string,
    options: { config?: boolean; bin?: boolean } = {},
  ): Promise<{ configFiles: string[]; binFile: string }> {
    const { config = true, bin = true } = options;
    const configFiles = [
      path.join(modelsDir(), `${modelName}.json`),
      path.join(modelsDir(), `${modelName}_config.json`),
    ];
    const binFile = path.join(modelsDir(), `${modelName}.bin`);

    if (config) {
      for (const file of configFiles) {
        await fs.writeFile(file, "{}", "utf-8");
      }
    }
    if (bin) {
      await fs.writeFile(binFile, "bin-data", "utf-8");
    }

    return { configFiles, binFile };
  }

  test("displays root help on bare `config` and `config --help`, rejects unknown subcommands, and retires top-level `rm`", async () => {
    for (const args of [["config"], ["config", "--help"]]) {
      const output = await withCapturedConsole(async () => {
        const exitCode = await main(args, false);
        expect(exitCode).toBe(0);
      });

      expect(output).toContain("Usage: telocity config <subcommand> [options]");
      expect(output).toContain("Subcommands:");
      expect(output).toContain("edit");
      expect(output).toContain("lang");
      expect(output).toContain("models");
      expect(output).toContain("openrouter");
      expect(output).toContain("reset");
      expect(output).toContain("wipe");
    }

    let exitCode = -1;
    const unknownOut = await withCapturedConsole(async () => {
      exitCode = await main(["config", "does-not-exist"], false);
    });
    expect(exitCode).toBe(1);
    expect(unknownOut).toContain("Unknown config subcommand 'does-not-exist'");

    const rmOut = await withCapturedConsole(async () => {
      exitCode = await main(["rm", "-h"], false);
    });
    expect(exitCode).toBe(1);
    expect(rmOut).toMatch(/rm/i);
  });

  describe("config edit", () => {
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

      expect(output).toContain("Usage: telocity config lang <locale>");
      expect(output).toContain("Supported locales");
      expect(output).toContain("en-US");
      expect(output).toContain("fr-FR");
      expect(output).toContain("ja-JP");
      expect(output).toContain("zh-CN");
    });

    test("persists a valid locale selection", async () => {
      const output = await withCapturedConsole(async () => {
        const exitCode = await main(["config", "lang", "fr-FR"], false);
        expect(exitCode).toBe(0);
      });

      const localeData = JSON.parse(
        await fs.readFile(localePath(), "utf-8"),
      ) as { locale: string };
      expect(localeData).toEqual({ locale: "fr-FR" });
      expect(output).toContain("Locale successfully changed to fr-FR.");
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
          const exitCode = await main(["config", "lang", "fr-FR"], false);
          expect(exitCode).toBe(1);
        });

        expect(output).toContain("Failed to write the locale file");
      } finally {
        await fs.rm(localeDir, { recursive: true, force: true });
      }
    });
  });

  describe("config reset", () => {
    test("force-removes both config and locale files", async () => {
      await withCapturedConsole(async () => {
        await main(["config"], false);
      });
      await fs.writeFile(
        localePath(),
        JSON.stringify({ locale: "fr-FR" }),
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

  describe("config models", () => {
    test("lists cached tokenizer files with -l without modifying disk", async () => {
      let out = await withCapturedConsole(async () => {
        const code = await main(["config", "models", "-l"], false);
        expect(code).toBe(0);
      });
      expect(out).toContain("No cached tokenizer files found.");

      await createModelFiles("qwen");
      out = await withCapturedConsole(async () => {
        const code = await main(["config", "models", "--list"], false);
        expect(code).toBe(0);
      });
      expect(out).toContain("Cached Tokenizer Files");
      expect(out).toContain("qwen.bin");
      expect(out).toContain("qwen.json");
    });

    test("deletes model config files (-m), binaries (-b), and all catalog targets (-a)", async () => {
      const qwen = await createModelFiles("qwen");
      const index = await createModelFiles("index");

      let output = await withCapturedConsole(async () => {
        expect(
          await main(["config", "models", "-m", "-f", "qwen"], false),
        ).toBe(0);
      });
      expect(output).toContain("All targeted files deleted successfully.");
      for (const file of qwen.configFiles) {
        await expect(fs.stat(file)).rejects.toThrow();
      }
      await expect(fs.stat(qwen.binFile)).resolves.toBeDefined();

      output = await withCapturedConsole(async () => {
        expect(
          await main(["config", "models", "--bin", "--force", "index"], false),
        ).toBe(0);
      });
      await expect(fs.stat(index.binFile)).rejects.toThrow();
      for (const file of index.configFiles) {
        await expect(fs.stat(file)).resolves.toBeDefined();
      }

      const created = await Promise.all(
        MODEL_NAMES.map((name) => createModelFiles(name)),
      );
      output = await withCapturedConsole(async () => {
        expect(
          await main(["config", "models", "-m", "-b", "-f", "--all"], false),
        ).toBe(0);
      });
      for (const { configFiles, binFile } of created) {
        for (const file of configFiles) {
          await expect(fs.stat(file)).rejects.toThrow();
        }
        await expect(fs.stat(binFile)).rejects.toThrow();
      }
    });

    test("validates missing model args, unknown models, missing flags, and non-interactive gating", async () => {
      let exitCode = -1;
      let out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "models", "-m", "-f"], false);
      });
      expect(exitCode).toBe(1);
      expect(out).toContain("--model");

      out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "models", "-b", "-f"], false);
      });
      expect(exitCode).toBe(1);
      expect(out).toContain("--bin");

      out = await withCapturedConsole(async () => {
        exitCode = await main(
          ["config", "models", "-m", "-f", "not-a-model"],
          false,
        );
      });
      expect(exitCode).toBe(1);
      expect(out).toContain("not-a-model");

      out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "models"], false);
      });
      expect(exitCode).toBe(1);
      expect(out).toContain("Usage: telocity config models");

      const { configFiles } = await createModelFiles("qwen");
      out = await withInteractiveState(false, () =>
        withCapturedConsole(async () => {
          exitCode = await main(["config", "models", "-m", "qwen"], false);
        }),
      );
      expect(exitCode).toBe(1);
      expect(out).toContain("Interactive confirmation is not supported");
      for (const f of configFiles) {
        await expect(fs.stat(f)).resolves.toBeDefined();
      }
    });
  });

  describe("config openrouter", () => {
    test("lists, deletes single records by file or batch ID, deletes all (-a -f), and gates non-interactive mode", async () => {
      const batchFile1 = path.join(testEnv.outDir, "b1_or.json");
      const raw1 = '{"endpoint":"/v1/responses","model":"m1","requests":[]}';
      await fs.writeFile(batchFile1, raw1, "utf-8");

      const hash1 = hashBatchContent(raw1);
      const hash2 = hashBatchContent(
        '{"endpoint":"/v1/responses","model":"m2","requests":[]}',
      );

      await saveBatchState({
        version: 1,
        batchId: "batch-local-1",
        fileHash: hash1,
        sourcePath: batchFile1,
        endpoint: "/v1/responses",
        model: "m1",
        status: "in_progress",
        submittedAt: "2027-01-01T10:00:00.000Z",
        requestCount: 2,
      });
      await saveBatchState({
        version: 1,
        batchId: "batch-local-2",
        fileHash: hash2,
        sourcePath: "/tmp/b2_or.json",
        endpoint: "/v1/responses",
        model: "m2",
        status: "completed",
        submittedAt: "2027-01-01T11:00:00.000Z",
        requestCount: 4,
      });

      let exitCode = -1;
      let out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "openrouter", "-l"], false);
      });
      expect(exitCode).toBe(0);
      expect(out).toContain("batch-local-1");
      expect(out).toContain("batch-local-2");
      expect(out).toContain("file=b1_or.json");

      // Refuses non-interactive without -f.
      out = await withInteractiveState(false, () =>
        withCapturedConsole(async () => {
          exitCode = await main(["config", "openrouter", "-a"], false);
        }),
      );
      expect(exitCode).toBe(1);
      expect(await listLocalBatchStates()).toHaveLength(2);

      // Delete single entry by local file path.
      out = await withCapturedConsole(async () => {
        exitCode = await main(
          ["config", "openrouter", batchFile1, "-f"],
          false,
        );
      });
      expect(exitCode).toBe(0);
      expect(out).toContain(
        "Deleted 1 local OpenRouter batch tracking record(s)",
      );
      expect((await listLocalBatchStates()).map((r) => r.batchId)).toEqual([
        "batch-local-2",
      ]);

      // Delete remaining via -a -f.
      out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "openrouter", "-a", "-f"], false);
      });
      expect(exitCode).toBe(0);
      expect(await listLocalBatchStates()).toHaveLength(0);

      // Listing when empty prints clean message.
      out = await withCapturedConsole(async () => {
        exitCode = await main(["config", "openrouter", "-l"], false);
      });
      expect(exitCode).toBe(0);
      expect(out).toContain("No local OpenRouter batch tracking files found.");
    });
  });

  describe("config wipe CLI safety gates", () => {
    test("displays help with exact confirmation phrase and touches nothing", async () => {
      const out = await withCapturedConsole(async () => {
        expect(await main(["config", "wipe", "--help"], false)).toBe(0);
      });
      expect(out).toContain("Usage: telocity config wipe");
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

  test("`telocity scripts completions` generates nested completions for `config` subcommands and omits retired `rm`", async () => {
    const script = await withCapturedConsole(async () => {
      expect(await main(["scripts", "completions"], false)).toBe(0);
    });
    expect(script).toContain("edit lang models openrouter reset wipe");
    expect(script).not.toMatch(/^\s{4}rm\)/m);
  });
});
