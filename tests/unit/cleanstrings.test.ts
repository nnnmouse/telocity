/**
 * Pins the `commandMap` scrape used by `cleanstrings`. The live registry must
 * yield clean lowercase aliases (the old split-on-colon scrape leaked wrapped
 * import expressions), and a formatting drift must yield [] so the script can
 * fail loudly instead of marking every `help.commands.*` leaf unused.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { parseCommandAliases } from "../../scripts/cleanstrings.ts";

describe("commandMap scraping", () => {
  test("parses the live command registry", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src", "cmap.ts"),
      "utf-8",
    );
    const aliases = parseCommandAliases(source);

    expect(aliases).toContain("config");
    expect(aliases).toContain("help");
    expect(aliases).not.toContain("_default");
    expect(aliases.every((alias) => /^[a-z][a-z0-9]*$/.test(alias))).toBe(true);
    expect(new Set(aliases).size).toBe(aliases.length);
  });

  test("returns nothing for a drift the anchored parser cannot read", () => {
    const drifted =
      'const commandMap = { bt: () => import("./x"), br: () => import("./y") } satisfies Record<string, unknown>;';

    expect(parseCommandAliases(drifted)).toEqual([]);
  });
});
