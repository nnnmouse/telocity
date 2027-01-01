/**
 * The i18n validator must stay importable: `validateI18nFile` is a reusable
 * predicate, and a missing `import.meta.main` guard used to run the whole
 * directory sweep (and possibly `process.exit`) merely on import.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { atomicWriteText } from "../../scripts/atomicwrite.ts";
import { validateI18nFile } from "../../scripts/i18nvalidator.ts";
import { enUS } from "../../src/cmap.ts";

describe("i18n schema validation", () => {
  test("accepts the shipped en-US table", () => {
    expect(validateI18nFile(enUS).isValid).toBe(true);
  });

  test("rejects a non-string message value", () => {
    const broken = JSON.parse(JSON.stringify(enUS)) as Record<string, unknown>;
    const messages = broken["m"] as Record<string, unknown>;
    const commands = messages["c"] as Record<string, unknown>;
    const cfg = commands["cfg"] as Record<string, unknown>;
    cfg["cfgDeletedSuccessfully"] = 42;

    const result = validateI18nFile(broken);
    expect(result.isValid).toBe(false);
  });

  test("atomicWriteText replaces the file and leaves no temp file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "atomicwrite-"));
    try {
      const file = path.join(dir, "locale.json");
      await fs.writeFile(file, "old", "utf-8");

      await atomicWriteText(file, "new");

      expect(await fs.readFile(file, "utf-8")).toBe("new");
      const leftovers = (await fs.readdir(dir)).filter((name) =>
        name.includes(".tmp"),
      );
      expect(leftovers).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
