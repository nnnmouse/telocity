/**
 * Pins two per-call option contracts: structured overrides follow the same
 * enabled flag as instance tuples (`[false, value]` must not reach the payload),
 * and media is validated against the strategy that will actually encode the
 * request, including an `endpointOptions.strategy` override.
 *
 * `ExposedLLM` only widens `getStrategyContext` to protected → public so the
 * context can be asserted without a network round trip.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type {
  LLMConfigurableProps,
  LLMDependencies,
  StrategyContext,
} from "../../src/libs/types/index.ts";

import { configInit } from "../../src/libs/core/index.ts";
import { LLM } from "../../src/libs/LLM/LLM.ts";
import {
  ReasoningTracker,
  resolveStrategy,
} from "../../src/libs/LLM/LLMutils.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
} from "../testutils.ts";

class ExposedLLM extends LLM {
  public contextFor(overrides: Partial<LLMConfigurableProps>): StrategyContext {
    return this.getStrategyContext(new ReasoningTracker(), overrides);
  }
}

function baseProps(
  overrides: Partial<LLMConfigurableProps> = {},
): LLMConfigurableProps {
  return {
    endpoint: "chatcompletions",
    url: "http://127.0.0.1:9/v1/chat/completions",
    chunkSize: 1,
    batchSize: 1,
    parallel: 1,
    ...overrides,
  };
}

const deps: LLMDependencies = {
  // oxlint-disable-next-line require-await
  llmcall: async () => "ok",
};

let testEnv: TestEnvironment;

beforeAll(async () => {
  await initTest();
  testEnv = await setupTestEnvironment();
  // `LLM` validates timeout defaults out of `appConfig` at construction.
  await configInit(false);
});

afterAll(async () => {
  await teardownTestEnvironment(testEnv);
});

function errorCode(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
}

describe("per-call config overrides", () => {
  test("disabled tuples are omitted while enabled tuples still win", () => {
    const llm = new ExposedLLM(baseProps({ temperature: [true, 0.5] }), deps);

    expect(llm.contextFor({}).commonParams["temperature"]).toBe(0.5);
    expect(
      llm.contextFor({ temperature: [false, 0.9] }).commonParams["temperature"],
    ).toBeUndefined();
    expect(
      llm.contextFor({ temperature: [true, 0.9] }).commonParams["temperature"],
    ).toBe(0.9);
  });
});

describe("effective media strategy", () => {
  test("newPrompt rejects images for legacy completions", () => {
    const llm = new ExposedLLM(
      baseProps({
        endpoint: "completions",
        images: ["data:image/png;base64,AAAA"],
      }),
      deps,
    );

    expect(errorCode(() => llm.newPrompt("hi"))).toBe("MEDIA_NOT_SUPPORTED");
  });

  test("newPrompt accepts images when the caller names a capable strategy", () => {
    const llm = new ExposedLLM(
      baseProps({
        endpoint: "completions",
        images: ["data:image/png;base64,AAAA"],
      }),
      deps,
    );
    const chat = resolveStrategy("chatcompletions");

    const messages = llm.newPrompt("hi", { strategy: chat });

    expect(Array.isArray(messages.at(-1)?.content)).toBe(true);
  });

  test("infer re-checks media against endpointOptions.strategy before sending", async () => {
    const llm = new ExposedLLM(
      baseProps({
        endpoint: "completions",
        images: ["data:image/png;base64,AAAA"],
      }),
    );
    const chat = resolveStrategy("chatcompletions");
    const completions = resolveStrategy("completions");
    // Built with the capable strategy, then sent with the legacy one: the
    // request path must reject instead of encoding image parts as completions.
    const messages = llm.newPrompt("hi", { strategy: chat });

    await expect(
      llm.completion(messages, {
        endpointOptions: { strategy: completions, isStreaming: false },
      }),
    ).rejects.toMatchObject({ code: "MEDIA_NOT_SUPPORTED" });
  });

  test("audio is rejected on responses and allowed on chat", () => {
    const responses = new ExposedLLM(
      baseProps({
        endpoint: "responses",
        audio: { data: "AAAA", format: "wav" },
      }),
      deps,
    );
    const chat = new ExposedLLM(
      baseProps({
        endpoint: "chatcompletions",
        audio: { data: "AAAA", format: "wav" },
      }),
      deps,
    );

    expect(errorCode(() => responses.newPrompt("hi"))).toBe(
      "AUDIO_NOT_SUPPORTED",
    );
    expect(() => chat.newPrompt("hi")).not.toThrow();
  });
});
