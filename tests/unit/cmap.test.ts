/**
 * Pins `loadLocaleData` and the locale registry: every registry entry has a
 * shipped file and a working loader, `en-US` comes from the bundled table, and
 * a tag outside `getLocaleInfoMap` yields null. The registry drives the SEA
 * assets, so a mismatch would otherwise degrade a locale to English silently.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { getLocaleInfoMap, loadLocaleData } from "../../src/cmap.ts";

describe("locale data loading", () => {
  test("loads every registered locale", async () => {
    for (const locale of Object.keys(getLocaleInfoMap())) {
      const data = await loadLocaleData(locale);
      expect(data, locale).not.toBeNull();
      expect(Object.keys(data ?? {}).length, locale).toBeGreaterThan(0);
    }
  });

  test("the registry matches the shipped locale files", () => {
    const i18nDir = path.join(process.cwd(), "data", "i18n");
    const files = fs
      .readdirSync(i18nDir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length))
      .sort();

    expect(Object.keys(getLocaleInfoMap()).sort()).toEqual(files);
  });

  test("returns the bundled English table", async () => {
    const english = await loadLocaleData("en-US");

    expect(english).not.toBeNull();
    expect(english).toHaveProperty("e");
    expect(english).toHaveProperty("m");
  });

  test("returns null for unsupported or empty locales", async () => {
    expect(await loadLocaleData("de-DE")).toBeNull();
    expect(await loadLocaleData("")).toBeNull();
  });
});
