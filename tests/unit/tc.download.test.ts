/**
 * Isolated `tc` tests covering tokenizer downloads, anomaly reporting, and CLI
 * branch handling without touching the real `STATE_DIR`, the network, or real
 * tokenizer files. Downloads use 2-byte mocked `ReadableStream` bodies in a
 * temp `STATE_DIR`, and `countTokensInParallel` is mocked at the worker seam.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

const { countTokensMock, shutdownMock } = vi.hoisted(() => ({
  countTokensMock: vi.fn<
    (
      model: string,
      inputs: Array<{
        text: string;
        options?: { add_special_tokens?: boolean };
      }>,
    ) => Promise<number[]>
  >(),
  shutdownMock: vi.fn<() => void>(),
}));

vi.mock("../../src/libs/vendoring/index.ts", () => ({
  countTokensInParallel: countTokensMock,
  shutdownTokenCounter: shutdownMock,
}));

import TcCommand from "../../src/commands/tccommand.ts";
import * as appCore from "../../src/libs/core/index.ts";
import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  withInteractiveState,
  type TestEnvironment,
} from "../testutils.ts";

class ExposedTcCommand extends TcCommand {
  public download(modelName: string): Promise<void> {
    return this.handleModelDownload(modelName);
  }
}

function streamResponse(
  body: string,
  init: { ok?: boolean; status?: number; statusText?: string } = {},
): Response {
  const { ok = true, status = 200, statusText = "OK" } = init;
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    ok,
    status,
    statusText,
    body: stream,
  } as unknown as Response;
}

async function seedDummyTokenizer(
  stateDir: string,
  modelName: string,
): Promise<void> {
  const modelsDir = path.join(stateDir, "models");
  await fs.mkdir(modelsDir, { recursive: true });
  await fs.writeFile(path.join(modelsDir, `${modelName}.json`), "{}", "utf-8");
  await fs.writeFile(
    path.join(modelsDir, `${modelName}_config.json`),
    "{}",
    "utf-8",
  );
}

describe("TcCommand download & branch coverage (isolated)", () => {
  let testEnv: TestEnvironment;
  let origIsTTY: boolean | undefined;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
    origIsTTY = process.stdin.isTTY;
  });

  afterAll(async () => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: origIsTTY,
      writable: true,
      configurable: true,
    });
    await teardownTestEnvironment(testEnv);
  });

  beforeEach(async () => {
    countTokensMock.mockReset();
    shutdownMock.mockReset();
    await fs.rm(
      path.join(appCore.AppStateSingleton.getInstance().STATE_DIR, "models"),
      {
        recursive: true,
        force: true,
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function run(
    args: string[],
  ): Promise<{ code: number; output: string }> {
    let code = 0;
    const output = await withCapturedConsole(async () => {
      code = await main(args, false);
    });
    return { code, output };
  }

  function modelsDir(): string {
    return path.join(
      appCore.AppStateSingleton.getInstance().STATE_DIR,
      "models",
    );
  }

  test("rejects an unknown model name before creating directories or fetching", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cmd = new ExposedTcCommand();

    await withCapturedConsole(async () => {
      await expect(cmd.download("not-a-model")).rejects.toThrow(/not-a-model/);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("skips download when both tokenizer files already exist", async () => {
    await seedDummyTokenizer(
      appCore.AppStateSingleton.getInstance().STATE_DIR,
      "qwen",
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cmd = new ExposedTcCommand();

    await cmd.download("qwen");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("downloads both tokenizer files atomically without leaving temp files", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);
        const payload = url.endsWith("tokenizer_config.json")
          ? '{"cfg":true}'
          : '{"tok":true}';
        return Promise.resolve(streamResponse(payload));
      });
    const cmd = new ExposedTcCommand();

    const output = await withCapturedConsole(async () => {
      await cmd.download("qwen");
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(
      await fs.readFile(path.join(modelsDir(), "qwen.json"), "utf-8"),
    ).toBe('{"tok":true}');
    expect(
      await fs.readFile(path.join(modelsDir(), "qwen_config.json"), "utf-8"),
    ).toBe('{"cfg":true}');
    const leftovers = (await fs.readdir(modelsDir())).filter((f) =>
      f.endsWith(".tmp"),
    );
    expect(leftovers).toEqual([]);
    expect(output).toContain("qwen.json");
  });

  test("cancels body, removes temp files, and surfaces HTTP failures", async () => {
    const cancelSpy = vi.fn(() => Promise.resolve());
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
      body: { cancel: cancelSpy },
    } as unknown as Response);
    const cmd = new ExposedTcCommand();

    await withCapturedConsole(async () => {
      await expect(cmd.download("index")).rejects.toThrow(/404/);
    });
    expect(cancelSpy).toHaveBeenCalled();
    expect(await fs.readdir(modelsDir())).toEqual([]);
  });

  test("rejects responses with a null body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      body: null,
    } as unknown as Response);
    const cmd = new ExposedTcCommand();

    await withCapturedConsole(async () => {
      await expect(cmd.download("deepseek")).rejects.toThrow(/null/i);
    });
    expect(await fs.readdir(modelsDir())).toEqual([]);
  });

  test("aborts the sibling download when one file fails and cleans up temp files", async () => {
    let siblingAborted = false;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url.endsWith("tokenizer_config.json")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            siblingAborted = true;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Promise.resolve(
        streamResponse("denied", {
          ok: false,
          status: 500,
          statusText: "Server Error",
        }),
      );
    });
    const cmd = new ExposedTcCommand();

    await withCapturedConsole(async () => {
      await expect(cmd.download("qwen")).rejects.toThrow(/500/);
    });
    expect(siblingAborted).toBe(true);
    expect(await fs.readdir(modelsDir())).toEqual([]);
  });

  test("maps AbortError from fetch to the hard timeout error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      const err = new Error("timed out");
      err.name = "AbortError";
      return Promise.reject(err);
    });
    const cmd = new ExposedTcCommand();

    await withCapturedConsole(async () => {
      await expect(cmd.download("qwen")).rejects.toThrow(
        /hard timeout exceeded/i,
      );
    });
  });

  test("displays help and always shuts down the token counter", async () => {
    const result = await run(["tokens", "--help"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("Usage: telocity tokens");
    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });

  test("rejects missing source, empty files, and unknown tokenizer names", async () => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: true,
      configurable: true,
    });

    const missing = await run(["tokens"]);
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("Source path is required.");

    const emptyPath = path.join(testEnv.outDir, "tc-empty.txt");
    await fs.writeFile(emptyPath, "   \n\n", "utf-8");
    const empty = await run(["tokens", "-p", "qwen", emptyPath]);
    expect(empty.code).toBe(1);
    expect(empty.output).toMatch(/empty/i);

    const textPath = path.join(testEnv.outDir, "tc-unknown.txt");
    await fs.writeFile(textPath, "hello world\n", "utf-8");
    const unknown = await run(["tokens", "-p", "totally-unknown", textPath]);
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain("totally-unknown");
  });

  test("reads piped stdin, resolves tokenizer fallback by substring, and prints anomaly bands", async () => {
    await seedDummyTokenizer(
      appCore.AppStateSingleton.getInstance().STATE_DIR,
      "qwen",
    );
    const stdinSpy = vi
      .spyOn(appCore, "readStdin")
      .mockResolvedValue("a\nb\nc\nd\ne\n");
    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      writable: true,
      configurable: true,
    });
    // Median = 10; 25 sits in 2x–3x, 40 sits in >=3x.
    countTokensMock.mockResolvedValueOnce([10, 10, 10, 25, 40]);

    try {
      const result = await withInteractiveState(true, () =>
        run(["tokens", "-p", "qwen4-custom", "-c", "1"]),
      );
      expect(result.code).toBe(0);
      expect(stdinSpy).toHaveBeenCalledTimes(1);
      expect(countTokensMock).toHaveBeenCalledWith("qwen", expect.any(Array));
      expect(result.output).toContain("qwen:");
      expect(result.output).toContain("25");
      expect(result.output).toContain("40");
      expect(result.output).toMatch(/over 200%/i);
      expect(result.output).toMatch(/over 300%/i);
    } finally {
      stdinSpy.mockRestore();
      Object.defineProperty(process.stdin, "isTTY", {
        value: origIsTTY,
        writable: true,
        configurable: true,
      });
    }
  });

  test("prints JSONL anomaly bands using request custom_ids", async () => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: true,
      configurable: true,
    });
    await seedDummyTokenizer(
      appCore.AppStateSingleton.getInstance().STATE_DIR,
      "index",
    );
    const jsonlPath = path.join(testEnv.outDir, "tc-anomalies.jsonl");
    const lines = [1, 2, 3, 4, 5].map((i) =>
      JSON.stringify({
        custom_id: `req-${i}`,
        response: {
          status_code: 200,
          body: { choices: [{ message: { content: `msg ${i}` } }] },
        },
      }),
    );
    await fs.writeFile(jsonlPath, lines.join("\n") + "\n", "utf-8");
    countTokensMock.mockResolvedValueOnce([10, 10, 10, 24, 35]);

    const result = await run(["tokens", "-p", "index", jsonlPath]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("[req-4]");
    expect(result.output).toContain("[req-5]");
    expect(result.output).toContain("24");
    expect(result.output).toContain("35");
  });
});
