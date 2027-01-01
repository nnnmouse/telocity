import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";

import type { OpenRouterBatchStateRecord } from "./types.ts";

import { atomicWriteFile, isEnoentError, x } from "../core/index.ts";

export function getOpenRouterBatchesStateDir(): string {
  return path.join(x.a.STATE_DIR, "openrouter", "batches");
}

export function hashBatchContent(raw: string | Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Heuristic for distinguishing a raw OpenRouter batch ID (`batch_...` or
 * `batch-...`) from a local file path when the target path does not exist on
 * disk.
 */
export function isBatchIdCandidate(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) {
    return false;
  }
  return /^batch[_-][A-Za-z0-9_-]+$/.test(trimmed);
}

function getStateFilePath(fileHash: string): string {
  return path.join(getOpenRouterBatchesStateDir(), `${fileHash}.json`);
}

function isStateRecord(value: unknown): value is OpenRouterBatchStateRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["batchId"] === "string" &&
    typeof rec["fileHash"] === "string" &&
    typeof rec["sourcePath"] === "string" &&
    typeof rec["status"] === "string"
  );
}

export async function loadBatchStateByHash(
  fileHash: string,
): Promise<OpenRouterBatchStateRecord | null> {
  try {
    const raw = await readFile(getStateFilePath(fileHash), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return isStateRecord(parsed) ? parsed : null;
  } catch (err) {
    if (isEnoentError(err)) return null;
    return null;
  }
}

export async function saveBatchState(
  record: OpenRouterBatchStateRecord,
): Promise<void> {
  const dir = getOpenRouterBatchesStateDir();
  await mkdir(dir, { recursive: true });
  await atomicWriteFile(
    getStateFilePath(record.fileHash),
    JSON.stringify(record, null, 2) + "\n",
  );
}

export async function removeBatchState(fileHash: string): Promise<boolean> {
  try {
    await unlink(getStateFilePath(fileHash));
    return true;
  } catch (err) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

export async function listLocalBatchStates(): Promise<
  OpenRouterBatchStateRecord[]
> {
  const dir = getOpenRouterBatchesStateDir();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (isEnoentError(err)) return [];
    throw err;
  }

  const records: OpenRouterBatchStateRecord[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readFile(path.join(dir, name), "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (isStateRecord(parsed)) {
        records.push(parsed);
      }
    } catch {
      // Skip corrupted state files rather than breaking listing/lookup.
    }
  }
  return records;
}

export async function findBatchStateById(
  batchId: string,
): Promise<OpenRouterBatchStateRecord | null> {
  const states = await listLocalBatchStates();
  return states.find((rec) => rec.batchId === batchId) ?? null;
}
