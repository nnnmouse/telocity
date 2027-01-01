// oxlint-disable require-await
/**
 * Telocity-specific test harness extending `coretestutils.ts` with fixture
 * loading and a fake at the LLM network boundary.
 *
 * Tests call `initTest()` before using `appState`. The `shared` Vitest project
 * runs several files in one module registry (`isolate: false`), so every helper
 * here must stay idempotent and restore what it overrides.
 */
import fs from "node:fs/promises";
import { vi, type MockInstance } from "vitest";

import type { Message } from "../src/index.ts";

import * as appCore from "../src/libs/core/index.ts";
import { stripGarbageNewLines } from "../src/libs/LLM/index.ts";
import * as llmNetwork from "../src/libs/LLM/LLMNetwork.ts";
import { initCoreTest } from "./coretestutils.ts";

export * from "./coretestutils.ts";

let initialized: boolean;

export const SOURCE_FILE = "./tests/data/source.txt";
export let sourceFileContent: string;
export let sourceFileHash: string;

interface MockPayload {
  stream?: boolean;
  model?: string;
  messages?: Message[];
  prompt?: string;
  input?: string | unknown;
}

let llmFetchSpy: MockInstance<typeof llmNetwork.llmFetch> | undefined;

/**
 * Replaces `llmFetch` with a fake that returns a valid response for the URL's
 * endpoint family — `/responses`, legacy `/completions`, or chat
 * `/chat/completions` — and serves it as SSE when the request asked to stream.
 * Response text echoes the prompt so assertions can match on it.
 */
export function setupLlmFetchMock(): void {
  // Re-arm idempotently: `initTest()` is a one-time initializer, but a test file
  // may have called `vi.restoreAllMocks()` since, so the previous spy can be
  // gone when the module registry is shared between files.
  llmFetchSpy?.mockRestore();
  llmFetchSpy = vi.spyOn(llmNetwork, "llmFetch");
  llmFetchSpy.mockImplementation(async (url, options) => {
    const bodyParsed: MockPayload = options.body
      ? (JSON.parse(options.body) as MockPayload)
      : {};
    const isStreaming = bodyParsed.stream === true;

    // Extract prompt/message content dynamically using safe type narrowing
    let promptContent = "";
    if (bodyParsed.messages && Array.isArray(bodyParsed.messages)) {
      const userMsg = bodyParsed.messages.find(
        (m: Message) => m.role === "user",
      );
      if (userMsg) {
        const content = userMsg.content;
        promptContent =
          typeof content === "string" ? content : JSON.stringify(content);
      }
    } else if (bodyParsed.prompt) {
      promptContent = bodyParsed.prompt;
    } else if (bodyParsed.input) {
      const inputVal = bodyParsed.input;
      promptContent =
        typeof inputVal === "string" ? inputVal : JSON.stringify(inputVal);
    } else {
      promptContent = JSON.stringify(bodyParsed);
    }

    // Standardize expected dummy text for matching test assertions
    const mockResponseText = `Mocked LLM Response for: ${promptContent}. Dummy LLM Call included here.`;

    const isResponsesEndpoint = url.endsWith("/responses");
    const isLegacyCompletions =
      url.endsWith("/completions") && !url.endsWith("/chat/completions");

    // 1. Build standard non-streaming response payloads
    let mockJson: Record<string, unknown>;
    if (isResponsesEndpoint) {
      mockJson = {
        id: "resp-mock",
        object: "response",
        model: bodyParsed.model || "mock-model",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: mockResponseText }],
          },
        ],
      };
    } else if (isLegacyCompletions) {
      mockJson = {
        id: "cmpl-mock",
        object: "text_completion",
        created: 1677652288,
        model: bodyParsed.model || "mock-model",
        choices: [{ index: 0, text: mockResponseText, finish_reason: "stop" }],
      };
    } else {
      mockJson = {
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: 1677652288,
        model: bodyParsed.model || "mock-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: mockResponseText },
            finish_reason: "stop",
          },
        ],
      };
    }

    // 2. Handle Streaming requests
    if (isStreaming) {
      let sseChunks: string[] = [];

      if (isResponsesEndpoint) {
        sseChunks = [
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: `Mocked LLM Response for: ${promptContent}. ` })}\n\n`,
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Dummy LLM Call stream chunk." })}\n\n`,
          "data: [DONE]\n\n",
        ];
      } else if (isLegacyCompletions) {
        sseChunks = [
          `data: ${JSON.stringify({ choices: [{ text: `Mocked LLM Response for: ${promptContent}. ` }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ text: "Dummy LLM Call stream chunk." }] })}\n\n`,
          "data: [DONE]\n\n",
        ];
      } else {
        sseChunks = [
          `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: `Mocked LLM Response for: ${promptContent}. ` } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Dummy LLM Call stream chunk." } }] })}\n\n`,
          "data: [DONE]\n\n",
        ];
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });

      return {
        ok: true,
        status: 200,
        text: async () => sseChunks.join(""),
        json: async () => mockJson,
        body: stream,
      } as unknown as Response;
    }

    // Non-streaming response return
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(mockJson),
      json: async () => mockJson,
      body: null,
    } as unknown as Response;
  });
}

/**
 * Initializes the singleton app state and fixture contents once per module
 * registry, and re-arms the network fake on every call. Fixture hashes are
 * computed from normalized text, so invisible formatting differences do not
 * change expectations.
 */
export async function initTest() {
  // Always re-arm the network boundary spy, even when the rest of the state is
  // already initialized: under `isolate: false` the mock may have been restored
  // by a previously executed file.
  setupLlmFetchMock();

  if (initialized) return;
  await initCoreTest();

  sourceFileContent = await fs.readFile(SOURCE_FILE, "utf-8");
  sourceFileHash = appCore.fastHash(stripGarbageNewLines(sourceFileContent));
  initialized = true;
}

export interface CapturedRunnerState {
  chunkSize?: number;
  batchSize?: number;
  model?: [boolean, string];
  url?: string;
  endpoint?: string;
}
