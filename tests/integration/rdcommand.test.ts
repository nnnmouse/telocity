/**
 * `rd -p` used to reach `server.listen(NaN)`, which throws a raw Node range
 * error after the file read and UDP probe. Validation now fails fast with a
 * localized `INVALID_PORT` before any server work.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
  type TestEnvironment,
} from "../testutils.ts";

describe("rd port validation", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  async function run(args: string[]): Promise<{
    code: number;
    output: string;
  }> {
    let code = 0;
    const output = await withCapturedConsole(async () => {
      code = await main(args, false);
    });
    return { code, output };
  }

  test("rejects a non-numeric port before starting the server", async () => {
    const result = await run(["reader", "-p", "abc"]);

    expect(result.code).toBe(1);
    expect(result.output).toContain("Invalid port");
    expect(result.output).toContain("abc");
  });

  test("rejects an out-of-range or decimal port", async () => {
    // `-1` never reaches the command: parseArgs treats it as an option token.
    for (const port of ["70000", "80.5"]) {
      const result = await run(["reader", "-p", port]);

      expect(result.code, port).toBe(1);
      expect(result.output, port).toContain("Invalid port");
    }
  });
});
