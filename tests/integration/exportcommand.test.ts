import { beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import { initTest, withCapturedConsole } from "../testutils.ts";

/**
 * `ex` prints the self-contained paginated-reader HTML page, not a chat or
 * batch data export; the assertions pin the page shell the reader boots on.
 */
describe("Export Command", () => {
  beforeAll(async () => {
    await initTest();
  });

  test("prints the paginated reader HTML document", async () => {
    let exitCode = -1;
    const output = await withCapturedConsole(async () => {
      exitCode = await main(["scripts", "reader"], false);
    });

    expect(exitCode).toBe(0);
    expect(output).toContain("<!DOCTYPE html>");
    expect(output).toContain('<title id="book-title">Telocity Reader</title>');
    expect(output).toContain("<telocity-reader></telocity-reader>");
    expect(output).toContain('<script id="page-data-container"');
    expect(output).toContain('"isCli":false');
  });
});
