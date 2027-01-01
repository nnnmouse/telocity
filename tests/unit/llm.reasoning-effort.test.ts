import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { ReasoningEffortValue } from "../../src/libs/types/index.ts";

import {
  config as appConfig,
  configInit,
  isNodeError,
} from "../../src/libs/core/index.ts";
import {
  handleInteractiveEffortCommand,
  parseReasoningEffortArg,
  REASONING_EFFORT_CLI_OPTION,
  resolveEffortVariantForPreset,
  resolveModelConfigWithEffort,
  resolveReasoningEffortState,
} from "../../src/libs/LLM/index.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

/**
 * The `-E` effort pipeline: CLI value parsing, preset variant detection and
 * promotion, immutable parameter rewrite, and the interactive reporter. Preset
 * expectations come from the template config, so editing presets breaks them.
 */
describe("LLMReasoningEffort generalized helpers", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
    await configInit(false);
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("REASONING_EFFORT_CLI_OPTION defines -E/--effort with valid completions", () => {
    expect(REASONING_EFFORT_CLI_OPTION.type).toBe("string");
    expect(REASONING_EFFORT_CLI_OPTION.short).toBe("E");
    expect(REASONING_EFFORT_CLI_OPTION.completions).toContain("low");
    expect(REASONING_EFFORT_CLI_OPTION.completions).toContain("max");
  });

  test("parseReasoningEffortArg normalizes valid values and rejects invalid ones", () => {
    expect(parseReasoningEffortArg(undefined)).toBeUndefined();
    expect(parseReasoningEffortArg("  HIGH ")).toBe("high");
    expect(parseReasoningEffortArg("XHigh")).toBe("xhigh");

    try {
      parseReasoningEffortArg("ultra");
      expect.unreachable("Should have thrown for invalid effort");
    } catch (err) {
      expect(isNodeError(err)).toBe(true);
      if (isNodeError(err)) {
        expect(err.code).toBe("INVALID_REASONING_EFFORT");
      }
    }
  });

  test("resolveEffortVariantForPreset detects active targets and auto-switches instruct to reasoning", () => {
    const qwenConfig = appConfig.PARAM_CONFIGS["qwen"]!;
    const miniqwenConfig = appConfig.PARAM_CONFIGS["miniqwen"]!;

    // Already on reasoning variant -> no switch needed
    expect(resolveEffortVariantForPreset("qwen", qwenConfig, true)).toEqual({
      found: true,
      useReasoning: true,
      switchedToReasoning: false,
    });

    // On instruct variant (no effort key) -> auto-switches to reasoning
    expect(resolveEffortVariantForPreset("qwen", qwenConfig, false)).toEqual({
      found: true,
      useReasoning: true,
      switchedToReasoning: true,
    });

    // Preset without any effort parameter -> not found
    expect(
      resolveEffortVariantForPreset("miniqwen", miniqwenConfig, false),
    ).toEqual({
      found: false,
      useReasoning: false,
      switchedToReasoning: false,
    });

    // Active params override with effort key -> found without switching
    expect(
      resolveEffortVariantForPreset("qwen", qwenConfig, false, {
        reasoning_effort: [true, "medium"],
      }),
    ).toEqual({
      found: true,
      useReasoning: false,
      switchedToReasoning: false,
    });
  });

  test("resolveReasoningEffortState detects defaults and applies overrides immutably", () => {
    const source = {
      reasoning_effort: [false, "medium"] as [boolean, "medium"],
      chat_template_kwargs: [
        true,
        { enable_thinking: true, reasoning_effort: "high" as const },
      ] as [boolean, { enable_thinking: boolean; reasoning_effort: "high" }],
    };

    // Without override: picks first enabled target
    const detected = resolveReasoningEffortState(source);
    expect(detected.effort).toBe("high");
    expect(detected.effortPaths).toEqual([
      "reasoning_effort",
      "chat_template_kwargs.reasoning_effort",
    ]);

    // With override: clones and updates all targets
    const overridden = resolveReasoningEffortState(source, "low");
    expect(overridden.effort).toBe("low");
    expect(overridden.effortPaths).toEqual([
      "reasoning_effort",
      "chat_template_kwargs.reasoning_effort",
    ]);
    expect(overridden.modelParams.reasoning_effort).toEqual([true, "low"]);
    expect(overridden.modelParams.chat_template_kwargs).toEqual([
      true,
      { enable_thinking: true, reasoning_effort: "low" },
    ]);
    // Source remains untouched
    expect(source.reasoning_effort).toEqual([false, "medium"]);
    expect(source.chat_template_kwargs[1].reasoning_effort).toBe("high");
  });

  test("resolveModelConfigWithEffort applies overrides, auto-switches variants, and fails on unsupported presets", () => {
    // Auto-switch from instruct to reasoning on qwen without mutating config
    const resolved = resolveModelConfigWithEffort("qwen", false, "minimal");
    expect(resolved.useReasoning).toBe(true);
    expect(resolved.switchedToReasoning).toBe(true);
    expect(resolved.effort).toBe("minimal");
    expect(resolved.effortPaths).toEqual([
      "chat_template_kwargs.reasoning_effort",
    ]);
    expect(resolved.modelParams.chat_template_kwargs).toEqual([
      true,
      { enable_thinking: true, reasoning_effort: "minimal" },
    ]);

    // Verify global config was not mutated
    const qwenConfig = appConfig.PARAM_CONFIGS["qwen"]!;
    expect(
      qwenConfig.reasoningType === "reason_and_instruct" &&
        qwenConfig.reasoning.model.chat_template_kwargs?.[1]?.reasoning_effort,
    ).toBe("high");

    // Unsupported preset throws EFFORT_PARAM_NOT_FOUND
    try {
      resolveModelConfigWithEffort("miniqwen", false, "low");
      expect.unreachable("Should throw EFFORT_PARAM_NOT_FOUND");
    } catch (err) {
      expect(isNodeError(err)).toBe(true);
      if (isNodeError(err)) {
        expect(err.code).toBe("EFFORT_PARAM_NOT_FOUND");
      }
    }

    // Missing preset throws UNDEFINED_PARAM
    try {
      resolveModelConfigWithEffort("nonexistent_preset_xyz", false, "low");
      expect.unreachable("Should throw UNDEFINED_PARAM");
    } catch (err) {
      expect(isNodeError(err)).toBe(true);
      if (isNodeError(err)) {
        expect(err.code).toBe("UNDEFINED_PARAM");
      }
    }
  });

  test("handleInteractiveEffortCommand handles display, validation, switch, reset, unsupported, and callbacks", async () => {
    const printed: string[] = [];
    let appliedCount = 0;
    let currentEffort: ReasoningEffortValue | null = "high";
    let shouldApply = true;
    let switched = false;

    const baseOpts = {
      getStatus: () => ({
        paramsKey: "qwen",
        effort: currentEffort,
        effortPaths: ["chat_template_kwargs.reasoning_effort"],
      }),
      setEffort: (effort: ReasoningEffortValue | "reset") => {
        if (!shouldApply) {
          return Promise.resolve({
            applied: false,
            switchedToReasoning: false,
            status: { paramsKey: "miniqwen", effort: null, effortPaths: [] },
          });
        }
        currentEffort = effort === "reset" ? "high" : effort;
        return Promise.resolve({
          applied: true,
          switchedToReasoning: switched,
          status: {
            paramsKey: "qwen",
            effort: currentEffort,
            effortPaths: ["chat_template_kwargs.reasoning_effort"],
          },
        });
      },
      print: (text: string) => {
        printed.push(text);
      },
      onApplied: () => {
        appliedCount++;
      },
    };

    // Inspect current effort
    await handleInteractiveEffortCommand({ ...baseOpts, arg: undefined });
    expect(printed.at(-1)).toContain("high");
    expect(appliedCount).toBe(0);

    // Invalid value
    await handleInteractiveEffortCommand({ ...baseOpts, arg: "ultra" });
    expect(printed.at(-1)).toContain("Invalid reasoning effort");
    expect(appliedCount).toBe(0);

    // Switch with auto-reasoning
    switched = true;
    await handleInteractiveEffortCommand({ ...baseOpts, arg: "LOW" });
    expect(printed.at(-1)).toContain("Switched to reasoning variant");
    expect(printed.at(-1)).toContain("low");
    expect(appliedCount).toBe(1);

    // Reset
    switched = false;
    await handleInteractiveEffortCommand({ ...baseOpts, arg: "reset" });
    expect(printed.at(-1)).toContain("reset to preset default");
    expect(appliedCount).toBe(2);

    // Unsupported preset does not fire onApplied
    shouldApply = false;
    await handleInteractiveEffortCommand({ ...baseOpts, arg: "medium" });
    expect(printed.at(-1)).toContain("No compatible reasoning effort");
    expect(appliedCount).toBe(2);
  });
});
