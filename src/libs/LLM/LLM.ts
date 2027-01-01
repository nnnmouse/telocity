import type {
  AppState,
  BackendStrategy,
  ChatCompletionsPayload,
  CancellableJob,
  CompletionsPayload,
  ConfigMap,
  ConfigParam,
  ImageContentPart,
  IReasoningTracker,
  LLMConfigurableProps,
  LLMDependencies,
  InputAudioContentPart,
  Message,
  NumberParam,
  ParsedStreamChunk,
  PromptParam,
  ReasoningEffortValue,
  ResponsesPayload,
  ResponseFormat,
  StrategyContext,
  StringParam,
  TextContentPart,
  CompletionOptions,
  Endpoints,
  StreamChunkItem,
  OpenRouterProviderConfig,
  INetworkContext,
  LLMAPIError,
  IMiniResponseHeaders,
} from "../types/index.ts";

import {
  config as appConfig,
  createError,
  isNodeError,
  resolveConfig,
  simpleTemplate,
  x,
  errlog,
} from "../core/index.ts";
import { getArgConfig } from "./LLMArgConfig.ts";
import {
  llmFetch,
  type MakeRequestOptions,
  NetworkContext,
  StreamController,
} from "./LLMNetwork.ts";
import { TerminalStreamer } from "./LLMOutputStreamer.ts";
import { ReasoningTracker, resolveStrategy } from "./LLMutils.ts";
import { CompletionsStrategy, ResponsesStrategy } from "./OpenAIStrategy.ts";
import { llmRuntimeFlags } from "./runtimeFlags.ts";
import { stripGarbageNewLines } from "./TextUtils.ts";

/**
 * One configured completion client: validates its props, resolves a strategy
 * for the endpoint, builds the payload, runs the request/stream loop, and
 * renders output.
 *
 * This class does not resolve presets or variants and does not retry failed
 * requests or pace batches. Callers resolve the preset (see
 * `resolveModelConfig`) and pass final props; `LLMJSONLBatcher`/
 * `JSONLRequestCompiler` subclass it and consume the batch carriers
 * (`chunkSize`, `rpm`, `maxAttempts`, ...) that this class only stores.
 * Network state lives on the network context: `cancel` destroys it, so a
 * cancelled instance cannot make another request, and a context shared by
 * chat/agent sessions affects every instance using it.
 */
export class LLM implements CancellableJob {
  public static readonly TerminationState = Object.freeze({
    NONE: "none",
    REQUESTED: "requested",
    FORCEFUL: "forceful",
  } as const);

  protected url: string = "http://localhost:8080/v1/chat/completions";
  protected endpoint?: Endpoints;
  private readonly apiKey: string = "";
  protected readonly rpm: number = 20;
  protected readonly retryDelay: number = 5000;
  protected readonly batchSize: number = 1;
  protected readonly parallel: number = 1;
  protected readonly chunkSize: number = 1;
  protected readonly maxAttempts: number = 2;
  protected readonly maxFail?: number;
  protected readonly tempValues?: number[];
  protected readonly model?: StringParam;
  protected readonly temperature?: NumberParam;
  protected readonly top_p?: NumberParam;
  protected readonly top_k?: NumberParam;
  protected readonly presence_penalty?: NumberParam;
  protected readonly seed?: NumberParam;
  protected readonly hardTimeout?: number;
  protected readonly idleTimeout?: number;
  protected readonly reasoning_effort?: ConfigParam<ReasoningEffortValue>; // v1/chat/completions
  protected readonly chat_template_kwargs?: ConfigParam<{
    reasoning_effort?: ReasoningEffortValue;
    enable_thinking?: boolean;
    conversational_mode?: boolean;
    preserve_thinking?: boolean;
  }>; // llama
  protected readonly reasoning?: ConfigParam<{ effort: ReasoningEffortValue }>; // v1/responses
  protected readonly thinking?: ConfigParam<{ type: "enabled" | "disabled" }>; // DeepSeek
  protected readonly include?: ConfigParam<string[]>; // v1/responses
  protected readonly enable_thinking?: ConfigParam<boolean>; // Alibaba Cloud
  protected readonly response_format?: ConfigParam<ResponseFormat>;
  protected readonly grammar?: ConfigParam<string>; // llama
  protected readonly provider?: ConfigParam<OpenRouterProviderConfig>; // openrouter exclusive
  protected readonly injectORSessionId?: boolean; // openrouter exclusive
  protected session_id?: StringParam; // openrouter exclusive
  protected readonly thinking_budget_tokens?: NumberParam; // llama
  protected readonly reasoning_control?: ConfigParam<boolean>; // llama
  protected readonly max_tokens?: NumberParam;
  protected readonly systemPrompt?: PromptParam;
  protected readonly prependPrompt?: PromptParam;
  protected readonly prefill?: PromptParam;
  protected readonly images?: string[];
  protected readonly audio?: { data: string; format: string };
  private readonly hardTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  protected readonly appState: AppState;
  protected readonly stripEmpty?: boolean;
  protected readonly markdownBrainRot?: boolean;
  protected readonly failureMeansDeath?: boolean;
  protected readonly forceStream?: boolean;
  protected readonly networkContext: INetworkContext;
  protected readonly extra_body?: Record<string, unknown>;
  protected readonly allowH2?: boolean;

  protected controller: AbortController;
  protected readonly strategy: BackendStrategy;

  /**
   * Request entry point, bound in the constructor to `infer` or to an injected
   * `dependencies.llmcall` (a test seam; no production caller injects one).
   */
  public completion: (
    messages: Message[],
    options?: CompletionOptions,
  ) => Promise<string>;

  /**
   * Resolves the options onto the instance, normalizes prompt text, and fixes
   * the timeouts and strategy for the instance's life — a later
   * `reloadConfig` does not reach an existing instance. The resolved props must
   * carry an endpoint; this class does not fall back to global config.
   */
  public constructor(
    options: LLMConfigurableProps,
    dependencies?: LLMDependencies,
  ) {
    this.appState = x.a;
    this.controller = new AbortController();

    this.networkContext = options.networkContext || new NetworkContext();

    const argConfig: ConfigMap<
      LLM & LLMConfigurableProps,
      LLMConfigurableProps
    > = getArgConfig();

    const hardTimeoutValidator: ((val: unknown) => void) | undefined =
      argConfig.hardTimeout?.validate;

    if (hardTimeoutValidator) {
      hardTimeoutValidator(appConfig.HARD_TIMEOUT);
    }

    const idleTimeoutValidator: ((val: unknown) => void) | undefined =
      argConfig.idleTimeout?.validate;

    if (idleTimeoutValidator) {
      idleTimeoutValidator(appConfig.IDLE_TIMEOUT);
    }

    const resolvedState = resolveConfig<
      LLM & LLMConfigurableProps,
      LLMConfigurableProps
    >(this as unknown as LLM & LLMConfigurableProps, options, argConfig);

    Object.assign(this, resolvedState);

    // Presets may carry CRLF/zero-width junk. Normalize the prompt text once
    // here with both stripping flags off so blank lines and markdown survive.
    if (this.systemPrompt && this.systemPrompt[0]) {
      const sysText = stripGarbageNewLines(this.systemPrompt[1], {
        stripEmpty: false,
        markdownBrainRot: false,
      });
      this.systemPrompt = [
        this.systemPrompt[0],
        sysText,
        this.systemPrompt[2],
      ] as unknown as PromptParam;
    }

    if (this.prependPrompt && this.prependPrompt[0]) {
      const prepText = stripGarbageNewLines(this.prependPrompt[1], {
        stripEmpty: false,
        markdownBrainRot: false,
      });
      this.prependPrompt = [
        this.prependPrompt[0],
        prepText,
        this.prependPrompt[2],
      ] as unknown as PromptParam;
    }

    if (this.prefill && this.prefill[0]) {
      const prefillText = stripGarbageNewLines(this.prefill[1], {
        stripEmpty: false,
        markdownBrainRot: false,
      });
      this.prefill = [this.prefill[0], prefillText];
    }

    if (!this.endpoint) {
      throw createError(this.appState.s.e.lllm.endpointRequired, {
        code: "ENDPOINT_REQUIRED",
      });
    }

    if (dependencies?.strategy) {
      this.strategy = dependencies.strategy;
    } else {
      this.strategy = resolveStrategy(this.endpoint);
    }

    let hTimeoutMs = appConfig.HARD_TIMEOUT * 60000;
    if (this.hardTimeout !== undefined) {
      hTimeoutMs = this.hardTimeout * 60000;
    }
    this.hardTimeoutMs = hTimeoutMs;

    let iTimeoutMs = appConfig.IDLE_TIMEOUT * 60000;
    if (this.idleTimeout !== undefined) {
      iTimeoutMs = this.idleTimeout * 60000;
    }
    this.idleTimeoutMs = iTimeoutMs;

    this.completion = dependencies?.llmcall
      ? dependencies.llmcall.bind(this)
      : this.infer.bind(this);
  }

  /**
   * Last payload hook before sending: `extra_body` is assigned over the
   * strategy's payload, so it can replace any key it names, including `model`
   * and `stream`. An `extra_body` override replaces the instance's wholesale
   * rather than merging into it.
   */
  protected finalizePayload(
    payload: Record<string, unknown>,
    overrides?: Partial<LLMConfigurableProps>,
  ): Record<string, unknown> {
    const extra = overrides?.extra_body ?? this.extra_body;
    if (extra && typeof extra === "object") {
      Object.assign(payload, extra);
    }
    return payload;
  }

  /**
   * Builds the per-request context from instance config and per-call overrides.
   * Only params listed in the instance strategy's `supportedParams` are copied
   * (a per-call strategy does not widen the filter), and instance tuples
   * contribute their value only when enabled.
   *
   * Structured overrides follow the same enabled flag: `[false, value]` means
   * the param is explicitly off and is omitted, while `[true, value]` sends
   * `value`. Unstructured (scalar) overrides are sent as-is. `prefill` always
   * comes from the instance; overrides cannot set it.
   */
  protected getStrategyContext(
    tracker: IReasoningTracker,
    overrides?: Partial<LLMConfigurableProps>,
  ): StrategyContext {
    const commonParams: Record<string, unknown> = {};

    for (const k of this.strategy.supportedParams) {
      const overrideVal = overrides?.[k as keyof LLMConfigurableProps];
      if (overrideVal !== undefined) {
        const isTuple =
          Array.isArray(overrideVal) &&
          overrideVal.length === 2 &&
          typeof overrideVal[0] === "boolean";
        if (!isTuple) {
          commonParams[k] = overrideVal;
        } else if (overrideVal[0]) {
          commonParams[k] = overrideVal[1];
        }
      } else {
        const prop = this[k as keyof this];
        if (Array.isArray(prop) && prop[0]) {
          commonParams[k] = prop[1];
        }
      }
    }

    return {
      commonParams,
      prefill: this.prefill,
      reasoningTracker: tracker,
      previousReasoning: overrides?.previousReasoning,
    };
  }

  /**
   * Aborts in-flight work with an error coded `ABORT_ERR` by default (callers
   * may pass another code) and destroys the instance's `NetworkContext`.
   * Destruction is terminal: the context cannot be revived, and later requests
   * fail as network errors caused by the destroyed context. If the context was
   * injected and shared, the instances using it are affected too. Repeating the
   * call is a no-op.
   */
  public cancel(reason?: string, code?: string): void {
    if (!this.controller.signal.aborted) {
      const message = reason ?? this.appState.s.e.lcli.processingAborted;

      const abortErr = createError(message, {
        code: code ?? "ABORT_ERR",
        immediateExitCode: false,
      });

      this.controller.abort(abortErr);

      this.networkContext.destroy();
    }
  }

  /**
   * Sends one request and normalizes transport failures.
   *
   * Header precedence: defaults, then the strategy's `getHeaders` when
   * present (it owns authentication; otherwise the default bearer
   * `Authorization` is added), then `extraHeaders` last. A non-2xx response
   * becomes a `createError` with code `API_ERROR_<status>`, carrying `.status`
   * and, when the server sent a parseable positive `Retry-After`,
   * `.retryAfter` in seconds.
   *
   * An abort with an `ABORT_ERR` reason (the `cancel` path) is rethrown as-is;
   * other aborts — notably timer expiry — become `TIMEOUT_ERROR` with the URL,
   * and `AbortError`/`TypeError` transport failures are wrapped as user-facing
   * network errors. Streaming requests keep `llmFetch`'s single transparent
   * retry for pre-response failures; buffered requests disable it.
   */
  private async makeRequest(
    payload:
      | Record<string, unknown>
      | ChatCompletionsPayload
      | ResponsesPayload
      | CompletionsPayload,
    signal: AbortSignal,
    options: MakeRequestOptions = {},
  ): Promise<Response> {
    const {
      overrideUrl,
      method = "POST",
      isStreaming = false,
      extraHeaders,
      allowH2,
      strategy,
    } = options;

    const activeStrategy = strategy ?? this.strategy;

    let headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": `${this.appState.P_NAME}/${this.appState.P_VERSION}`,
    };

    if (activeStrategy.getHeaders) {
      headers = {
        ...headers,
        ...activeStrategy.getHeaders({ apiKey: this.apiKey }),
      };
    } else {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    if (extraHeaders) {
      headers = { ...headers, ...extraHeaders };
    }

    const targetUrl = overrideUrl ?? this.url;
    const resolvedUrl = targetUrl;

    try {
      const response = await llmFetch(resolvedUrl, {
        method,
        headers,
        body: JSON.stringify(payload),
        signal,
        networkContext: this.networkContext,
        allowH2: allowH2 ?? this.allowH2,
        disableTransparentRetry: !isStreaming,
      });

      if (!response.ok) {
        const errorBody = await response.text();

        if (process.env["TELOCITY_ERRLOG"]) {
          const debugTemplate = this.appState.s.m.lllm.apiDebugTemplate;
          errlog(
            { level: "error" },
            simpleTemplate(debugTemplate, {
              Status: response.status.toString(),
              Body: errorBody,
            }),
          );
        }

        let errorMessage = this.appState.s.e.lllm.unknownOpenAIError;
        try {
          const errorJson = JSON.parse(errorBody) as {
            error?: { message?: string };
          };
          errorMessage = errorJson?.error?.message || errorBody;
        } catch {
          errorMessage = errorBody;
        }

        // Extract Retry-After if provided in the response headers
        let retryAfterSeconds: number | undefined;
        const rawHeaders = (
          response as unknown as { headers?: IMiniResponseHeaders }
        ).headers;
        if (rawHeaders && typeof rawHeaders.get === "function") {
          const retryAfterHeader = rawHeaders.get("Retry-After");
          if (retryAfterHeader) {
            const parsed = parseInt(retryAfterHeader, 10);
            if (!isNaN(parsed)) {
              retryAfterSeconds = parsed;
            }
          }
        }

        const apiError = createError(
          simpleTemplate(this.appState.s.e.lllm.openaiApiError, {
            Status: response.status.toString(),
            Message: errorMessage,
          }),
          { code: `API_ERROR_${response.status}` },
        ) as LLMAPIError;

        apiError.status = response.status;
        if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
          apiError.retryAfter = retryAfterSeconds;
        }

        throw apiError;
      }

      return response;
    } catch (err) {
      if (signal.aborted) {
        const reason: unknown = signal.reason;
        if (
          isNodeError(reason) &&
          (reason.code === "ABORT_ERR" || reason.code === "TIMEOUT_ERROR")
        ) {
          throw reason;
        }

        const message =
          reason instanceof Error ? reason.message : String(reason);

        throw createError(
          simpleTemplate(this.appState.s.e.lllm.networkErrorOpenAI, {
            URL: resolvedUrl,
          }) +
            ": " +
            message,
          { code: "TIMEOUT_ERROR", cause: err },
        );
      }

      if (
        err instanceof Error &&
        (err.name === "AbortError" || err.name === "TypeError")
      ) {
        let message = simpleTemplate(
          this.appState.s.e.lllm.networkErrorOpenAI,
          {
            URL: resolvedUrl,
          },
        );

        const cause = err.cause as { code?: string } | undefined;
        if (cause?.code) {
          message +=
            " " +
            simpleTemplate(this.appState.s.e.lllm.networkErrorReason, {
              Code: cause.code,
            });
        } else {
          message += ` (${err.message})`;
        }
        throw createError(message, { cause: err });
      }

      throw err;
    }
  }

  /**
   * Reads an SSE response until a done signal, EOF, error, or abort.
   *
   * Two timers: the hard timer covers the whole request and is started once;
   * the idle timer is reset after every read, so only a stalled body trips it.
   * A timer abort that fires while `makeRequest` is still awaiting is wrapped
   * as `TIMEOUT_ERROR`; once the body is being read it propagates as the
   * timer's own `Error` (name `AbortError`, code `TIMEOUT_ERROR`), so callers
   * and the batch runner can retry instead of treating it as a cancel. A user
   * cancel keeps its `ABORT_ERR` reason.
   *
   * Parsing is delegated to `strategy.processStreamBuffer`; the strategy's
   * `MAX_TOKENS_REACHED`/`CONTENT_FILTER_TRIGGERED` errors pass through, any
   * other parser throw is reclassified as `LLM_API_ERROR`. If EOF arrives
   * without a done signal, `recoverTrailingBuffer` gets one salvage chance,
   * then an HTTP-error-looking tail is reported as an interrupted stream and
   * anything else as a premature end.
   *
   * `ctx.emittedAnyDelta` is shared: the SSE parsers set it when they emit a
   * delta or reasoning item (so they can suppress fallback body text), the loop
   * also sets it for yielded `delta`/`reasoning` chunks, and recovery chunks
   * yielded at EOF do not set it.
   */
  private async *executeStreamRequest(
    payload:
      | Record<string, unknown>
      | ChatCompletionsPayload
      | ResponsesPayload
      | CompletionsPayload,
    ctx: StrategyContext,
    options: {
      signal?: AbortSignal;
      url?: string;
      strategy?: BackendStrategy;
      method?: string;
      hardTimeout?: number;
      idleTimeout?: number;
      headers?: Record<string, string>;
      allowH2?: boolean;
    } = {},
  ): AsyncGenerator<
    {
      text: string;
      kind:
        | "delta"
        | "output"
        | "conditional"
        | "reasoning"
        | "reasoning_output";
    },
    void,
    unknown
  > {
    const streamCtrl = new StreamController();
    const strategy = options.strategy ?? this.strategy;

    const onAbort = () => {
      const reason = options.signal?.aborted
        ? options.signal.reason
        : this.controller.signal.reason;
      streamCtrl.abort(reason);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        streamCtrl.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onAbort);
      }
    }

    if (this.controller.signal.aborted) {
      streamCtrl.abort(this.controller.signal.reason);
    } else {
      this.controller.signal.addEventListener("abort", onAbort);
    }

    const hardTimeoutStr = this.appState.s.e.lllm.hardTimeOut;
    const idleTimeoutStr = this.appState.s.e.lllm.idleTimeOut;
    const tExceededStr = this.appState.s.e.lllm.tExceeded;

    const hardTimeoutMs =
      options.hardTimeout !== undefined
        ? options.hardTimeout * 60000
        : this.hardTimeoutMs;
    const idleTimeoutMs =
      options.idleTimeout !== undefined
        ? options.idleTimeout * 60000
        : this.idleTimeoutMs;

    streamCtrl.startHardTimer(hardTimeoutStr, hardTimeoutMs);
    streamCtrl.resetIdleTimer(idleTimeoutStr, idleTimeoutMs);

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let response: Response | null;
    let doneSignalReceived = false;
    let streamEOF = false;

    try {
      try {
        response = await this.makeRequest(payload, streamCtrl.signal, {
          overrideUrl: options.url,
          method: options.method,
          isStreaming: true,
          extraHeaders: options.headers,
          allowH2: options.allowH2,
          strategy,
        });
      } catch (err) {
        streamCtrl.clearTimers();
        throw err;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      if (!response.body) {
        throw createError(this.appState.s.e.lllm.responseNull, {
          code: "NULL_RESPONSE_BODY",
        });
      }
      reader =
        response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            streamEOF = true;
          }

          streamCtrl.resetIdleTimer(tExceededStr, idleTimeoutMs);

          if (value) {
            buffer += decoder.decode(value, { stream: true });
          }

          if (done) {
            buffer += decoder.decode();
          }

          if (buffer.includes("\r")) {
            buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          }

          if (strategy.processStreamBuffer) {
            try {
              const res = strategy.processStreamBuffer(buffer, ctx);
              buffer = res.remainingBuffer;
              if (res.done) {
                doneSignalReceived = true;
              }
              for (const chunk of res.chunks) {
                if (chunk.kind === "delta" || chunk.kind === "reasoning") {
                  ctx.emittedAnyDelta = true;
                }
                yield chunk;
              }
            } catch (err) {
              if (
                isNodeError(err) &&
                (err.code === "MAX_TOKENS_REACHED" ||
                  err.code === "CONTENT_FILTER_TRIGGERED")
              ) {
                throw err;
              }
              const errMsg = err instanceof Error ? err.message : String(err);
              throw createError(errMsg, { code: "LLM_API_ERROR" });
            }
          }

          if (doneSignalReceived) break;
          if (done) {
            break;
          }
        }

        if (!doneSignalReceived) {
          if (strategy.recoverTrailingBuffer) {
            try {
              const recovery = strategy.recoverTrailingBuffer(buffer, ctx);
              if (recovery) {
                for (const chunk of recovery.chunks) {
                  yield chunk as StreamChunkItem;
                }
                if (recovery.done) {
                  doneSignalReceived = true;
                }
              }
            } catch (err) {
              if (
                isNodeError(err) &&
                (err.code === "LLM_API_ERROR" ||
                  err.code === "MAX_TOKENS_REACHED" ||
                  err.code === "CONTENT_FILTER_TRIGGERED")
              ) {
                throw err;
              }
            }
          }

          if (!doneSignalReceived) {
            const trimmedBuf = buffer.trim();
            if (trimmedBuf) {
              const lowerBuffer = trimmedBuf.toLowerCase();
              if (
                lowerBuffer.includes("error") ||
                lowerBuffer.includes("502 bad gateway") ||
                lowerBuffer.includes("503 service") ||
                lowerBuffer.includes("500 internal") ||
                lowerBuffer.includes("504 gateway")
              ) {
                throw createError(
                  simpleTemplate(this.appState.s.e.lllm.streamInterrupted, {
                    ErrorContent: trimmedBuf.substring(0, 200),
                  }),
                  { code: "LLM_API_ERROR" },
                );
              }
            }

            throw createError(this.appState.s.e.lllm.streamEndedPrematurely, {
              code: "LLM_API_ERROR",
            });
          }
        }
      } finally {
        try {
          if (reader) {
            if (!streamEOF) {
              await reader.cancel();
            } else {
              reader.releaseLock();
            }
          }
        } catch {
          /* ignore */
        }
        streamCtrl.clearTimers();
      }
    } catch (err) {
      try {
        if (reader) await reader.cancel(err);
      } catch {
        /* ignore */
      }
      streamCtrl.clearTimers();
      throw err;
    } finally {
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      this.controller.signal.removeEventListener("abort", onAbort);
    }
  }

  private async *inferStream(
    messages: Message[],
    options: CompletionOptions & { _ctx?: StrategyContext } = {},
  ): AsyncGenerator<
    {
      text: string;
      kind:
        | "delta"
        | "output"
        | "conditional"
        | "reasoning"
        | "reasoning_output";
    },
    void,
    unknown
  > {
    const tracker = options.tracker ?? new ReasoningTracker();
    const strategy = options.endpointOptions?.strategy ?? this.strategy;
    // Reuse the caller's context when present: the accumulator created for this
    // stream must stay attached to the context the strategies receive.
    const ctx =
      options._ctx ?? this.getStrategyContext(tracker, options.overrides);
    let payload =
      options.endpointOptions?.payload ??
      strategy.buildPayload(messages, ctx, true);

    payload = this.finalizePayload(
      payload as Record<string, unknown>,
      options.overrides,
    );

    yield* this.executeStreamRequest(payload, ctx, {
      signal: options.signal,
      url: options.endpointOptions?.url,
      strategy: options.endpointOptions?.strategy,
      method: options.endpointOptions?.method,
      hardTimeout: options.endpointOptions?.hardTimeout,
      idleTimeout: options.endpointOptions?.idleTimeout,
      headers: options.endpointOptions?.headers,
      allowH2: options.overrides?.allowH2 ?? this.allowH2,
    });
  }

  /**
   * Streaming by default; `endpointOptions.isStreaming` selects the buffered
   * path. The returned text is stripped once at the end: `stripEmpty` and
   * `markdownBrainRot` overrides win over the instance, and `markdownBrainRot`
   * is suppressed when stripping empty lines.
   *
   * `endpointOptions.payload` bypasses `strategy.buildPayload` (batch replay
   * supplies the exact body to send), but the payload still goes through
   * `finalizePayload`, and the buffered path forces `stream: false` after that.
   * Only the streaming path builds an accumulator; its reconstructed body is
   * delivered to `onRawResponse` for persistence, while the buffered path
   * forwards the raw JSON body.
   */
  private async infer(
    messages: Message[],
    options: CompletionOptions = {},
  ): Promise<string> {
    const { verbose, overrides, signal, tracker, endpointOptions } = options;
    // Media was attached when the prompt was built, possibly against a
    // different strategy; validate once more against the strategy that will
    // actually encode this request.
    const effectiveStrategy = endpointOptions?.strategy ?? this.strategy;
    this.assertMessagesMediaSupported(effectiveStrategy, messages);
    const isStreaming = endpointOptions?.isStreaming ?? true;
    const activeStripEmpty = overrides?.stripEmpty ?? this.stripEmpty;
    const activeMarkdownBrainRot =
      overrides?.markdownBrainRot ?? this.markdownBrainRot;
    const outMarkdownBrainRot =
      activeStripEmpty && activeMarkdownBrainRot
        ? false
        : activeMarkdownBrainRot;

    const wrapper =
      verbose === true
        ? new TerminalStreamer(
            this.appState.TERMINAL_WIDTH,
            async (c) => {
              await new Promise<void>((resolve) => {
                if (process.stdout.write(c)) resolve();
                else process.stdout.once("drain", resolve);
              });
            },
            !llmRuntimeFlags.NO_MARKDOWN,
            {
              stripEmpty: activeStripEmpty,
              markdownBrainRot: outMarkdownBrainRot,
              streaming: isStreaming,
            },
          )
        : null;

    const renderer = new OutputRenderer(verbose, wrapper);

    if (isStreaming) {
      const chunks: string[] = [];
      const activeTracker = tracker ?? new ReasoningTracker();
      const strategy = endpointOptions?.strategy ?? this.strategy;
      const ctx = this.getStrategyContext(activeTracker, overrides);

      // Create accumulator instance for this specific execution stream
      const accumulator = strategy.createAccumulator
        ? strategy.createAccumulator(messages, ctx)
        : null;
      ctx.accumulator = accumulator;

      const streamOptions: CompletionOptions & { _ctx?: StrategyContext } = {
        ...options,
        tracker: activeTracker,
        _ctx: ctx,
      };

      for await (const item of this.inferStream(messages, streamOptions)) {
        await renderer.processItem(item);
        if (item.kind !== "reasoning" && item.kind !== "reasoning_output") {
          chunks.push(item.text);
        }
      }

      await renderer.flush();
      const finalContent = chunks.join("");

      // Compile, build, and emit the final response block with reconstructed metadata
      if (accumulator && strategy.finalizeAccumulator) {
        const finalBody = strategy.finalizeAccumulator(
          accumulator,
          finalContent,
          ctx,
        );
        if (endpointOptions?.onRawResponse) {
          endpointOptions.onRawResponse(finalBody);
        }
      }

      // Format output at final source step
      return stripGarbageNewLines(finalContent, {
        stripEmpty: activeStripEmpty,
        markdownBrainRot: outMarkdownBrainRot,
      });
    } else {
      // Non-streaming native execution path
      const activeTracker = tracker ?? new ReasoningTracker();
      const strategy = endpointOptions?.strategy ?? this.strategy;
      const ctx = this.getStrategyContext(activeTracker, overrides);
      let payload =
        endpointOptions?.payload ?? strategy.buildPayload(messages, ctx, false);

      payload = this.finalizePayload(
        payload as Record<string, unknown>,
        overrides,
      );

      if (payload && typeof payload === "object") {
        (payload as Record<string, unknown>)["stream"] = false;
      }

      const url = endpointOptions?.url ?? this.url;
      const method = endpointOptions?.method ?? "POST";

      const streamCtrl = new StreamController();

      const onAbort = () => {
        const reason = signal?.aborted
          ? signal.reason
          : this.controller.signal.reason;
        streamCtrl.abort(reason);
      };

      if (signal) {
        if (signal.aborted) streamCtrl.abort(signal.reason);
        else signal.addEventListener("abort", onAbort);
      }
      if (this.controller.signal.aborted) {
        streamCtrl.abort(this.controller.signal.reason);
      } else {
        this.controller.signal.addEventListener("abort", onAbort);
      }

      const hardTimeoutMs =
        endpointOptions?.hardTimeout !== undefined
          ? endpointOptions.hardTimeout * 60000
          : this.hardTimeoutMs;

      streamCtrl.startHardTimer(
        this.appState.s.e.lllm.hardTimeOut,
        hardTimeoutMs,
      );

      try {
        const response = await this.makeRequest(
          payload as Record<string, unknown>,
          streamCtrl.signal,
          {
            overrideUrl: url,
            method,
            isStreaming: false,
            extraHeaders: endpointOptions?.headers,
            allowH2: overrides?.allowH2 ?? this.allowH2,
            strategy,
          },
        );

        const json = (await response.json()) as ParsedStreamChunk;

        if (endpointOptions?.onRawResponse) {
          endpointOptions.onRawResponse(json);
        }

        if (strategy.checkPayloadError) {
          try {
            strategy.checkPayloadError(json);
          } catch (err) {
            if (
              isNodeError(err) &&
              (err.code === "MAX_TOKENS_REACHED" ||
                err.code === "CONTENT_FILTER_TRIGGERED")
            ) {
              throw err;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            throw createError(
              simpleTemplate(this.appState.s.e.lllm.openaiApiError, {
                Status: response.status.toString(),
                Message: errMsg,
              }),
              { code: "LLM_API_ERROR" },
            );
          }
        }

        const items = strategy.parseChunk(json, ctx);

        let result = "";

        for (const item of items) {
          await renderer.processItem(item);
          if (
            item.kind === "delta" ||
            item.kind === "output" ||
            item.kind === "conditional"
          ) {
            result += item.text;
          }
        }

        await renderer.flush();

        // Format output at final source step
        return stripGarbageNewLines(result, {
          stripEmpty: activeStripEmpty,
          markdownBrainRot: outMarkdownBrainRot,
        });
      } finally {
        streamCtrl.clearTimers();
        if (signal) signal.removeEventListener("abort", onAbort);
        this.controller.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  /**
   * Builds the messages for one prompt: the enabled system prompt, then a user
   * message made from the prepend template and the chunk. `{{ .TextToInject }}`
   * is substituted when present; otherwise they are concatenated, with one
   * blank line between them when both are non-empty. The chunk's outer newlines
   * are trimmed first.
   *
   * Roles come from the prompt tuples. The user role falls back to `"user"`;
   * the system role does not fall back, so a two-element `systemPrompt` sends
   * `role: undefined`, which `JSON.stringify` drops from the request body. The
   * prefill is not used here — payload builders append it separately.
   *
   * Media guards run against `options.strategy` when the caller already knows
   * which per-call strategy it will send with; the request path re-checks the
   * actual effective strategy anyway.
   */
  public newPrompt(
    chunk: string,
    options: { strategy?: BackendStrategy } = {},
  ): Message[] {
    const messages: Message[] = [];

    if (this.systemPrompt?.[0]) {
      const systemMessage: Message = {
        role: this.systemPrompt[2] as "system",
        content: this.systemPrompt[1],
      };
      messages.push(systemMessage);
    }

    const rawPrepPrompt = this.prependPrompt?.[0] ? this.prependPrompt[1] : "";
    let userText: string;

    // Strip leading and trailing newlines from the chunk, preserving horizontal indents
    const cleanedChunk = chunk.replace(/^[\r\n]+|[\r\n]+$/g, "");

    if (rawPrepPrompt.includes("{{ .TextToInject }}")) {
      userText = simpleTemplate(rawPrepPrompt, { TextToInject: cleanedChunk });
    } else {
      if (rawPrepPrompt && cleanedChunk) {
        // Guarantee exactly a double-newline separation with no formatting bleed-through
        userText = rawPrepPrompt.trimEnd() + "\n\n" + cleanedChunk;
      } else {
        userText = rawPrepPrompt + cleanedChunk;
      }
    }

    const userRole = this.prependPrompt?.[2] ?? "user";

    let userMessage: Message = {
      role: userRole as "user" | "assistant",
      content: userText,
    };

    userMessage = this.injectMedia(
      userMessage,
      undefined,
      undefined,
      options.strategy ?? this.strategy,
    );

    messages.push(userMessage);

    return messages;
  }

  /**
   * Rejects media the strategy cannot encode: both modalities at once, audio on
   * responses/completions, and images on legacy completions. A custom strategy
   * injected through dependencies still bypasses the `instanceof` checks, but
   * the request path calls this again with whatever strategy will encode the
   * payload, including an `endpointOptions.strategy` override.
   */
  private assertMediaCapabilities(
    strategy: BackendStrategy,
    hasImages: boolean,
    hasAudio: boolean,
  ): void {
    if (!hasImages && !hasAudio) return;

    if (hasImages && hasAudio) {
      throw createError(this.appState.s.e.v.mutuallyExclusiveMedia, {
        code: "MUTUALLY_EXCLUSIVE_MEDIA",
      });
    }

    if (
      hasAudio &&
      (strategy instanceof ResponsesStrategy ||
        strategy instanceof CompletionsStrategy)
    ) {
      throw createError(this.appState.s.e.lllm.audioNotSupportedModality, {
        code: "AUDIO_NOT_SUPPORTED",
      });
    }

    if (hasImages && strategy instanceof CompletionsStrategy) {
      throw createError(this.appState.s.e.lllm.mediaNotSupportedCompletions, {
        code: "MEDIA_NOT_SUPPORTED",
      });
    }
  }

  /**
   * Detects media already present in a message list (from `newPrompt` or a
   * caller-built history) so `infer` can validate it against the per-call
   * strategy before any request or network work.
   */
  private assertMessagesMediaSupported(
    strategy: BackendStrategy,
    messages: Message[],
  ): void {
    let hasImages = false;
    let hasAudio = false;

    for (const message of messages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type === "image_url") hasImages = true;
        else if (part.type === "input_audio") hasAudio = true;
      }
    }

    this.assertMediaCapabilities(strategy, hasImages, hasAudio);
  }

  /**
   * Attaches media to a text message: images go before the text, audio after
   * it, and both together are rejected. `strategy` is the encoder that will
   * send the message (instance by default, or the caller's override).
   */
  private injectMedia(
    message: Message,
    images?: string[],
    audio?: { data: string; format: string },
    strategy: BackendStrategy = this.strategy,
  ): Message {
    const imagesToInject = images ?? this.images;
    const audioToInject = audio ?? this.audio;

    if (!imagesToInject?.length && !audioToInject) {
      return message;
    }

    this.assertMediaCapabilities(
      strategy,
      Boolean(imagesToInject?.length),
      Boolean(audioToInject),
    );

    if (typeof message.content !== "string") {
      return message;
    }

    const contentParts: (
      | TextContentPart
      | ImageContentPart
      | InputAudioContentPart
    )[] = [];

    if (imagesToInject) {
      for (const imageUrl of imagesToInject) {
        contentParts.push({
          type: "image_url",
          image_url: { url: imageUrl },
        });
      }
      contentParts.push({ type: "text", text: message.content });
    } else if (audioToInject) {
      contentParts.push({ type: "text", text: message.content });
      contentParts.push({
        type: "input_audio",
        input_audio: {
          data: audioToInject.data,
          format: audioToInject.format,
        },
      });
    }

    return {
      ...message,
      content: contentParts,
    };
  }

  /**
   * Log-safe projection: internal collaborators and stream buffers are dropped,
   * the API key is redacted, and base64 image/audio payloads are reduced to
   * their length.
   */
  public toString(): string {
    return JSON.stringify(this, (key: string, value: unknown) => {
      if (
        key === "chunks" ||
        key === "text" ||
        key === "processedBatch" ||
        key === "appState" ||
        key === "controller" ||
        key === "strategy" ||
        key === "networkContext"
      ) {
        return undefined;
      }
      if (key === "apiKey" && value) {
        return this.appState.s.m.lcli.redacted;
      }

      if (key === "images" && Array.isArray(value)) {
        return value.map((uri) =>
          typeof uri === "string"
            ? `[Base64 Image Data - Length: ${uri.length} chars]`
            : uri,
        );
      }

      if (key === "audio" && value && typeof value === "object") {
        const aud = value as { data?: string; format?: string };
        return {
          format: aud.format,
          data:
            typeof aud.data === "string"
              ? `[Base64 Audio Data - Length: ${aud.data.length} chars]`
              : undefined,
        };
      }

      return value;
    });
  }
}

/**
 * Dispatches parsed stream items to one sink: a caller callback when `verbose`
 * is a function, otherwise the supplied `TerminalStreamer`. When neither is
 * supplied (the buffered batch path passes no wrapper) items are dropped, not
 * printed. Reasoning items always go to a callback but reach the streamer only
 * when `REASONING_CONTENT` is set (read once at construction). When reasoning
 * is shown, the first non-reasoning item after it is preceded by one
 * blank-line separator.
 */
export class OutputRenderer {
  private wasReasoning = false;
  private wrapper: TerminalStreamer | null;
  private verboseCallback?:
    | boolean
    | ((chunk: string, isReasoning?: boolean) => Promise<void>);
  private showReasoning: boolean;

  public constructor(
    verbose?:
      | boolean
      | ((chunk: string, isReasoning?: boolean) => Promise<void>),
    wrapper?: TerminalStreamer | null,
  ) {
    this.verboseCallback = verbose;
    this.wrapper = wrapper ?? null;
    this.showReasoning = !!process.env["REASONING_CONTENT"];
  }

  public async processItem(item: { text: string; kind: string }) {
    if (item.kind === "reasoning" || item.kind === "reasoning_output") {
      this.wasReasoning = true;
      if (typeof this.verboseCallback === "function") {
        await this.verboseCallback(item.text, true);
      } else if (this.wrapper && this.showReasoning) {
        await this.wrapper.process(item.text);
      }
    } else if (
      item.kind === "delta" ||
      item.kind === "output" ||
      item.kind === "conditional"
    ) {
      if (this.wasReasoning) {
        if (typeof this.verboseCallback === "function") {
          await this.verboseCallback("\n\n", true);
        } else if (this.wrapper && this.showReasoning) {
          await this.wrapper.process("\n\n");
        }
        this.wasReasoning = false;
      }

      if (typeof this.verboseCallback === "function") {
        await this.verboseCallback(item.text, false);
      } else if (this.wrapper) {
        await this.wrapper.process(item.text);
      }
    }
  }

  public async flush() {
    if (this.wrapper) {
      await this.wrapper.flush();
    }
  }
}
