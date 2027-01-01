/**
 * Replaces a text file through a same-directory temp file, so a crash or a full
 * disk leaves the previous content intact instead of a half-written locale or
 * config. Script-local on purpose: build tooling should not need the app
 * runtime just to write a file atomically.
 */
import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export async function atomicWriteText(
  filePath: string,
  data: string,
): Promise<void> {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(
    directory,
    `.${base}.${randomBytes(4).toString("hex")}.tmp`,
  );

  try {
    await writeFile(tempPath, data, { encoding: "utf-8", flag: "wx" });
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => undefined);
    throw err;
  }
}
