/**
 * `-E` reasoning-effort plumbing shared by the batch, one-shot, chat, and swe
 * commands: find the config fields that carry an effort value, optionally
 * promote a dual-variant preset to its reasoning variant, rewrite a clone, and
 * print the interactive status/switch report. Matching is name-based (key
 * contains "effort" and the value is a valid effort), so provider-specific
 * carriers such as `chat_template_kwargs.reasoning_effort` need no allowlist.
 */
import type {
  ConfigModelParams,
  ConfigModelVariant,
  ModelConfig,
  ReasoningEffortValue,
} from "../types/index.ts";

import {
  config as appConfig,
  blue,
  bold,
  createError,
  isObjectNotArray,
  red,
  simpleTemplate,
  x,
  yellow,
} from "../core/index.ts";
import { VALID_REASONING_EFFORT_VALUES } from "../types/index.ts";
import { resolveModelConfig } from "./LLMutils.ts";

/**
 * Shared `-E` option definition; commands copy it into their argument maps so
 * the flag, short name, and completions stay identical. Value validation lives
 * in `parseReasoningEffortArg`.
 */
export const REASONING_EFFORT_CLI_OPTION = {
  type: "string",
  short: "E",
  completions: VALID_REASONING_EFFORT_VALUES,
} as const;

export interface DetectedEffortTarget {
  path: string;
  currentValue: ReasoningEffortValue;
  enabled: boolean;
}

export interface ApplyEffortResult {
  modelParams: Partial<ConfigModelParams>;
  updatedTargets: DetectedEffortTarget[];
}

export interface ApplyPayloadEffortResult {
  payload: Record<string, unknown>;
  updatedTargets: DetectedEffortTarget[];
}

export interface EffortVariantResolution {
  found: boolean;
  useReasoning: boolean;
  switchedToReasoning: boolean;
}

export interface ResolvedEffortState {
  modelParams: Partial<ConfigModelParams>;
  effort: ReasoningEffortValue | null;
  effortPaths: string[];
}

export interface ResolvedModelConfigWithEffort {
  activeConfig: ConfigModelVariant;
  modelParams: Partial<ConfigModelParams>;
  useReasoning: boolean;
  switchedToReasoning: boolean;
  effort: ReasoningEffortValue | null;
  effortPaths: string[];
}

export interface InteractiveEffortStatus {
  paramsKey: string;
  effort: ReasoningEffortValue | null;
  effortPaths: string[];
}

export interface InteractiveEffortSwitchResult {
  applied: boolean;
  switchedToReasoning: boolean;
  status: InteractiveEffortStatus;
}

export interface InteractiveEffortCommandOptions {
  arg?: string;
  getStatus: () => InteractiveEffortStatus;
  setEffort: (
    effort: ReasoningEffortValue | "reset",
  ) => Promise<InteractiveEffortSwitchResult>;
  print: (text: string) => void;
  onApplied?: (
    res: InteractiveEffortSwitchResult,
  ) => Promise<unknown> | unknown;
}

const VALID_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(
  VALID_REASONING_EFFORT_VALUES,
);

export function isValidReasoningEffort(
  value: unknown,
): value is ReasoningEffortValue {
  return typeof value === "string" && VALID_REASONING_EFFORT_SET.has(value);
}

/**
 * Trims and lowercases a CLI `-E` value; `undefined` passes through. An
 * unrecognized value throws `INVALID_REASONING_EFFORT`.
 */
export function parseReasoningEffortArg(
  rawValue: string | undefined,
): ReasoningEffortValue | undefined {
  if (rawValue === undefined) {
    return undefined;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (!isValidReasoningEffort(normalized)) {
    throw createError(
      simpleTemplate(x.a.s.e.c.swe.invalidEffort, {
        Value: rawValue,
        ValidValues: VALID_REASONING_EFFORT_VALUES.join(", "),
      }),
      { code: "INVALID_REASONING_EFFORT" },
    );
  }
  return normalized;
}

export function createEffortParamNotFoundError(presetKey: string): Error {
  return createError(
    simpleTemplate(x.a.s.e.c.swe.noEffortParamFound, {
      Preset: presetKey,
    }),
    { code: "EFFORT_PARAM_NOT_FOUND" },
  );
}

function isEffortKey(key: string): boolean {
  return key.toLowerCase().includes("effort");
}

function isConfigTuple(value: unknown): value is [boolean, unknown] {
  return (
    Array.isArray(value) && value.length === 2 && typeof value[0] === "boolean"
  );
}

function walkEffortObject(
  obj: Record<string, unknown>,
  prefix: string,
  targets: DetectedEffortTarget[],
  newEffort?: ReasoningEffortValue,
): boolean {
  let matched = false;
  for (const [key, value] of Object.entries(obj)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    if (isEffortKey(key) && isValidReasoningEffort(value)) {
      targets.push({
        path: fieldPath,
        currentValue: value,
        enabled: true,
      });
      if (newEffort !== undefined) {
        obj[key] = newEffort;
      }
      matched = true;
    } else if (isObjectNotArray(value)) {
      if (walkEffortObject(value, fieldPath, targets, newEffort)) {
        matched = true;
      }
    }
  }
  return matched;
}

/**
 * One preset-params pass. A field matches when its key contains "effort"
 * (case-insensitive) and its value is a valid effort; objects recurse, arrays
 * do not. ConfigParam tuples are unwrapped for the walk, and rewriting a
 * matched tuple force-enables it (`[0] = true`) so a preset that disabled the
 * field cannot swallow the override. With no `newEffort` this is a pure scan.
 */
function scanAndOptionallyReplaceEffort(
  modelParams: Record<string, unknown>,
  newEffort?: ReasoningEffortValue,
): DetectedEffortTarget[] {
  const targets: DetectedEffortTarget[] = [];

  for (const [key, rawVal] of Object.entries(modelParams)) {
    if (isConfigTuple(rawVal)) {
      const [enabled, inner] = rawVal;
      if (isEffortKey(key) && isValidReasoningEffort(inner)) {
        targets.push({
          path: key,
          currentValue: inner,
          enabled,
        });
        if (newEffort !== undefined) {
          rawVal[0] = true;
          rawVal[1] = newEffort;
        }
      } else if (isObjectNotArray(inner)) {
        const nestedTargets: DetectedEffortTarget[] = [];
        const matched = walkEffortObject(inner, key, nestedTargets, newEffort);
        if (matched) {
          for (const t of nestedTargets) {
            targets.push({ ...t, enabled });
          }
          if (newEffort !== undefined) {
            rawVal[0] = true;
          }
        }
      }
    } else if (isObjectNotArray(rawVal)) {
      walkEffortObject(rawVal, key, targets, newEffort);
    } else if (isEffortKey(key) && isValidReasoningEffort(rawVal)) {
      targets.push({
        path: key,
        currentValue: rawVal,
        enabled: true,
      });
      if (newEffort !== undefined) {
        modelParams[key] = newEffort;
      }
    }
  }

  return targets;
}

/**
 * Read-only detection over preset params; returns each matching path and its
 * current value without mutating the config.
 */
export function detectReasoningEffortTargets(
  modelParams: Partial<ConfigModelParams>,
): DetectedEffortTarget[] {
  return scanAndOptionallyReplaceEffort(modelParams as Record<string, unknown>);
}

/**
 * Returns a `structuredClone` of the params with every matched effort field
 * rewritten. Cloning matters: callers may pass live preset params, and an
 * override must not rewrite the loaded configuration.
 */
export function applyReasoningEffortOverride(
  modelParams: Partial<ConfigModelParams>,
  effort: ReasoningEffortValue,
): ApplyEffortResult {
  const cloned = structuredClone(modelParams) as Record<string, unknown>;
  const updatedTargets = scanAndOptionallyReplaceEffort(cloned, effort);
  return {
    modelParams: cloned as Partial<ConfigModelParams>,
    updatedTargets,
  };
}

/**
 * Same rewrite for a batch request body (or its `extra_body` from a line's
 * metadata); the input payload is cloned, not modified.
 */
export function applyReasoningEffortToPayload(
  payload: Record<string, unknown>,
  effort: ReasoningEffortValue,
): ApplyPayloadEffortResult {
  const cloned = structuredClone(payload);
  const updatedTargets = scanAndOptionallyReplaceEffort(cloned, effort);
  return {
    payload: cloned,
    updatedTargets,
  };
}

/**
 * The promotion rule: an instruct-mode dual preset switches to its reasoning
 * variant when the active (instruct) params have no effort field but the
 * reasoning variant does. Single-variant presets never switch, and `found` is
 * false when neither side has a target.
 */
export function resolveEffortVariantForPreset(
  paramsKey: string,
  modelConfig: ModelConfig,
  currentUseReasoning: boolean,
  activeModelParamsOverride?: Partial<ConfigModelParams>,
): EffortVariantResolution {
  const activeParams =
    activeModelParamsOverride ??
    resolveModelConfig(paramsKey, currentUseReasoning).model;

  if (detectReasoningEffortTargets(activeParams).length > 0) {
    return {
      found: true,
      useReasoning: currentUseReasoning,
      switchedToReasoning: false,
    };
  }

  if (
    modelConfig.reasoningType === "reason_and_instruct" &&
    !currentUseReasoning &&
    detectReasoningEffortTargets(modelConfig.reasoning.model).length > 0
  ) {
    return {
      found: true,
      useReasoning: true,
      switchedToReasoning: true,
    };
  }

  return {
    found: false,
    useReasoning: currentUseReasoning,
    switchedToReasoning: false,
  };
}

/**
 * Applies the override when present, and reports `effort: null` when the params
 * carry no target rather than throwing. Without an override it detects: the
 * effort is the first enabled target's value (or the first target when none is
 * enabled), and `effortPaths` lists every match.
 */
export function resolveReasoningEffortState(
  modelParams: Partial<ConfigModelParams>,
  effortOverride?: ReasoningEffortValue,
): ResolvedEffortState {
  if (effortOverride !== undefined) {
    const applied = applyReasoningEffortOverride(modelParams, effortOverride);
    if (applied.updatedTargets.length > 0) {
      return {
        modelParams: applied.modelParams,
        effort: effortOverride,
        effortPaths: applied.updatedTargets.map((t) => t.path),
      };
    }
    return {
      modelParams: applied.modelParams,
      effort: null,
      effortPaths: [],
    };
  }

  const detected = detectReasoningEffortTargets(modelParams);
  if (detected.length > 0) {
    const firstEnabled = detected.find((t) => t.enabled) ?? detected[0];
    return {
      modelParams,
      effort: firstEnabled ? firstEnabled.currentValue : null,
      effortPaths: detected.map((t) => t.path),
    };
  }

  return {
    modelParams,
    effort: null,
    effortPaths: [],
  };
}

/**
 * Command-facing combination of preset resolution and effort handling. The
 * preset's `reasoningType` wins over the caller's `useReasoning` (reason-only
 * is always reasoning, instruct-only never), and an override may promote the
 * variant before `resolveModelConfig` runs. Throws `EFFORT_PARAM_NOT_FOUND`
 * when an override is requested and neither variant has an effort field, and
 * `UNDEFINED_PARAM` for an unknown preset.
 */
export function resolveModelConfigWithEffort(
  paramsKey: string,
  useReasoning: boolean,
  effortOverride?: ReasoningEffortValue,
): ResolvedModelConfigWithEffort {
  const modelConfig = appConfig.PARAM_CONFIGS[paramsKey];
  if (!modelConfig) {
    throw createError(
      simpleTemplate(x.a.s.e.lllm.undefinedParam, {
        ParamKey: paramsKey,
      }),
      { code: "UNDEFINED_PARAM" },
    );
  }

  let effectiveReasoning = useReasoning;
  if (modelConfig.reasoningType === "reason_only") {
    effectiveReasoning = true;
  } else if (modelConfig.reasoningType === "instruct_only") {
    effectiveReasoning = false;
  }

  let switchedToReasoning = false;
  if (effortOverride !== undefined) {
    const resolution = resolveEffortVariantForPreset(
      paramsKey,
      modelConfig,
      effectiveReasoning,
    );
    if (!resolution.found) {
      throw createEffortParamNotFoundError(paramsKey);
    }
    effectiveReasoning = resolution.useReasoning;
    switchedToReasoning = resolution.switchedToReasoning;
  }

  const activeConfig = resolveModelConfig(paramsKey, effectiveReasoning);
  const baseParams: Partial<ConfigModelParams> =
    effortOverride !== undefined
      ? activeConfig.model
      : { ...activeConfig.model };
  const state = resolveReasoningEffortState(baseParams, effortOverride);

  return {
    activeConfig,
    modelParams: state.modelParams,
    useReasoning: effectiveReasoning,
    switchedToReasoning,
    effort: state.effort,
    effortPaths: state.effortPaths,
  };
}

/**
 * Interactive effort command: prints status with no argument, validates an
 * argument without throwing, then delegates to `setEffort` and prints the
 * reset/switched message. Any failure raised while applying is printed through
 * the config-reload-failure message, even when it is not a reload failure.
 */
export async function handleInteractiveEffortCommand(
  options: InteractiveEffortCommandOptions,
): Promise<void> {
  const { a } = x;
  const validList = VALID_REASONING_EFFORT_VALUES.join(", ");
  const rawArg = options.arg;
  const normalizedArg = rawArg?.trim().toLowerCase() || undefined;

  if (!normalizedArg) {
    const status = options.getStatus();
    const current = status.effort ?? a.s.m.c.swe.noneDetected;
    const paths =
      status.effortPaths.length > 0
        ? status.effortPaths.join(", ")
        : a.s.m.c.swe.noneDetected;
    options.print(
      simpleTemplate(a.s.m.c.swe.currentEffortInfo, {
        Effort: bold(blue(current)),
        Paths: paths,
        ValidValues: validList,
      }),
    );
    return;
  }

  if (normalizedArg !== "reset" && !isValidReasoningEffort(normalizedArg)) {
    options.print(
      red(
        simpleTemplate(a.s.e.c.swe.invalidEffort, {
          Value: rawArg ?? normalizedArg,
          ValidValues: validList,
        }),
      ),
    );
    return;
  }

  try {
    const res = await options.setEffort(
      normalizedArg === "reset" ? "reset" : normalizedArg,
    );
    if (!res.applied) {
      options.print(
        yellow(
          simpleTemplate(a.s.e.c.swe.noEffortParamFound, {
            Preset: res.status.paramsKey,
          }),
        ),
      );
      return;
    }

    if (options.onApplied) {
      await options.onApplied(res);
    }

    if (normalizedArg === "reset") {
      options.print(
        simpleTemplate(a.s.m.c.swe.effortReset, {
          Effort: bold(blue(res.status.effort ?? a.s.m.c.swe.noneDetected)),
        }),
      );
      return;
    }

    if (res.switchedToReasoning) {
      options.print(
        simpleTemplate(a.s.m.c.swe.effortSwitchedWithReasoning, {
          Effort: bold(blue(normalizedArg)),
          Paths: res.status.effortPaths.join(", "),
        }),
      );
    } else {
      options.print(
        simpleTemplate(a.s.m.c.swe.effortSwitched, {
          Effort: bold(blue(normalizedArg)),
          Paths: res.status.effortPaths.join(", "),
        }),
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    options.print(
      red(simpleTemplate(a.s.m.c.swe.configReloadFailed, { Error: msg })),
    );
  }
}
