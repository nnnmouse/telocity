import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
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
 * Telocity-specific `config` subcommand integration tests:
 * - `config models` (tokenizer cache listing and deletion)
 * - `config openrouter` (local OpenRouter batch ledger listing and cleanup)
 * - Retired top-level `rm` and nested completions for telocity subcommands
 */
describe("Config Multitool Command (Telocity Extensions)", () => {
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

  test("exposes telocity-specific config subcommands and retires top-level `rm`", async () => {
    const output = await withCapturedConsole(async () => {
      expect(await main(["config"], false)).toBe(0);
    });
    expect(output).toContain("models");
    expect(output).toContain("openrouter");

    let exitCode = -1;
    const rmOut = await withCapturedConsole(async () => {
      exitCode = await main(["rm", "-h"], false);
    });
    expect(exitCode).toBe(1);
    expect(rmOut).toMatch(/rm/i);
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

  test("`telocity scripts completions` generates nested completions for `config` subcommands and omits retired `rm`", async () => {
    const script = await withCapturedConsole(async () => {
      expect(await main(["scripts", "completions"], false)).toBe(0);
    });
    expect(script).toContain("edit lang models openrouter reset wipe");
    expect(script).not.toMatch(/^\s{4}rm\)/m);
  });
});
