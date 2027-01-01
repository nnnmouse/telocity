#!/usr/bin/env node
/**
 * `pnpm schema`: normalizes and reformats every `data/i18n/*.json` in place,
 * then regenerates the strict translation schema and stores it in the
 * `internaltranslation` preset's `response_format` inside
 * `template.config.json`. All files are parsed and transformed before the first
 * write, and each file is replaced through a temp file, so a malformed locale
 * or a failed write cannot leave a partially rewritten tree.
 *
 * The schema mirrors the current en-US exactly (all keys required, no extra
 * keys), so it is what keeps translated locales on the same key set; generate
 * it from the en-US you intend to ship, before `pnpm translate`. The target
 * preset needs a `model` block on its `default` variant, or on `reasoning`
 * (falling back to `instruct`) for a dual-variant preset, else exit 1.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { atomicWriteText } from "./atomicwrite.ts";

const TARGET_PRESETS = [
  "internaltranslationonline",
  "internaltranslationlocal",
];
const CONFIG_PATH = "./data/config/template.config.json";
const I18N_PATH = "./data/i18n/en-US.json";
const I18N_DIR = path.dirname(I18N_PATH);

// ----------------------------------------------------------------------
//  Deterministic formatting helpers
// ----------------------------------------------------------------------

/**
 * Recursively converts any "aliases" field that is a string into an array.
 * Splits by commas, trims whitespace, filters empty strings.
 * Leaves existing arrays untouched.
 */
function normalizeAliases(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;

  if (Array.isArray(obj)) {
    return obj.map(normalizeAliases);
  }

  const record = obj as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (key === "aliases" && typeof value === "string") {
      const aliasesArray = value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      result[key] = aliasesArray;
    } else {
      result[key] = normalizeAliases(value);
    }
  }
  return result;
}

/**
 * Recursively sorts array elements (primitive values) alphabetically.
 * Does NOT change order of objects inside arrays (keeps them as-is).
 */
function sortArrayElements(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    const sortedArray = obj.map((item) => sortArrayElements(item));
    // Only sort if all items are primitive (string/number)
    if (
      sortedArray.every(
        (item) => typeof item === "string" || typeof item === "number",
      )
    ) {
      sortedArray.sort((a, b) => String(a).localeCompare(String(b)));
    }
    return sortedArray;
  }
  if (obj !== null && typeof obj === "object") {
    const record = obj as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      result[key] = sortArrayElements(record[key]);
    }
    return result;
  }
  return obj;
}

/**
 * Recursively sorts object keys alphabetically.
 */
function sortJsonObject(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return obj;
  }

  const record = obj as Record<string, unknown>;
  const sortedRecord: Record<string, unknown> = {};
  const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));

  for (const k of keys) {
    sortedRecord[k] = sortJsonObject(record[k]);
  }

  return sortedRecord;
}

/**
 * Pretty-prints with mixed compact/expanded layout: a value stays on one line
 * while its compact form fits `maxLength`, otherwise it expands by `indent`.
 * Locale files and the template are both written through it here, then
 * re-run through the formatter (`pnpm schema` chains `pnpm fmt`). Trailing
 * newline.
 */
function stringifyReadable(obj: unknown, maxLength = 80, indent = 2): string {
  const space = " ".repeat(indent);

  function toCompact(val: unknown): string {
    if (val === null || typeof val !== "object") {
      return JSON.stringify(val);
    }

    if (Array.isArray(val)) {
      const items = (val as unknown[]).map((v: unknown): string => {
        return toCompact(v === undefined ? null : v);
      });
      return `[${items.join(", ")}]`;
    }

    const record = val as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(record)) {
      const v = record[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}: ${toCompact(v)}`);
    }

    if (parts.length === 0) {
      return "{}";
    }
    return `{ ${parts.join(", ")} }`;
  }

  function _stringify(val: unknown, currentIndent: string): string {
    if (val === null || typeof val !== "object") {
      return JSON.stringify(val);
    }

    const compact = toCompact(val);
    if (compact.length <= maxLength) {
      return compact;
    }

    const nextIndent = currentIndent + space;

    if (Array.isArray(val)) {
      const expanded = (val as unknown[]).map((v: unknown): string => {
        return _stringify(v === undefined ? null : v, nextIndent);
      });
      return `[\n${nextIndent}${expanded.join(`,\n${nextIndent}`)}\n${currentIndent}]`;
    }

    const record = val as Record<string, unknown>;
    const keys = Object.keys(record);
    const parts: string[] = [];
    for (const k of keys) {
      const v = record[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}: ${_stringify(v, nextIndent)}`);
    }

    if (parts.length === 0) {
      return "{}";
    }
    return `{\n${nextIndent}${parts.join(`,\n${nextIndent}`)}\n${currentIndent}}`;
  }

  return _stringify(obj, "") + "\n";
}

/**
 * Generates a strict JSON Schema from an example object: every key is
 * required, objects are closed, and array items take the first element's
 * shape. Because it infers from data it widens silently — non-string scalars
 * (number, boolean, null) become `{ type: "string" }`, and an empty array
 * becomes a string array.
 */
function generateStrictJsonSchema(obj: unknown): Record<string, unknown> {
  if (Array.isArray(obj)) {
    if (obj.length === 0) {
      return { type: "array", items: { type: "string" } };
    }
    const itemSchema = generateStrictJsonSchema(obj[0]);
    return { type: "array", items: itemSchema };
  }

  if (typeof obj === "string") {
    return { type: "string" };
  }

  if (typeof obj === "object" && obj !== null) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    const sortedEntries = Object.entries(obj).sort((a, b) =>
      a[0].localeCompare(b[0]),
    );

    for (const [key, value] of sortedEntries) {
      properties[key] = generateStrictJsonSchema(value);
      required.push(key);
    }

    return {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    };
  }

  return { type: "string" };
}

// ----------------------------------------------------------------------
//  Main: normalise + sort + format ALL i18n files, then update config
// ----------------------------------------------------------------------

async function main() {
  try {
    // 1. Process ALL i18n JSON files (including en-US) deterministically
    const files = await readdir(I18N_DIR);
    const jsonFiles = files.filter((f) => f.endsWith(".json"));

    console.log(
      `Formatting ${jsonFiles.length} locale file(s) in '${I18N_DIR}'...`,
    );

    let enData: unknown = null;
    const formattedFiles: Array<{ filePath: string; formatted: string }> = [];

    // Parse and transform every locale first: a malformed file must abort the
    // run before any locale has been rewritten.
    for (const file of jsonFiles) {
      const filePath = path.join(I18N_DIR, file);
      const content = await readFile(filePath, "utf-8");
      let parsed = JSON.parse(content);

      // Apply all deterministic transformations
      parsed = normalizeAliases(parsed);
      parsed = sortArrayElements(parsed);
      parsed = sortJsonObject(parsed);

      const formatted = stringifyReadable(parsed);
      formattedFiles.push({ filePath, formatted });

      if (file === path.basename(I18N_PATH)) {
        enData = parsed; // keep for schema generation
      }
    }

    for (const { filePath, formatted } of formattedFiles) {
      await atomicWriteText(filePath, formatted);
      console.log(`✓ Formatted: ${filePath}`);
    }

    if (!enData) {
      throw new Error(`Could not find or parse ${I18N_PATH}`);
    }

    // 2. Generate strict JSON Schema from the cleaned en-US data
    console.log(
      `Generating strict JSON Schema for preset(s): ${TARGET_PRESETS.join(", ")}...`,
    );
    const strictSchema = generateStrictJsonSchema(enData);

    // 3. Update template.config.json with the new response_format
    const configContent = await readFile(CONFIG_PATH, "utf-8");
    const configData = JSON.parse(configContent) as Record<string, unknown>;

    const paramConfigs = configData["PARAM_CONFIGS"] as
      | Record<string, Record<string, unknown>>
      | undefined;

    for (const targetPreset of TARGET_PRESETS) {
      if (!paramConfigs || !paramConfigs[targetPreset]) {
        console.error(
          `Error: Preset '${targetPreset}' not found under PARAM_CONFIGS in ${CONFIG_PATH}`,
        );
        process.exit(1);
      }

      const preset = paramConfigs[targetPreset]!;
      const reasoningType = preset["reasoningType"] as string | undefined;
      let variant: Record<string, unknown> | undefined;

      if (
        reasoningType === "instruct_only" ||
        reasoningType === "reason_only"
      ) {
        variant = preset["default"] as Record<string, unknown> | undefined;
      } else if (reasoningType === "reason_and_instruct") {
        variant = (preset["reasoning"] ?? preset["instruct"]) as
          | Record<string, unknown>
          | undefined;
      }

      if (!variant || !variant["model"]) {
        console.error(
          `Error: Could not locate variant or model parameters inside preset '${targetPreset}'`,
        );
        process.exit(1);
      }

      const modelParams = variant["model"] as Record<string, unknown>;

      modelParams["response_format"] = [
        true,
        {
          type: "json_schema",
          json_schema: {
            name: "telocity_i18n_translation",
            strict: true,
            schema: structuredClone(strictSchema),
          },
        },
      ];
    }

    await atomicWriteText(CONFIG_PATH, stringifyReadable(configData));
    console.log(`Successfully updated response_format in '${CONFIG_PATH}'!`);
  } catch (err) {
    console.error("An error occurred during execution:", err);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
