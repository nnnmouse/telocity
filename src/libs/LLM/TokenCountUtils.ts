/**
 * Token accounting for the `tc` command. A unit is one piece of text that gets
 * counted: a batch request/result line, or a plaintext chunk. Per-unit counts
 * come from the selected tokenizer; the summary aggregates them and flags
 * outliers by band relative to the median.
 *
 * JSONL result units include reasoning text, while plaintext units are the
 * verbatim input chunks, so totals across the two modes are not comparable.
 */
import {
  config as appConfig,
  createError,
  simpleTemplate,
  x,
} from "../core/index.ts";
import { isJsonl, resolveJSONLStrategy } from "./LLMIOutils.ts";
import { resolveModelConfig } from "./LLMutils.ts";
import { segmentText } from "./TextUtils.ts";

export type TokenUnitKind = "jsonl" | "plaintext";

/**
 * One counted unit. `lineNumber` is 1-based: a physical input line for JSONL,
 * or the chunk number for plaintext. `customId` falls back to `line-N` /
 * `chunk-N` when the input has none.
 */
export interface TokenUnit {
  readonly lineNumber: number;
  readonly customId: string;
  readonly text: string;
}

export interface TokenAnomaly {
  readonly lineNumber: number;
  readonly customId: string;
  readonly tokens: number;
}

export interface TokenStatsSummary {
  readonly totalTokens: number;
  readonly averageTokens: number;
  readonly medianTokens: number;
  readonly doubleToTripleAnomalies: TokenAnomaly[];
  readonly aboveTripleAnomalies: TokenAnomaly[];
}

export interface ExtractTokenUnitsResult {
  readonly kind: TokenUnitKind;
  readonly units: TokenUnit[];
  readonly detectedJsonl: boolean;
}

/**
 * Accepts a trimmed run of decimal digits - no sign, decimal point, or
 * exponent.
 */
export function parsePositiveChunkSize(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Chunk-size precedence for plaintext counting: the CLI value, then the named
 * preset's `chunkSize` (falling back to `DEFAULT_MODEL`), then the global
 * `CHUNK_SIZE`. The CLI value is validated strictly and throws
 * `INVALID_CHUNK_SIZE`; preset and global values are used as-is.
 */
export function resolveTcChunkSize(
  cliChunkSize: string | undefined,
  presetName: string,
): number {
  const { a } = x;

  if (cliChunkSize !== undefined) {
    const parsed = parsePositiveChunkSize(cliChunkSize);
    if (parsed === null) {
      throw createError(
        simpleTemplate(a.s.e.c.tc.invalidChunkSize, {
          ChunkSize: cliChunkSize,
        }),
        { code: "INVALID_CHUNK_SIZE" },
      );
    }
    return parsed;
  }

  const presetCandidates = [presetName, appConfig.DEFAULT_MODEL];
  for (const key of presetCandidates) {
    const modelConfig = appConfig.PARAM_CONFIGS[key];
    if (!modelConfig) continue;
    const defaultReasoning =
      modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;
    const activeConfig = resolveModelConfig(key, defaultReasoning);
    if (activeConfig.model.chunkSize !== undefined) {
      return activeConfig.model.chunkSize;
    }
  }

  return appConfig.CHUNK_SIZE;
}

/**
 * Best-effort request text for counting: message content, a legacy `prompt`,
 * or responses `input`. Only text parts count - image and audio parts
 * contribute nothing, so multimodal requests are undercounted.
 */
function extractRequestBodyText(body: Record<string, unknown>): string {
  if (Array.isArray(body["messages"])) {
    return (body["messages"] as Record<string, unknown>[])
      .map((msg) => {
        const content = msg["content"];
        if (typeof content === "string") {
          return content;
        }
        if (Array.isArray(content)) {
          return content
            .map((part) => {
              if (
                part &&
                typeof part === "object" &&
                (part as Record<string, unknown>)["type"] === "text" &&
                typeof (part as Record<string, unknown>)["text"] === "string"
              ) {
                return (part as Record<string, unknown>)["text"] as string;
              }
              return "";
            })
            .join("");
        }
        return "";
      })
      .join("\n");
  }

  if (typeof body["prompt"] === "string") {
    return body["prompt"];
  }

  if (typeof body["input"] === "string") {
    return body["input"];
  }

  if (Array.isArray(body["input"])) {
    return (body["input"] as Record<string, unknown>[])
      .map((msg) => {
        const content = msg["content"];
        if (Array.isArray(content)) {
          return content
            .map((part) => {
              if (
                part &&
                typeof part === "object" &&
                ((part as Record<string, unknown>)["type"] === "input_text" ||
                  (part as Record<string, unknown>)["type"] ===
                    "output_text") &&
                typeof (part as Record<string, unknown>)["text"] === "string"
              ) {
                return (part as Record<string, unknown>)["text"] as string;
              }
              return "";
            })
            .join("");
        }
        return "";
      })
      .join("\n");
  }

  return "";
}

/**
 * One unit per parseable batch line that carries text: successful result lines
 * (reasoning prepended to the answer) and request lines (the `body` prompt).
 * Failed results, blank lines, and malformed lines are skipped; line numbers
 * are the 1-based physical lines of the raw file.
 */
export function extractJsonlTokenUnits(rawInputText: string): TokenUnit[] {
  const units: TokenUnit[] = [];
  let originalLineNum = 0;
  let lineStart = 0;
  const rawLen = rawInputText.length;

  while (lineStart <= rawLen) {
    const nlIdx = rawInputText.indexOf("\n", lineStart);
    const lineEnd = nlIdx === -1 ? rawLen : nlIdx;
    originalLineNum++;

    if (lineEnd > lineStart) {
      const line = rawInputText.slice(lineStart, lineEnd);
      if (line.trim() !== "") {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;

          if (
            parsed["response"] !== undefined ||
            (parsed["error"] !== undefined && parsed["body"] === undefined)
          ) {
            const strategy = resolveJSONLStrategy({ parsed });
            const parsedLine = strategy.parseLine(parsed);

            if (!parsedLine.isError) {
              let content = parsedLine.text || "";
              if (parsedLine.reasoningText) {
                content = `${parsedLine.reasoningText}\n${content}`;
              }
              if (content.trim()) {
                units.push({
                  lineNumber: originalLineNum,
                  customId: parsedLine.customId || `line-${originalLineNum}`,
                  text: content,
                });
              }
            }
          } else if (parsed["body"] !== undefined) {
            const strategy = resolveJSONLStrategy({ parsed });
            const parsedRequest = strategy.parseRequest(parsed);

            if (parsedRequest?.body) {
              const promptContent = extractRequestBodyText(
                parsedRequest.body as Record<string, unknown>,
              );
              if (promptContent.trim()) {
                units.push({
                  lineNumber: originalLineNum,
                  customId:
                    parsedRequest.custom_id || `line-${originalLineNum}`,
                  text: promptContent,
                });
              }
            }
          }
        } catch {
          // Bypass parsing errors for isolated malformed lines
        }
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  return units;
}

/**
 * One unit per non-blank `chunkSize`-line chunk; here `lineNumber` is the
 * chunk ordinal, not a physical line.
 */
export function extractPlaintextTokenUnits(
  rawInputText: string,
  chunkSize: number,
): TokenUnit[] {
  const chunks = segmentText(rawInputText, chunkSize);
  const units: TokenUnit[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunkText = chunks[i];
    if (chunkText === undefined || chunkText.trim() === "") continue;

    units.push({
      lineNumber: i + 1,
      customId: `chunk-${i + 1}`,
      text: chunkText,
    });
  }

  return units;
}

/**
 * Chooses JSONL units when the input sniffs as batch data and `raw` is not
 * set; `raw` forces plaintext chunking but `detectedJsonl` still reports the
 * sniff result.
 */
export function extractTokenUnits(
  rawInputText: string,
  options: { raw?: boolean; chunkSize: number },
): ExtractTokenUnitsResult {
  const detectedJsonl = isJsonl(rawInputText);
  if (!options.raw && detectedJsonl) {
    return {
      kind: "jsonl",
      units: extractJsonlTokenUnits(rawInputText),
      detectedJsonl: true,
    };
  }

  return {
    kind: "plaintext",
    units: extractPlaintextTokenUnits(rawInputText, options.chunkSize),
    detectedJsonl,
  };
}

/**
 * Summarizes per-unit counts. `units[i]` is expected to describe
 * `counts[i]`; a missing count is skipped. A median of 0 disables outlier
 * detection, and each unit lands in one band only: at or above 3x the median
 * is "above triple", otherwise at or above 2x is "double to triple".
 */
export function computeTokenStats(
  units: readonly TokenUnit[],
  counts: readonly number[],
): TokenStatsSummary {
  const totalTokens = counts.reduce((sum, count) => sum + count, 0);
  const unitCount = units.length;
  const averageTokens = unitCount > 0 ? totalTokens / unitCount : 0;

  const sortedCounts = [...counts].sort((a, b) => a - b);
  let medianTokens = 0;
  const half = Math.floor(sortedCounts.length / 2);

  if (sortedCounts.length > 0) {
    if (sortedCounts.length % 2 !== 0) {
      medianTokens = sortedCounts[half] ?? 0;
    } else {
      const val1 = sortedCounts[half - 1];
      const val2 = sortedCounts[half];
      if (val1 !== undefined && val2 !== undefined) {
        medianTokens = (val1 + val2) / 2;
      }
    }
  }

  const doubleToTripleAnomalies: TokenAnomaly[] = [];
  const aboveTripleAnomalies: TokenAnomaly[] = [];

  if (medianTokens > 0) {
    const doubleThreshold = medianTokens * 2;
    const tripleThreshold = medianTokens * 3;

    for (let i = 0; i < units.length; i++) {
      const meta = units[i];
      const count = counts[i];
      if (!meta || count === undefined) continue;

      if (count >= tripleThreshold) {
        aboveTripleAnomalies.push({
          lineNumber: meta.lineNumber,
          customId: meta.customId,
          tokens: count,
        });
      } else if (count >= doubleThreshold) {
        doubleToTripleAnomalies.push({
          lineNumber: meta.lineNumber,
          customId: meta.customId,
          tokens: count,
        });
      }
    }
  }

  return {
    totalTokens,
    averageTokens,
    medianTokens,
    doubleToTripleAnomalies,
    aboveTripleAnomalies,
  };
}
