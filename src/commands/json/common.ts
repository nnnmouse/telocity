import { readFile } from "node:fs/promises";

import { createError, simpleTemplate, x } from "../../libs/core/index.ts";

export async function readJsonFile(filePath: string): Promise<unknown> {
  const { a } = x;
  try {
    return JSON.parse(await readFile(filePath, "utf-8")) as unknown;
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.jd.invalidJson, { FilePath: filePath }),
      { cause: err, code: "INVALID_JSON" },
    );
  }
}

export function findMissingKeys(source: unknown, target: unknown): unknown {
  if (typeof source !== "object" || source === null) {
    return undefined;
  }

  const sourceObj = source as Record<string, unknown>;
  const targetObj =
    typeof target === "object" && target !== null
      ? (target as Record<string, unknown>)
      : undefined;

  const missing: Record<string, unknown> = {};
  let hasMissing = false;

  for (const key of Object.keys(sourceObj)) {
    if (!targetObj || !(key in targetObj)) {
      missing[key] = sourceObj[key];
      hasMissing = true;
    } else {
      const sourceVal = sourceObj[key];
      const targetVal = targetObj[key];

      if (typeof sourceVal === "object" && sourceVal !== null) {
        const subMissing = findMissingKeys(sourceVal, targetVal);
        if (subMissing !== undefined) {
          missing[key] = subMissing;
          hasMissing = true;
        }
      }
    }
  }

  return hasMissing ? missing : undefined;
}

export function deepMergeJson(target: unknown, source: unknown): unknown {
  if (typeof source !== "object" || source === null) {
    return source;
  }

  const sourceObj = source as Record<string, unknown>;
  let targetObj =
    typeof target === "object" && target !== null
      ? (target as Record<string, unknown>)
      : {};

  targetObj = { ...targetObj };

  for (const key of Object.keys(sourceObj)) {
    const sourceVal = sourceObj[key];
    const targetVal = targetObj[key];

    if (typeof sourceVal === "object" && sourceVal !== null) {
      targetObj[key] = deepMergeJson(targetVal, sourceVal);
    } else {
      targetObj[key] = sourceVal;
    }
  }

  return targetObj;
}

export interface JsonLeaf {
  path: string[];
  value: unknown;
}

export function flattenJsonLeaves(
  obj: unknown,
  pathParts: string[] = [],
): JsonLeaf[] {
  if (typeof obj !== "object" || obj === null) {
    return [{ path: pathParts, value: obj }];
  }

  const results: JsonLeaf[] = [];
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    results.push(...flattenJsonLeaves(record[key], [...pathParts, key]));
  }
  return results;
}

export function unflattenJsonLeaves(
  leaves: readonly JsonLeaf[],
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const { path: p, value } of leaves) {
    let current = root;
    for (let i = 0; i < p.length; i++) {
      const part = p[i]!;
      if (i === p.length - 1) {
        current[part] = value;
      } else {
        if (
          !(part in current) ||
          typeof current[part] !== "object" ||
          current[part] === null
        ) {
          current[part] = {};
        }
        current = current[part] as Record<string, unknown>;
      }
    }
  }
  return root;
}
