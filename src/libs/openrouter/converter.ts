/**
 * Converter from Telocity JSONL batch request files into OpenRouter Batch API
 * JSON payloads (`POST /api/v1/batches`).
 *
 * OpenRouter reads batch submissions as a stream without buffering, so
 * metadata fields (`endpoint`, `model`, `provider`, `completion_window`,
 * `callback_url`) MUST appear before `requests` or the API returns `400`.
 * Request bodies are also validated locally against OpenRouter's batch
 * restrictions so doomed batches fail immediately instead of hours later.
 */
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  OpenRouterBatchEndpoint,
  OpenRouterBatchMetadata,
} from "../types/index.ts";
import type {
  OpenRouterBatchProviderConfig,
  OpenRouterBatchRequestItem,
  OpenRouterBatchSubmitPayload,
} from "./types.ts";

import {
  atomicWriteFile,
  createError,
  isEexistError,
  isEnoentError,
  simpleTemplate,
  x,
} from "../core/index.ts";
import { resolveJSONLStrategy } from "../LLM/index.ts";
import { OPENROUTER_BATCH_ENDPOINTS } from "../types/index.ts";
import { OPENROUTER_MAX_BATCH_BYTES } from "./types.ts";

const SUPPORTED_ENDPOINT_SET: ReadonlySet<string> = new Set(
  OPENROUTER_BATCH_ENDPOINTS,
);

const UNSUPPORTED_SERVER_TOOL_TYPES: ReadonlySet<string> = new Set([
  "image_generation",
  "shell",
  "local_shell",
  "apply_patch",
  "mcp",
  "tool_search",
  "bash",
  "web_fetch",
]);

const FORBIDDEN_MODEL_VARIANTS = [":online", ":free", ":tee"];

const METADATA_KEYS_BEFORE_REQUESTS = [
  "endpoint",
  "model",
  "provider",
  "completion_window",
  "callback_url",
] as const;

export interface ConvertBatchOptions {
  model?: string;
  endpoint?: string;
  providerOnly?: string[];
  allowFallbacks?: boolean;
  callbackUrl?: string;
  presetBatchMeta?: OpenRouterBatchMetadata;
}

export interface ConvertBatchResult {
  payload: OpenRouterBatchSubmitPayload;
  serialized: string;
  byteLength: number;
  requestCount: number;
  endpoint: OpenRouterBatchEndpoint;
  model: string;
  provider?: OpenRouterBatchProviderConfig;
  callbackUrl?: string;
  warnings: string[];
}

export interface ValidatedOpenRouterBatchFile {
  endpoint: OpenRouterBatchEndpoint;
  model: string;
  requestCount: number;
  customIds: string[];
  byteLength: number;
}

export function isSupportedOpenRouterBatchEndpoint(
  value: string,
): value is OpenRouterBatchEndpoint {
  return SUPPORTED_ENDPOINT_SET.has(value);
}

/**
 * Normalizes a request line's `url` or `telocity.endpoint` into an OpenRouter
 * relative endpoint path (e.g., `/v1/chat/completions`).
 */
export function inferEndpointFromRequest(
  rawUrl?: string,
  telocityEndpoint?: string,
): string | undefined {
  if (rawUrl && rawUrl.trim() !== "") {
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith("/")) {
      return trimmed.startsWith("/api/v1/") ? trimmed.slice(4) : trimmed;
    }
    try {
      const parsed = new URL(trimmed);
      const pathname = parsed.pathname;
      return pathname.startsWith("/api/v1/") ? pathname.slice(4) : pathname;
    } catch {
      return trimmed;
    }
  }

  switch (telocityEndpoint) {
    case "openrouter-chat":
    case "chatcompletions":
    case "deepseek":
      return "/v1/chat/completions";
    case "openrouter-responses":
    case "responses":
      return "/v1/responses";
    case "completions":
      return "/v1/completions";
    default:
      return undefined;
  }
}

export function validateBatchModel(rawModel: string): string {
  const { a } = x;
  const model = rawModel.trim();
  if (!model) {
    throw createError(a.s.e.c.or.batchModelRequired, {
      code: "OR_BATCH_MODEL_REQUIRED",
    });
  }

  const lower = model.toLowerCase();
  if (lower.includes("@preset/") || lower.includes("@router/")) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchUnsupportedModel, { Model: model }),
      { code: "OR_BATCH_UNSUPPORTED_MODEL" },
    );
  }
  for (const variant of FORBIDDEN_MODEL_VARIANTS) {
    if (lower.endsWith(variant)) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchUnsupportedModel, { Model: model }),
        { code: "OR_BATCH_UNSUPPORTED_MODEL" },
      );
    }
  }
  return model;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    ) {
      return true;
    }
  }
  return false;
}

export function validateCallbackUrl(rawUrl: string): string {
  const { a } = x;
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidCallbackUrl, { Url: trimmed }),
      { code: "OR_BATCH_INVALID_CALLBACK_URL", cause: err },
    );
  }

  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    isPrivateOrLoopbackHost(parsed.hostname)
  ) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidCallbackUrl, { Url: trimmed }),
      { code: "OR_BATCH_INVALID_CALLBACK_URL" },
    );
  }

  return trimmed;
}

function extractBatchProviderFromObject(raw: unknown): {
  config?: OpenRouterBatchProviderConfig;
  droppedKeys: string[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { droppedKeys: [] };
  }
  const rec = raw as Record<string, unknown>;
  const config: OpenRouterBatchProviderConfig = {};
  const droppedKeys: string[] = [];

  for (const [k, v] of Object.entries(rec)) {
    if (k === "only") {
      if (Array.isArray(v)) {
        const slugs = v
          .filter((item): item is string => typeof item === "string")
          .map((s) => s.trim())
          .filter(Boolean);
        if (slugs.length > 0) {
          config.only = slugs;
        }
      }
    } else if (k === "allow_fallbacks") {
      if (typeof v === "boolean") {
        config.allow_fallbacks = v;
      }
    } else {
      droppedKeys.push(k);
    }
  }

  const hasFields =
    (config.only && config.only.length > 0) ||
    config.allow_fallbacks !== undefined;
  return { config: hasFields ? config : undefined, droppedKeys };
}

function providersEqual(
  a: OpenRouterBatchProviderConfig | undefined,
  b: OpenRouterBatchProviderConfig | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.allow_fallbacks !== b.allow_fallbacks) return false;
  const aOnly = a.only ?? [];
  const bOnly = b.only ?? [];
  if (aOnly.length !== bOnly.length) return false;
  return aOnly.every((v, idx) => v === bOnly[idx]);
}

function inspectContentParts(
  parts: unknown,
  customId: string,
  endpoint: OpenRouterBatchEndpoint,
  hasDataUriImage: { value: boolean },
): void {
  const { a } = x;
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const rec = part as Record<string, unknown>;
    const partType = rec["type"];
    if (partType === "input_audio" && endpoint !== "/v1/audio/transcriptions") {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchUnsupportedFeature, {
          CustomId: customId,
          Feature: "input_audio",
        }),
        { code: "OR_BATCH_UNSUPPORTED_FEATURE" },
      );
    }
    if (partType === "image_url") {
      const imgObj = rec["image_url"];
      const urlVal =
        typeof imgObj === "string"
          ? imgObj
          : imgObj && typeof imgObj === "object"
            ? (imgObj as Record<string, unknown>)["url"]
            : undefined;
      if (typeof urlVal === "string" && urlVal.startsWith("data:")) {
        hasDataUriImage.value = true;
      }
    }
    if (partType === "input_image") {
      const imgUrl = rec["image_url"];
      const imgB64 = rec["image_base64"];
      if (
        (typeof imgUrl === "string" && imgUrl.startsWith("data:")) ||
        (typeof imgB64 === "string" && imgB64.length > 0)
      ) {
        hasDataUriImage.value = true;
      }
    }
  }
}

function validateAndSanitizeRequestBody(
  rawBody: Record<string, unknown>,
  customId: string,
  endpoint: OpenRouterBatchEndpoint,
  hasDataUriImage: { value: boolean },
): Record<string, unknown> {
  const { a } = x;
  const body: Record<string, unknown> = { ...rawBody };

  const rejectFeature = (feature: string): never => {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchUnsupportedFeature, {
        CustomId: customId,
        Feature: feature,
      }),
      { code: "OR_BATCH_UNSUPPORTED_FEATURE" },
    );
  };

  // Top-level batch fields and sync-only transport fields are removed from each row.
  delete body["model"];
  delete body["provider"];
  delete body["session_id"];

  if ("stream" in body) {
    if (body["stream"] === true) {
      rejectFeature("stream: true");
    }
    delete body["stream"];
  }

  if ("preset" in body) {
    rejectFeature("preset");
  }
  if ("web_search_options" in body) {
    rejectFeature("web_search_options");
  }
  if ("deferred_tools" in body) {
    rejectFeature("deferred_tools");
  }
  if ("speed" in body) {
    if (!(endpoint === "/v1/audio/speech" && body["speed"] === 1)) {
      rejectFeature("speed");
    }
  }
  if ("service_tier" in body) {
    const tier = body["service_tier"];
    if (tier !== "auto" && tier !== "default") {
      rejectFeature(`service_tier: ${String(tier)}`);
    }
  }

  if (Array.isArray(body["plugins"])) {
    for (const plugin of body["plugins"]) {
      if (
        plugin &&
        typeof plugin === "object" &&
        (plugin as Record<string, unknown>)["id"] === "web"
      ) {
        rejectFeature("plugins (web)");
      }
    }
  }

  if (
    body["reasoning"] &&
    typeof body["reasoning"] === "object" &&
    !Array.isArray(body["reasoning"]) &&
    (body["reasoning"] as Record<string, unknown>)["mode"] === "pro"
  ) {
    rejectFeature('reasoning.mode: "pro"');
  }

  if (Array.isArray(body["tools"])) {
    for (const tool of body["tools"]) {
      if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
      const toolRec = tool as Record<string, unknown>;
      const toolType = toolRec["type"];
      if (typeof toolType === "string") {
        if (
          toolType.startsWith("openrouter:") ||
          UNSUPPORTED_SERVER_TOOL_TYPES.has(toolType)
        ) {
          rejectFeature(`tools (${toolType})`);
        }
        if (
          toolType.includes("web_search") &&
          "engine" in toolRec &&
          toolRec["engine"] !== "auto" &&
          toolRec["engine"] !== "native"
        ) {
          rejectFeature(`tools.engine: ${String(toolRec["engine"])}`);
        }
      }
    }
  }

  if (endpoint === "/v1/chat/completions") {
    for (const forbidden of ["modalities", "audio", "image_config"]) {
      if (forbidden in body) {
        rejectFeature(forbidden);
      }
    }
    const messages = body["messages"];
    if (Array.isArray(messages)) {
      for (const msg of messages) {
        if (msg && typeof msg === "object" && !Array.isArray(msg)) {
          inspectContentParts(
            (msg as Record<string, unknown>)["content"],
            customId,
            endpoint,
            hasDataUriImage,
          );
        }
      }
    }
  }

  if (endpoint === "/v1/responses") {
    // Telocity's ResponsesStrategy emits `max_tokens`; OpenRouter's Batch API
    // cost estimator and Responses wire schema read `max_output_tokens`.
    if (
      typeof body["max_tokens"] === "number" &&
      body["max_output_tokens"] === undefined
    ) {
      body["max_output_tokens"] = body["max_tokens"];
      delete body["max_tokens"];
    }
    const input = body["input"];
    if (Array.isArray(input)) {
      for (const item of input) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          inspectContentParts(
            (item as Record<string, unknown>)["content"],
            customId,
            endpoint,
            hasDataUriImage,
          );
        }
      }
    }
  }

  if (endpoint === "/v1/images/generations") {
    for (const forbidden of ["trace", "input_references", "markup"]) {
      if (forbidden in body) {
        rejectFeature(forbidden);
      }
    }
    if (body["response_format"] === "b64_json") {
      rejectFeature('response_format: "b64_json"');
    }
  }

  for (const capKey of [
    "max_tokens",
    "max_completion_tokens",
    "max_output_tokens",
  ]) {
    if (capKey in body) {
      const cap = body[capKey];
      if (typeof cap === "number" && cap < 1) {
        rejectFeature(`${capKey} < 1`);
      }
    }
  }

  return body;
}

/**
 * Pure converter: transforms Telocity request JSONL text into a validated,
 * streaming-order OpenRouter Batch API JSON payload.
 */
export function convertJsonlToOpenRouterBatch(
  jsonlText: string,
  options: ConvertBatchOptions = {},
): ConvertBatchResult {
  const { a } = x;
  const rawLines = jsonlText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length === 0) {
    throw createError(a.s.e.lllm.emptyFile, { code: "EMPTY_FILE" });
  }

  const parsedEntries: Array<{
    customId: string;
    body: Record<string, unknown>;
    endpoint?: string;
    model?: string;
    provider?: OpenRouterBatchProviderConfig;
  }> = [];

  const seenCustomIds = new Set<string>();
  const droppedProviderKeys = new Set<string>();
  let inferredEndpoint: string | undefined;
  let inferredModel: string | undefined;
  let hoistedProvider: OpenRouterBatchProviderConfig | undefined;
  let sawAnyProvider = false;
  let hasConflictingHoistedProvider = false;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const rawLine = rawLines[i]!;
    let rawObj: unknown;
    try {
      rawObj = JSON.parse(rawLine);
    } catch (err) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidJsonlLine, {
          Line: lineNum,
          Error: err instanceof Error ? err.message : String(err),
        }),
        { code: "OR_BATCH_INVALID_JSONL", cause: err },
      );
    }

    if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidJsonlLine, {
          Line: lineNum,
          Error: a.s.e.c.or.batchExpectedRequestObject,
        }),
        { code: "OR_BATCH_INVALID_JSONL" },
      );
    }

    const strat = resolveJSONLStrategy({
      parsed: rawObj as Record<string, unknown>,
    });
    const req = strat.parseRequest(rawObj as Record<string, unknown>);
    if (!req) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidJsonlLine, {
          Line: lineNum,
          Error: a.s.e.c.or.batchExpectedRequestObject,
        }),
        { code: "OR_BATCH_INVALID_JSONL" },
      );
    }

    if (seenCustomIds.has(req.custom_id)) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchDuplicateCustomId, {
          CustomId: req.custom_id,
        }),
        { code: "OR_BATCH_DUPLICATE_CUSTOM_ID" },
      );
    }
    seenCustomIds.add(req.custom_id);

    const lineEndpoint = inferEndpointFromRequest(
      req.url,
      req.telocity?.endpoint,
    );
    if (lineEndpoint) {
      if (inferredEndpoint && inferredEndpoint !== lineEndpoint) {
        if (!options.endpoint) {
          throw createError(
            simpleTemplate(a.s.e.c.or.batchMixedEndpoints, {
              First: inferredEndpoint,
              Second: lineEndpoint,
            }),
            { code: "OR_BATCH_MIXED_ENDPOINTS" },
          );
        }
      } else {
        inferredEndpoint = lineEndpoint;
      }
    }

    const rawModel = req.body["model"];
    const lineModel =
      typeof rawModel === "string" && rawModel.trim() !== ""
        ? rawModel.trim()
        : undefined;
    if (lineModel) {
      if (inferredModel && inferredModel !== lineModel) {
        if (!options.model) {
          throw createError(
            simpleTemplate(a.s.e.c.or.batchMixedModels, {
              First: inferredModel,
              Second: lineModel,
            }),
            { code: "OR_BATCH_MIXED_MODELS" },
          );
        }
      } else {
        inferredModel = lineModel;
      }
    }

    const extracted = extractBatchProviderFromObject(req.body["provider"]);
    for (const k of extracted.droppedKeys) {
      droppedProviderKeys.add(k);
    }
    if (extracted.config) {
      if (!sawAnyProvider) {
        hoistedProvider = extracted.config;
        sawAnyProvider = true;
      } else if (!providersEqual(hoistedProvider, extracted.config)) {
        hasConflictingHoistedProvider = true;
      }
    }

    parsedEntries.push({
      customId: req.custom_id,
      body: req.body,
      endpoint: lineEndpoint,
      model: lineModel,
      provider: extracted.config,
    });
  }

  const rawEndpoint =
    options.endpoint?.trim() ||
    inferredEndpoint ||
    options.presetBatchMeta?.endpoint;
  if (!rawEndpoint || !isSupportedOpenRouterBatchEndpoint(rawEndpoint)) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchUnsupportedEndpoint, {
        Endpoint: rawEndpoint ?? "(none)",
        Supported: OPENROUTER_BATCH_ENDPOINTS.join(", "),
      }),
      { code: "OR_BATCH_UNSUPPORTED_ENDPOINT" },
    );
  }
  const endpoint: OpenRouterBatchEndpoint = rawEndpoint;

  const rawModel =
    options.model?.trim() || inferredModel || options.presetBatchMeta?.model;
  if (!rawModel) {
    throw createError(a.s.e.c.or.batchModelRequired, {
      code: "OR_BATCH_MODEL_REQUIRED",
    });
  }
  const model = validateBatchModel(rawModel);

  const hasExplicitProviderOverride =
    options.providerOnly !== undefined ||
    options.allowFallbacks !== undefined ||
    options.presetBatchMeta?.provider !== undefined;

  if (hasConflictingHoistedProvider && !hasExplicitProviderOverride) {
    throw createError(a.s.e.c.or.batchMixedProviders, {
      code: "OR_BATCH_MIXED_PROVIDERS",
    });
  }

  const warnings: string[] = [];

  if (droppedProviderKeys.size > 0) {
    warnings.push(
      simpleTemplate(a.s.m.c.or.batchDroppedProviderKeys, {
        Keys: [...droppedProviderKeys].sort().join(", "),
      }),
    );
  }

  let finalProvider: OpenRouterBatchProviderConfig | undefined;
  const baseProvider =
    options.presetBatchMeta?.provider ?? hoistedProvider ?? undefined;
  const providerOnly =
    options.providerOnly !== undefined
      ? options.providerOnly.map((s) => s.trim()).filter(Boolean)
      : baseProvider?.only;
  const allowFallbacks =
    options.allowFallbacks !== undefined
      ? options.allowFallbacks
      : baseProvider?.allow_fallbacks;

  if (
    (providerOnly && providerOnly.length > 0) ||
    allowFallbacks !== undefined
  ) {
    finalProvider = {};
    if (providerOnly && providerOnly.length > 0) {
      finalProvider.only = providerOnly;
    }
    if (allowFallbacks !== undefined) {
      finalProvider.allow_fallbacks = allowFallbacks;
    }
  }

  if (endpoint === "/v1/embeddings" && finalProvider) {
    if (
      options.providerOnly !== undefined ||
      options.allowFallbacks !== undefined
    ) {
      throw createError(a.s.e.c.or.batchEmbeddingsNoProvider, {
        code: "OR_BATCH_EMBEDDINGS_NO_PROVIDER",
      });
    }
    finalProvider = undefined;
    warnings.push(a.s.m.c.or.batchEmbeddingsDroppedProvider);
  }

  const rawCallback =
    options.callbackUrl?.trim() || options.presetBatchMeta?.callback_url;
  const callbackUrl = rawCallback
    ? validateCallbackUrl(rawCallback)
    : undefined;

  const hasDataUriImage = { value: false };
  const requests: OpenRouterBatchRequestItem[] = parsedEntries.map((entry) => ({
    custom_id: entry.customId,
    body: validateAndSanitizeRequestBody(
      entry.body,
      entry.customId,
      endpoint,
      hasDataUriImage,
    ),
  }));

  if (hasDataUriImage.value) {
    warnings.push(a.s.m.c.or.batchBase64ImageWarning);
  }

  // Construct top-level object with strict insertion order: every metadata
  // field MUST precede `requests` because OpenRouter parses submissions as a
  // stream and rejects payloads where `requests` appears first.
  const payload: OpenRouterBatchSubmitPayload = {
    endpoint,
    model,
    ...(finalProvider ? { provider: finalProvider } : {}),
    completion_window: "24h",
    ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    requests,
  };

  const serialized = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(serialized, "utf-8");

  if (byteLength > OPENROUTER_MAX_BATCH_BYTES) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchPayloadTooLarge, {
        SizeMB: (byteLength / 1_000_000).toFixed(2),
      }),
      { code: "OR_BATCH_TOO_LARGE" },
    );
  }

  return {
    payload,
    serialized,
    byteLength,
    requestCount: requests.length,
    endpoint,
    model,
    provider: finalProvider,
    callbackUrl,
    warnings,
  };
}

export function deriveOpenRouterBatchTargetPath(sourcePath: string): string {
  const ext = path.extname(sourcePath);
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath, ext);
  return path.join(dir, `${base}_or.json`);
}

export async function convertJsonlFileToOpenRouterBatch(
  sourcePath: string,
  targetPath: string,
  options: ConvertBatchOptions & { force?: boolean } = {},
): Promise<ConvertBatchResult> {
  const { a } = x;

  if (path.resolve(sourcePath) === path.resolve(targetPath)) {
    throw createError(a.s.e.lllm.sourceAndTargetMustBeDifferent, {
      code: "SOURCE_TARGET_SAME",
    });
  }

  try {
    const srcStats = await stat(sourcePath);
    if (srcStats.size > OPENROUTER_MAX_BATCH_BYTES) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchPayloadTooLarge, {
          SizeMB: (srcStats.size / 1_000_000).toFixed(2),
        }),
        { code: "OR_BATCH_TOO_LARGE" },
      );
    }
  } catch (err) {
    if (isEnoentError(err)) {
      throw createError(
        simpleTemplate(a.s.e.lllm.fileNotFound, { FilePath: sourcePath }),
        { code: "ENOENT", cause: err },
      );
    }
    throw err;
  }

  const jsonlText = await readFile(sourcePath, "utf-8");
  const result = convertJsonlToOpenRouterBatch(jsonlText, options);

  if (options.force) {
    await atomicWriteFile(targetPath, result.serialized + "\n");
  } else {
    try {
      await writeFile(targetPath, result.serialized + "\n", { flag: "wx" });
    } catch (err) {
      if (isEexistError(err)) {
        throw createError(
          simpleTemplate(a.s.e.lllm.targetFileExists, {
            TargetPath: targetPath,
          }),
          { code: "TARGET_EXISTS", cause: err },
        );
      }
      throw err;
    }
  }

  return result;
}

/**
 * Validates an OpenRouter Batch JSON file locally before submission: checks
 * size (<= 200 MB), required metadata (`endpoint`, `model`), non-empty unique
 * `requests`, and streaming key order (`requests` must come after metadata).
 */
export function validateOpenRouterBatchJson(
  rawText: string,
): ValidatedOpenRouterBatchFile {
  const { a } = x;
  const byteLength = Buffer.byteLength(rawText, "utf-8");
  if (byteLength > OPENROUTER_MAX_BATCH_BYTES) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchPayloadTooLarge, {
        SizeMB: (byteLength / 1_000_000).toFixed(2),
      }),
      { code: "OR_BATCH_TOO_LARGE" },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidFile, {
        Reason: err instanceof Error ? err.message : String(err),
      }),
      { code: "OR_BATCH_INVALID_FILE", cause: err },
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidFile, {
        Reason: a.s.e.c.or.batchExpectedRootObject,
      }),
      { code: "OR_BATCH_INVALID_FILE" },
    );
  }

  const rec = parsed as Record<string, unknown>;
  const keys = Object.keys(rec);
  const requestsIdx = keys.indexOf("requests");
  if (requestsIdx !== -1) {
    for (const metaKey of METADATA_KEYS_BEFORE_REQUESTS) {
      const metaIdx = keys.indexOf(metaKey);
      if (metaIdx > requestsIdx) {
        throw createError(
          simpleTemplate(a.s.e.c.or.batchKeyOrderViolation, { Key: metaKey }),
          { code: "OR_BATCH_KEY_ORDER" },
        );
      }
    }
  }

  const endpoint = rec["endpoint"];
  if (
    typeof endpoint !== "string" ||
    !isSupportedOpenRouterBatchEndpoint(endpoint)
  ) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchUnsupportedEndpoint, {
        Endpoint: typeof endpoint === "string" ? endpoint : "(missing)",
        Supported: OPENROUTER_BATCH_ENDPOINTS.join(", "),
      }),
      { code: "OR_BATCH_UNSUPPORTED_ENDPOINT" },
    );
  }

  const model = rec["model"];
  if (typeof model !== "string" || model.trim() === "") {
    throw createError(a.s.e.c.or.batchModelRequired, {
      code: "OR_BATCH_MODEL_REQUIRED",
    });
  }
  validateBatchModel(model);

  const requests = rec["requests"];
  if (!Array.isArray(requests) || requests.length === 0) {
    throw createError(
      simpleTemplate(a.s.e.c.or.batchInvalidFile, {
        Reason: a.s.e.c.or.batchEmptyRequests,
      }),
      { code: "OR_BATCH_INVALID_FILE" },
    );
  }

  const customIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < requests.length; i++) {
    const item = requests[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidFile, {
          Reason: `requests[${i}] is not an object`,
        }),
        { code: "OR_BATCH_INVALID_FILE" },
      );
    }
    const itemRec = item as Record<string, unknown>;
    const customId = itemRec["custom_id"];
    if (typeof customId !== "string" || customId.trim() === "") {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidFile, {
          Reason: `requests[${i}] is missing custom_id`,
        }),
        { code: "OR_BATCH_INVALID_FILE" },
      );
    }
    if (seen.has(customId)) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchDuplicateCustomId, {
          CustomId: customId,
        }),
        { code: "OR_BATCH_DUPLICATE_CUSTOM_ID" },
      );
    }
    seen.add(customId);
    customIds.push(customId);
  }

  return {
    endpoint,
    model: model.trim(),
    requestCount: requests.length,
    customIds,
    byteLength,
  };
}
