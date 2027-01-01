#!/usr/bin/env node
/**
 * Static check that every key in `data/i18n/en-US.json` is referenced from
 * `src/` (`pnpm clean:strings`, also part of `pretest`). Exits 1 and prints the
 * unused keys grouped by top-level section, or 2 when the translation file is
 * missing.
 *
 * A reported key is either a dead string (remove it from the i18n file) or a
 * reference the scan cannot see, for example a key composed at runtime; only
 * those dynamic false positives belong in one of the allowlists below.
 */
import fs from "node:fs";
import path from "node:path";

const JSON_PATH = path.resolve(process.cwd(), "data/i18n/en-US.json");
const SRC_DIR = path.resolve(process.cwd(), "src");
const CMAP_PATH = path.resolve(process.cwd(), "src/cmap.ts");
const FILE_EXT_WHITELIST = [".ts", ".tsx", ".js", ".jsx", ".html", ".json"];

const IGNORE_DIRS = ["node_modules", "dist", "build", ".git", "tp"];

/**
 * Subtrees exempted wholesale because they are consumed as objects rather than
 * by dotted key: `help.generic` goes through `generateHelpText`, `m.c.rd` is
 * handed to the reader page as `pageData`, and `languages` is walked as data
 * by `resolveLanguageName`. Add a subtree only if the whole object is used.
 */
const WHOLESALE_SUBTREES = ["m.c.rd", "help.generic", "languages"];

/**
 * Keys built at runtime from preset metadata: `helptext_key` values such as
 * `models.instruct` are resolved as `m.c.models.*` by `getPresetHelpText`, so
 * the individual strings never appear literally in `src/`.
 */
const DYNAMIC_PREFIXES = ["m.c.models."];

/**
 * Extracts the registered aliases from a `commandMap` source literal. Only
 * complete `alias: () =>` entries on their own line match, so continuation
 * lines and wrapped import calls can no longer leak junk into the alias list.
 * A formatting drift yields an empty list, which `getCommandAliases` treats as
 * a hard failure.
 */
export function parseCommandAliases(source: string): string[] {
  const aliases: string[] = [];
  const pattern = /^\s{2,}([A-Za-z][A-Za-z0-9_]*):\s*\(\)\s*=>/gm;

  for (const match of source.matchAll(pattern)) {
    const alias = match[1];
    if (alias && alias !== "_default") aliases.push(alias);
  }
  return aliases;
}

/**
 * Reads the alias list from `src/cmap.ts`, mirroring what the CLI can dispatch.
 * Needed because a `help.commands.<alias>` entry is passed around as an object,
 * so its leaf keys (`usage`, `flags`, ...) never appear literally in the
 * source. Fails loudly when the scrape stops matching: silently returning []
 * used to report every help leaf as unused for the wrong reason.
 */
function getCommandAliases(): string[] {
  if (!fs.existsSync(CMAP_PATH)) {
    console.error(`Failed to locate command registry at '${CMAP_PATH}'.`);
    process.exit(2);
  }
  const content = fs.readFileSync(CMAP_PATH, "utf8");
  const aliases = parseCommandAliases(content);

  if (aliases.length === 0) {
    console.error(
      `Failed to parse commandMap aliases from '${CMAP_PATH}'. ` +
        "Expected entries formatted as 'alias: () => import(...)'.",
    );
    process.exit(2);
  }
  return aliases;
}

function getFiles(dir: string): string[] {
  let results: string[] = [];
  if (!fs.existsSync(dir)) return [];

  const list = fs.readdirSync(dir);
  for (const file of list) {
    if (IGNORE_DIRS.includes(file)) continue;
    const fullPath = path.join(dir, file);
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      results = results.concat(getFiles(fullPath));
    } else if (FILE_EXT_WHITELIST.includes(path.extname(file))) {
      results.push(fullPath);
    }
  }
  return results;
}

function flatten(obj: unknown, prefix = ""): string[] {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return [];
  }

  const keys: string[] = [];
  const record = obj as Record<string, unknown>;

  for (const k in record) {
    const val = record[k];
    const newKey = prefix ? `${prefix}.${k}` : k;

    if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      keys.push(...flatten(val, newKey));
    } else {
      keys.push(newKey);
    }
  }
  return keys;
}

function run(): void {
  console.log("Starting Telocity comprehensive i18n scan...");

  if (!fs.existsSync(JSON_PATH)) {
    console.error(`Missing translation file: ${JSON_PATH}`);
    process.exit(2);
  }

  const cmdAliases = getCommandAliases();
  const i18n: unknown = JSON.parse(fs.readFileSync(JSON_PATH, "utf8"));
  const allKeys = flatten(i18n);
  const files = getFiles(SRC_DIR);

  console.log(
    `Scanning ${files.length} source files (including local vendoring)...`,
  );
  const fileContents = files
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n---\n");

  const unused: string[] = [];

  for (const key of allKeys) {
    if (WHOLESALE_SUBTREES.some((p) => key.startsWith(p))) continue;
    if (DYNAMIC_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (key.startsWith("help.commands.")) {
      const alias = key.split(".")[2];
      // A registered alias owns every leaf of its help entry.
      if (alias && cmdAliases.includes(alias)) continue;
    }

    const regexPattern = key
      .split(".")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\?\\.]+");
    const searchRegex = new RegExp(regexPattern);
    if (searchRegex.test(fileContents)) {
      continue;
    }

    if (
      fileContents.includes(`"${key}"`) ||
      fileContents.includes(`'${key}'`)
    ) {
      continue;
    }

    unused.push(key);
  }

  if (unused.length > 0) {
    console.log(`\nFound ${unused.length} unused keys:`);
    const grouped: Record<string, string[]> = {};
    for (const k of unused) {
      const top = k.split(".")[0] || "other";
      if (!grouped[top]) grouped[top] = [];
      grouped[top].push(k);
    }

    for (const [group, keys] of Object.entries(grouped)) {
      console.log(`\n[${group.toUpperCase()}]`);
      for (const k of keys) console.log(`  ${k}`);
    }
    process.exit(1);
  } else {
    console.log("\nAll i18n keys are accounted for.");
    process.exit(0);
  }
}

if (import.meta.main) {
  run();
}
