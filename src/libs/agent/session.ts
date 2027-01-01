import type {
  Endpoints,
  LLMConfigurableProps,
  ModelConfig,
  ReasoningEffortValue,
} from "../types/index.ts";
import type {
  AgentRuntimeController,
  EffortSwitchResult,
  ReasoningSwitchResult,
  RuntimeStatusInfo,
} from "./types.ts";

import {
  config as appConfig,
  createError,
  reloadConfig,
  simpleTemplate,
  x,
} from "../core/index.ts";
import {
  buildInteractiveSessionId,
  createEffortParamNotFoundError,
  LLM,
  llmRuntimeFlags,
  NetworkContext,
  resolveApiKey,
  resolveEffortVariantForPreset,
  resolveModelConfig,
  resolveModelParam,
  resolveReasoningEffortState,
} from "../LLM/index.ts";
import { EMPTY_FIELD } from "../types/index.ts";
import { TelocityAgentModel } from "./model.ts";
import { DEFAULT_OBSERVATION_MAX_CHARS } from "./templates.ts";

export interface SwePresetControllerOptions {
  paramsKey: string;
  initialReasoningToggle?: boolean;
  initialEffort?: ReasoningEffortValue;
  cliModel?: string;
  cliUrl?: string;
  cliApiKey?: string;
  cliContextWindow?: number;
  cliImageSupport?: boolean;
  defaultChunkSize?: number;
  reloadFromDisk?: boolean;
}

interface ResolvedBuildState {
  llm: LLM;
  modelName: string;
  endpoint: string;
  streaming: boolean;
  preserveReasoning: boolean;
  contextWindow?: number;
  maxObservationChars: number;
  status: RuntimeStatusInfo;
}

/**
 * Owns the preset-to-LLM binding for one interactive SWE session: resolves
 * model, variant, and effort from config, builds the hidden LLM, and pushes
 * every rebuild into the single `TelocityAgentModel` through `updateRuntime`,
 * which is what makes `/r`, `/e`, and `/reload` take effect. Image support and
 * the OpenRouter session id are pinned at construction so a reload cannot
 * change capabilities mid-conversation. Legacy `completions` is rejected
 * because the agent needs native tool calling.
 */
export class SwePresetController implements AgentRuntimeController {
  public readonly model: TelocityAgentModel;

  private readonly paramsKey: string;
  private readonly cliModel?: string;
  private readonly cliUrl?: string;
  private readonly cliApiKey?: string;
  private readonly cliContextWindow?: number;
  private readonly imageSupport: boolean;
  private readonly defaultChunkSize: number;
  private readonly reloadFromDisk: boolean;
  private readonly networkContext: NetworkContext;
  private readonly orSessionId: string;

  private useReasoning: boolean;
  private readonly effortOverrides = new Map<
    "reasoning" | "instruct" | "default",
    ReasoningEffortValue
  >();
  private currentStatus: RuntimeStatusInfo;

  public constructor(options: SwePresetControllerOptions) {
    this.paramsKey = options.paramsKey;
    this.cliModel = options.cliModel;
    this.cliUrl = options.cliUrl;
    this.cliApiKey = options.cliApiKey;
    this.cliContextWindow = options.cliContextWindow;
    this.defaultChunkSize = options.defaultChunkSize ?? 200000;
    this.reloadFromDisk = options.reloadFromDisk ?? true;
    this.networkContext = new NetworkContext();
    this.orSessionId = buildInteractiveSessionId("swe");

    const modelConfig = this.getModelConfig();
    // Pinned once at session creation so /reload and /r cannot mutate prompt capabilities.
    this.imageSupport = options.cliImageSupport
      ? true
      : Boolean(modelConfig.metadata?.imageSupport);
    this.useReasoning = this.resolveInitialReasoning(
      modelConfig,
      !!options.initialReasoningToggle,
    );

    if (options.initialEffort !== undefined) {
      const check = resolveEffortVariantForPreset(
        this.paramsKey,
        modelConfig,
        this.useReasoning,
      );
      if (!check.found) {
        throw createEffortParamNotFoundError(this.paramsKey);
      }
      this.useReasoning = check.useReasoning;
      const targetVariant = this.resolveVariantKey(
        modelConfig,
        this.useReasoning,
      );
      this.effortOverrides.set(targetVariant, options.initialEffort);
    }

    const built = this.buildRuntimeState(modelConfig);
    this.currentStatus = built.status;
    this.model = new TelocityAgentModel({
      llm: built.llm,
      modelName: built.modelName,
      endpoint: built.endpoint,
      paramsKey: this.paramsKey,
      streaming: built.streaming,
      contextWindow: built.contextWindow,
      maxObservationChars: built.maxObservationChars,
      preserveReasoning: built.preserveReasoning,
      imageSupport: this.imageSupport,
    });
  }

  private getModelConfig(): ModelConfig {
    const modelConfig = appConfig.PARAM_CONFIGS[this.paramsKey];
    if (!modelConfig) {
      throw createError(
        simpleTemplate(x.a.s.e.lllm.undefinedParam, {
          ParamKey: this.paramsKey,
        }),
        { code: "UNDEFINED_PARAM" },
      );
    }
    return modelConfig;
  }

  /**
   * Fixed-type presets ignore the toggle. For dual presets the toggle inverts
   * the preset/global default, so `-r`/`--reason` means "the other variant",
   * not "reasoning on".
   */
  private resolveInitialReasoning(
    modelConfig: ModelConfig,
    toggleFlag: boolean,
  ): boolean {
    if (modelConfig.reasoningType === "reason_only") {
      return true;
    }
    if (modelConfig.reasoningType === "instruct_only") {
      return false;
    }
    const defaultReasoning =
      modelConfig.metadata?.defaultReasoning ?? appConfig.DEFAULT_REASONING;
    return defaultReasoning ? !toggleFlag : toggleFlag;
  }

  private resolveVariantKey(
    modelConfig: ModelConfig,
    useReasoning: boolean,
  ): "reasoning" | "instruct" | "default" {
    if (modelConfig.reasoningType === "reason_and_instruct") {
      return useReasoning ? "reasoning" : "instruct";
    }
    return "default";
  }

  /**
   * Rebuilds the LLM from the preset after config was (optionally) re-read.
   * The preset's model params are cloned before effort resolution so the
   * shared `PARAM_CONFIGS` entry stays immutable; the new client keeps the
   * session's network context, pinned image support, and OpenRouter session id.
   */
  private buildRuntimeState(modelConfig: ModelConfig): ResolvedBuildState {
    const { a } = x;

    let effectiveReasoning = this.useReasoning;
    let activeVariant: "reasoning" | "instruct" | "default" = "default";

    if (modelConfig.reasoningType === "reason_and_instruct") {
      activeVariant = effectiveReasoning ? "reasoning" : "instruct";
    } else if (modelConfig.reasoningType === "reason_only") {
      effectiveReasoning = true;
      activeVariant = "default";
    } else {
      effectiveReasoning = false;
      activeVariant = "default";
    }

    const activeConfig = resolveModelConfig(this.paramsKey, effectiveReasoning);
    const activeEffortOverride = this.effortOverrides.get(activeVariant);
    const {
      modelParams: llmModelParams,
      effort,
      effortPaths,
    } = resolveReasoningEffortState(
      structuredClone(activeConfig.model),
      activeEffortOverride,
    );

    const explicitEndpoint: Endpoints | undefined =
      llmModelParams.endpoint || appConfig.ENDPOINT;

    if (explicitEndpoint === "completions") {
      throw createError(
        simpleTemplate(a.s.e.c.swe.unsupportedEndpoint, {
          Endpoint: explicitEndpoint,
        }),
        { code: "UNSUPPORTED_SWE_ENDPOINT" },
      );
    }

    // Reuse Telocity's existing LLM client while disabling translation-only transforms
    // (stripEmpty / markdownBrainRot / grammar / response_format would interfere with tool calls)
    const llmOptions: LLMConfigurableProps = {
      ...llmModelParams,
      networkContext: this.networkContext,
      stripEmpty: false,
      markdownBrainRot: false,
      forceStream: modelConfig.metadata?.forceStream,
      injectORSessionId: modelConfig.metadata?.injectORSessionId,
      chunkSize: this.defaultChunkSize,
      batchSize: 1,
      parallel: 1,
      rpm: resolveModelParam(undefined, llmModelParams.rpm, appConfig.RPM),
      retryDelay: resolveModelParam(
        undefined,
        llmModelParams.retryDelay,
        appConfig.RETRY_DELAY,
      ),
      apiKey: resolveApiKey(this.cliApiKey, llmModelParams.apiKey),
      systemPrompt: EMPTY_FIELD[0],
      prependPrompt: EMPTY_FIELD[0],
      prefill: EMPTY_FIELD[1],
      grammar: [false, ""],
      response_format: [false, { type: "text" }],
      url: this.cliUrl || llmModelParams.url || appConfig.URL,
      allowH2: modelConfig.metadata?.allowH2 ?? llmModelParams.allowH2,
      model: this.cliModel
        ? [true, this.cliModel]
        : llmModelParams.model || [false, ""],
      ...(modelConfig.metadata?.injectORSessionId
        ? { session_id: [true, this.orSessionId] }
        : {}),
    };

    if (explicitEndpoint) {
      llmOptions.endpoint = explicitEndpoint;
    }

    const llm = new LLM(llmOptions);
    const modelName =
      this.cliModel ||
      (llmModelParams.model?.[0] ? llmModelParams.model[1] : this.paramsKey);
    const streaming =
      !llmRuntimeFlags.NO_STREAM || !!modelConfig.metadata?.forceStream;
    const preserveReasoning =
      effectiveReasoning && Boolean(modelConfig.metadata?.preserveReasoning);
    const contextWindow =
      this.cliContextWindow ??
      modelConfig.metadata?.contextWindow ??
      appConfig.SWE?.contextWindow;
    const maxObservationChars =
      appConfig.SWE?.maxObservationChars ?? DEFAULT_OBSERVATION_MAX_CHARS;

    const status: RuntimeStatusInfo = {
      paramsKey: this.paramsKey,
      modelName,
      reasoningType: modelConfig.reasoningType,
      useReasoning: effectiveReasoning,
      preserveReasoning,
      activeVariant,
      effort,
      effortPaths,
      contextWindow,
      imageSupport: this.imageSupport,
    };

    return {
      llm,
      modelName,
      endpoint: explicitEndpoint ?? "",
      streaming,
      preserveReasoning,
      contextWindow,
      maxObservationChars,
      status,
    };
  }

  private commitState(built: ResolvedBuildState): RuntimeStatusInfo {
    this.currentStatus = built.status;
    this.model.updateRuntime({
      llm: built.llm,
      modelName: built.modelName,
      endpoint: built.endpoint,
      paramsKey: this.paramsKey,
      streaming: built.streaming,
      contextWindow: built.contextWindow,
      maxObservationChars: built.maxObservationChars,
      preserveReasoning: built.preserveReasoning,
    });
    return this.currentStatus;
  }

  private async maybeReloadFromDisk(): Promise<void> {
    if (this.reloadFromDisk) {
      await reloadConfig();
    }
  }

  public getStatus(): RuntimeStatusInfo {
    return {
      ...this.currentStatus,
      effortPaths: [...this.currentStatus.effortPaths],
    };
  }

  /**
   * For dual presets this toggles the active variant (`undefined` flips the
   * current one) after reloading config from disk; fixed-type presets are
   * rebuilt unchanged and report `supported: false` instead of throwing.
   */
  public async setReasoning(enabled?: boolean): Promise<ReasoningSwitchResult> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.getModelConfig();

    if (modelConfig.reasoningType !== "reason_and_instruct") {
      const status = this.commitState(this.buildRuntimeState(modelConfig));
      return {
        changed: false,
        supported: false,
        status,
      };
    }

    const previous = this.useReasoning;
    const target = enabled === undefined ? !previous : enabled;
    this.useReasoning = target;

    const status = this.commitState(this.buildRuntimeState(modelConfig));
    return {
      changed: target !== previous,
      supported: true,
      status,
    };
  }

  /**
   * Applies an effort override keyed by the active variant, switching to the
   * reasoning variant when the preset has a reasoning path for it. `reset`
   * clears only the current variant's override, revealing the preset's own
   * effort. A preset with no effort path reports `applied: false`.
   */
  public async setEffort(
    effort: ReasoningEffortValue | "reset",
  ): Promise<EffortSwitchResult> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.getModelConfig();

    if (effort === "reset") {
      const variantKey = this.resolveVariantKey(modelConfig, this.useReasoning);
      this.effortOverrides.delete(variantKey);
      const status = this.commitState(this.buildRuntimeState(modelConfig));
      return {
        applied: true,
        switchedToReasoning: false,
        status,
      };
    }

    const resolution = resolveEffortVariantForPreset(
      this.paramsKey,
      modelConfig,
      this.useReasoning,
    );
    if (!resolution.found) {
      const status = this.commitState(this.buildRuntimeState(modelConfig));
      return {
        applied: false,
        switchedToReasoning: false,
        status,
      };
    }
    this.useReasoning = resolution.useReasoning;
    const switchedToReasoning = resolution.switchedToReasoning;

    const variantKey = this.resolveVariantKey(modelConfig, this.useReasoning);
    this.effortOverrides.set(variantKey, effort);
    const status = this.commitState(this.buildRuntimeState(modelConfig));
    return {
      applied: true,
      switchedToReasoning,
      status,
    };
  }

  /**
   * Re-reads config from disk when `reloadFromDisk` is set, rebuilds the LLM,
   * and returns the new status.
   */
  public async reload(): Promise<RuntimeStatusInfo> {
    await this.maybeReloadFromDisk();
    const modelConfig = this.getModelConfig();
    return this.commitState(this.buildRuntimeState(modelConfig));
  }

  public async shutdown(): Promise<void> {
    await this.networkContext.shutdown();
  }
}
