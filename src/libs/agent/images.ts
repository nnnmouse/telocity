/**
 * Image loading shared by agent tools and chat. Local files are classified by
 * extension, remote ones by `Content-Type` (falling back to the URL extension);
 * bytes are never sniffed. Two capability levels exist: formats the loader
 * understands (including `.bmp`) and formats the model accepts
 * (png/jpeg/gif/webp), so a recognized image can still be refused. Both
 * loaders default to `IMAGE_MAX_BYTES` (20 MiB); callers may pass a smaller
 * cap.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import type { AgentImageAttachment } from "./types.ts";

export const IMAGE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_IMAGE_FETCH_TIMEOUT_SEC = 30;

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> =
  Object.freeze({
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
  });

export const SUPPORTED_MODEL_IMAGE_MIME_BY_EXT: Readonly<
  Record<string, string>
> = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
});

export const SUPPORTED_MODEL_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export type ImageLoadErrorCode =
  | "INVALID_URL"
  | "UNSUPPORTED_SCHEME"
  | "IS_DIRECTORY"
  | "UNSUPPORTED_FORMAT"
  | "TOO_LARGE"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NOT_IMAGE"
  | "IO_ERROR"
  | "NETWORK_ERROR";

export type ImageLoadResult =
  | { ok: true; attachment: AgentImageAttachment }
  | {
      ok: false;
      code: ImageLoadErrorCode;
      message: string;
      mimeType?: string;
      bytes?: number;
      status?: number;
      cause?: unknown;
    };

export function normalizeMimeType(contentType: string): string {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

export function normalizeImageMime(mime: string): string | undefined {
  const normalized = normalizeMimeType(mime);
  if (normalized === "image/jpg") {
    return "image/jpeg";
  }
  return SUPPORTED_MODEL_IMAGE_MIMES.has(normalized) ? normalized : undefined;
}

export function buildImageAttachment(
  buffer: Buffer,
  mimeType: string,
  source: string,
): AgentImageAttachment {
  return {
    mimeType,
    dataUrl: `data:${mimeType};base64,${buffer.toString("base64")}`,
    source,
    bytes: buffer.length,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isHttpUrl(raw: string): boolean {
  return /^https?:\/\//i.test(stripOuterQuotes(raw));
}

/**
 * Reads at most `maxBytes` from a fetch response, cancelling the stream once
 * the cap is hit, and reports whether truncation happened. Without a readable
 * stream the whole body is buffered first, so the cap only applies to what is
 * kept.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(
          value.buffer,
          value.byteOffset,
          value.byteLength,
        );
        if (total + buf.length > maxBytes) {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            total += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      reader.releaseLock();
    }
    return { buffer: Buffer.concat(chunks, total), truncated };
  }

  const rawBuf =
    typeof response.arrayBuffer === "function"
      ? Buffer.from(await response.arrayBuffer())
      : Buffer.from(await response.text(), "utf-8");
  if (rawBuf.length > maxBytes) {
    return { buffer: rawBuf.subarray(0, maxBytes), truncated: true };
  }
  return { buffer: rawBuf, truncated: false };
}

export interface LoadImageFromFileOptions {
  maxBytes?: number;
  sourceLabel?: string;
}

/**
 * Loads a local image for attachment. The extension decides the MIME type;
 * directories and non-image extensions are refused, and size is checked from
 * `stat` before the read. A recognized but unsupported format (`.bmp`) gets its
 * own error code so callers can report it as an informational notice.
 */
export async function loadImageFromFile(
  filePath: string,
  options: LoadImageFromFileOptions = {},
): Promise<ImageLoadResult> {
  const maxBytes = options.maxBytes ?? IMAGE_MAX_BYTES;
  const sourceLabel = options.sourceLabel ?? filePath;

  try {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      return {
        ok: false,
        code: "IS_DIRECTORY",
        message: `Cannot read "${sourceLabel}": path is a directory.`,
      };
    }

    const ext = path.extname(filePath).toLowerCase();
    const knownMime = IMAGE_MIME_BY_EXT[ext];
    const supportedMime = SUPPORTED_MODEL_IMAGE_MIME_BY_EXT[ext];
    if (!supportedMime) {
      return {
        ok: false,
        code: knownMime ? "UNSUPPORTED_FORMAT" : "NOT_IMAGE",
        mimeType: knownMime,
        bytes: info.size,
        message: knownMime
          ? `Image ${sourceLabel} [${knownMime}] (${info.size} bytes) cannot be attached visually (supported formats: png, jpg/jpeg, gif, webp).`
          : `Unsupported image file "${sourceLabel}" (supported formats: png, jpg/jpeg, gif, webp).`,
      };
    }

    if (info.size > maxBytes) {
      return {
        ok: false,
        code: "TOO_LARGE",
        mimeType: supportedMime,
        bytes: info.size,
        message: `Cannot read image "${sourceLabel}": file size (${info.size} bytes) exceeds the ${Math.floor(maxBytes / (1024 * 1024))}MB limit.`,
      };
    }

    const imageBuf = await readFile(filePath);
    return {
      ok: true,
      attachment: buildImageAttachment(imageBuf, supportedMime, sourceLabel),
    };
  } catch (err) {
    return {
      ok: false,
      code: "IO_ERROR",
      message: err instanceof Error ? err.message : String(err),
      cause: err,
    };
  }
}

export interface LoadImageFromUrlOptions {
  maxBytes?: number;
  timeoutSec?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  userAgent?: string;
}

/**
 * Downloads a remote image and returns a base64 data-URL attachment. Guards:
 * http(s) only, redirects re-checked, response must be ok, and the body is
 * capped while streaming. The MIME type comes from `Content-Type`, falling back
 * to the URL's extension only for a missing or `application/octet-stream` type;
 * a truncated download counts as too large. An abort rethrows the caller's
 * error; timeouts and network failures resolve as error results.
 */
export async function loadImageFromUrl(
  rawUrl: string,
  options: LoadImageFromUrlOptions = {},
): Promise<ImageLoadResult> {
  const maxBytes = options.maxBytes ?? IMAGE_MAX_BYTES;
  const timeoutSec = options.timeoutSec ?? DEFAULT_IMAGE_FETCH_TIMEOUT_SEC;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_URL",
      message: `Invalid URL "${rawUrl}". Provide a full http:// or https:// URL.`,
      cause: err,
    };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      ok: false,
      code: "UNSUPPORTED_SCHEME",
      message: `Unsupported URL scheme "${parsedUrl.protocol}". Only http:// and https:// are allowed.`,
    };
  }

  const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchFn(parsedUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: combinedSignal,
      headers: {
        ...(options.userAgent ? { "User-Agent": options.userAgent } : {}),
        Accept: "image/png, image/jpeg, image/gif, image/webp, image/*;q=0.5",
      },
    });

    const finalUrl = response.url || parsedUrl.toString();
    try {
      const parsedFinal = new URL(finalUrl);
      if (
        parsedFinal.protocol !== "http:" &&
        parsedFinal.protocol !== "https:"
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_SCHEME",
          message: `Redirected to unsupported URL scheme "${parsedFinal.protocol}".`,
        };
      }
    } catch {
      /* ignore empty/mock response.url */
    }

    const statusLine = response.statusText
      ? `${response.status} ${response.statusText}`
      : String(response.status);
    if (!response.ok) {
      return {
        ok: false,
        code: "HTTP_ERROR",
        status: response.status,
        message: `HTTP ${statusLine} while fetching "${parsedUrl.toString()}".`,
      };
    }

    const contentType = response.headers?.get("content-type") ?? "";
    const mime = normalizeMimeType(contentType);
    let supportedMime = normalizeImageMime(mime);

    // Fall back to URL pathname extension only when Content-Type is absent or generic binary.
    if (!supportedMime && (!mime || mime === "application/octet-stream")) {
      try {
        const ext = path.extname(new URL(finalUrl).pathname).toLowerCase();
        supportedMime = SUPPORTED_MODEL_IMAGE_MIME_BY_EXT[ext];
      } catch {
        /* ignore malformed finalUrl */
      }
    }

    if (!supportedMime) {
      return {
        ok: false,
        code: mime.startsWith("image/") ? "UNSUPPORTED_FORMAT" : "NOT_IMAGE",
        mimeType: mime || undefined,
        message: `URL "${finalUrl}" returned unsupported Content-Type "${mime || "unknown"}" (supported formats: png, jpg/jpeg, gif, webp).`,
      };
    }

    const { buffer, truncated } = await readBoundedResponseBody(
      response,
      maxBytes,
    );
    if (truncated) {
      return {
        ok: false,
        code: "TOO_LARGE",
        mimeType: supportedMime,
        bytes: buffer.length,
        message: `Image at "${finalUrl}" exceeds the ${Math.floor(maxBytes / (1024 * 1024))}MB limit.`,
      };
    }

    return {
      ok: true,
      attachment: buildImageAttachment(buffer, supportedMime, finalUrl),
    };
  } catch (err) {
    if (options.signal?.aborted) {
      throw err;
    }
    if (
      timeoutSignal.aborted ||
      (err instanceof Error && err.name === "TimeoutError")
    ) {
      return {
        ok: false,
        code: "TIMEOUT",
        message: `Image fetch timed out after ${timeoutSec}s for "${parsedUrl.toString()}".`,
        cause: err,
      };
    }
    return {
      ok: false,
      code: "NETWORK_ERROR",
      message: `Failed to fetch "${parsedUrl.toString()}": ${err instanceof Error ? err.message : String(err)}`,
      cause: err,
    };
  }
}
