#!/usr/bin/env node
/**
 * Strict AJV validation for the shipped `data/config/template.config.json`.
 *
 * The schema hand-mirrors `AppConfig` and the `LLMTypes` model/preset types;
 * `additionalProperties: false` makes it the CI tripwire, so a new or renamed
 * key must also land in `LLMTypes`, the template, and `docs/config.md`. On top
 * of shape it checks that every `DEFAULT_MODEL*` names a preset, and that all
 * `PREFIX_REPLACEMENTS` prefix groups carry the same language suffixes as the
 * `CN_` reference group. Only the template is validated (`pnpm confs`, also
 * in `pretest`; exit 1 on an unreadable or invalid file); user configs never
 * pass through here.
 */
import type { ErrorObject } from "ajv";

import Ajv from "ajv";
import { readFile } from "node:fs/promises";

import type { AppConfig } from "../src/libs/types/index.ts";

import {
  OPENROUTER_BATCH_ENDPOINTS,
  VALID_REASONING_EFFORT_VALUES,
} from "../src/libs/types/index.ts";

const definitions = {
  stringParam: {
    type: "array",
    items: [{ type: "boolean" }, { type: "string" }],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  numberParam: {
    type: "array",
    items: [{ type: "boolean" }, { type: "number" }],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  booleanParam: {
    type: "array",
    items: [{ type: "boolean" }, { type: "boolean" }],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  objectParam: {
    type: "array",
    items: [{ type: "boolean" }, { type: "object" }],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  stringArrayParam: {
    type: "array",
    items: [
      { type: "boolean" },
      {
        type: "array",
        items: { type: "string" },
      },
    ],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  responseFormatParam: {
    type: "array",
    items: [
      { type: "boolean" },
      {
        type: "object",
        anyOf: [
          {
            type: "object",
            properties: {
              type: { enum: ["text", "json_object"] },
            },
            required: ["type"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              type: { const: "json_schema" },
              json_schema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  description: { type: "string" },
                  schema: { type: "object" },
                  strict: { type: "boolean" },
                },
                required: ["name", "schema"],
                additionalProperties: false,
              },
            },
            required: ["type", "json_schema"],
            additionalProperties: false,
          },
          {
            type: "object",
          },
        ],
      },
    ],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  reasoningEffortParam: {
    type: "array",
    items: [
      { type: "boolean" },
      { type: "string", enum: [...VALID_REASONING_EFFORT_VALUES] },
    ],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  thinkingParam: {
    type: "array",
    items: [
      { type: "boolean" },
      {
        type: "object",
        properties: {
          type: { enum: ["enabled", "disabled"] },
        },
        required: ["type"],
        additionalProperties: false,
      },
    ],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  promptParam: {
    oneOf: [
      {
        type: "array",
        items: [{ type: "boolean" }, { type: "string" }],
        minItems: 2,
        maxItems: 2,
        additionalItems: false,
      },
      {
        type: "array",
        items: [{ type: "boolean" }, { type: "string" }, { type: "string" }],
        minItems: 3,
        maxItems: 3,
        additionalItems: false,
      },
    ],
  },
  providerParam: {
    type: "array",
    items: [
      { type: "boolean" },
      {
        type: "object",
        properties: {
          order: {
            type: "array",
            items: { type: "string" },
          },
          allow_fallbacks: { type: "boolean" },
          require_parameters: { type: "boolean" },
          data_collection: { type: "string", enum: ["allow", "deny"] },
          zdr: { type: "boolean" },
          enforce_distillable_text: { type: "boolean" },
          only: {
            type: "array",
            items: { type: "string" },
          },
          ignore: {
            type: "array",
            items: { type: "string" },
          },
          quantizations: {
            type: "array",
            items: { type: "string" },
          },
          sort: {
            oneOf: [
              { type: "string", enum: ["price", "throughput", "latency"] },
              {
                type: "object",
                properties: {
                  by: {
                    type: "string",
                    enum: ["price", "throughput", "latency"],
                  },
                  partition: { type: "string", enum: ["model", "none"] },
                },
                required: ["by"],
                additionalProperties: false,
              },
            ],
          },
          preferred_min_throughput: {
            oneOf: [
              { type: "number" },
              {
                type: "object",
                properties: {
                  p50: { type: "number" },
                  p75: { type: "number" },
                  p90: { type: "number" },
                  p99: { type: "number" },
                },
                additionalProperties: false,
              },
            ],
          },
          preferred_max_latency: {
            oneOf: [
              { type: "number" },
              {
                type: "object",
                properties: {
                  p50: { type: "number" },
                  p75: { type: "number" },
                  p90: { type: "number" },
                  p99: { type: "number" },
                },
                additionalProperties: false,
              },
            ],
          },
          max_price: {
            type: "object",
            properties: {
              prompt: { type: "number" },
              completion: { type: "number" },
              request: { type: "number" },
              image: { type: "number" },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    ],
    minItems: 2,
    maxItems: 2,
    additionalItems: false,
  },
  configMetadata: {
    type: "object",
    properties: {
      helptext_key: { type: "string" },
      stripTags: {
        type: "object",
        properties: {
          start: { type: "string" },
          end: { type: "string" },
        },
        required: ["start", "end"],
        additionalProperties: false,
      },
      display: { type: "boolean" },
      localJSONL: { type: "boolean" },
      defaultReasoning: { type: "boolean" },
      stripEmpty: { type: "boolean" },
      markdownBrainRot: { type: "boolean" },
      substitutionPrefix: { type: "string" },
      forceStream: { type: "boolean" },
      injectORSessionId: { type: "boolean" },
      allowH2: { type: "boolean" },
      contextWindow: { type: "integer", minimum: 1 },
      preserveReasoning: { type: "boolean" },
      imageSupport: { type: "boolean" },
      orBatch: {
        type: "object",
        properties: {
          model: { type: "string", minLength: 1 },
          endpoint: {
            type: "string",
            enum: [...OPENROUTER_BATCH_ENDPOINTS],
          },
          provider: {
            type: "object",
            properties: {
              only: {
                type: "array",
                items: { type: "string", minLength: 1 },
              },
              allow_fallbacks: { type: "boolean" },
            },
            additionalProperties: false,
          },
          callback_url: { type: "string", format: "uri" },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  configModelParams: {
    type: "object",
    properties: {
      chunkSize: { type: "number", minimum: 1 },
      batchSize: { type: "number", minimum: 1 },
      parallel: { type: "number", minimum: 1 },
      url: { type: "string", format: "uri" },
      endpoint: {
        type: "string",
        enum: [
          "chatcompletions",
          "deepseek",
          "responses",
          "completions",
          "openrouter-chat",
          "openrouter-responses",
        ],
      },
      apiKey: { type: "string" },
      rpm: { type: "number", minimum: 1 },
      retryDelay: { type: "number", minimum: 1 },
      maxAttempts: { type: "number", minimum: 1 },
      maxFail: { type: "number", minimum: 0 },
      tempValues: {
        type: "array",
        items: { type: "number", minimum: 0, maximum: 2 },
      },
      hardTimeout: { type: "number", minimum: 0.1 },
      idleTimeout: { type: "number", minimum: 0.001 },
      stripEmpty: { type: "boolean" },
      markdownBrainRot: { type: "boolean" },
      failureMeansDeath: { type: "boolean" },
      allowH2: { type: "boolean" },

      model: { $ref: "#/definitions/stringParam" },
      temperature: { $ref: "#/definitions/numberParam" },
      top_p: { $ref: "#/definitions/numberParam" },
      top_k: { $ref: "#/definitions/numberParam" },
      presence_penalty: { $ref: "#/definitions/numberParam" },
      seed: { $ref: "#/definitions/numberParam" },

      reasoning_effort: { $ref: "#/definitions/reasoningEffortParam" },
      thinking: { $ref: "#/definitions/thinkingParam" },
      enable_thinking: { $ref: "#/definitions/booleanParam" },
      chat_template_kwargs: { $ref: "#/definitions/objectParam" },
      reasoning: { $ref: "#/definitions/objectParam" },
      include: { $ref: "#/definitions/stringArrayParam" },
      response_format: { $ref: "#/definitions/responseFormatParam" },
      grammar: { $ref: "#/definitions/stringParam" },
      provider: { $ref: "#/definitions/providerParam" },
      thinking_budget_tokens: { $ref: "#/definitions/numberParam" },
      reasoning_control: { $ref: "#/definitions/booleanParam" },
      max_tokens: { $ref: "#/definitions/numberParam" },
    },
    additionalProperties: false,
  },
  configPrompt: {
    type: "object",
    properties: {
      defSys: { $ref: "#/definitions/promptParam" },
      defPrep: { $ref: "#/definitions/promptParam" },
      defPrefill: { $ref: "#/definitions/promptParam" },
    },
    minProperties: 1,
    additionalProperties: false,
  },
  configModelVariant: {
    type: "object",
    properties: {
      prompt: { $ref: "#/definitions/configPrompt" },
      model: { $ref: "#/definitions/configModelParams" },
    },
    required: ["model"],
    additionalProperties: false,
  },
  instructOnlyModelConfig: {
    type: "object",
    properties: {
      reasoningType: { const: "instruct_only" },
      metadata: { $ref: "#/definitions/configMetadata" },
      default: { $ref: "#/definitions/configModelVariant" },
    },
    required: ["reasoningType", "default"],
  },
  reasonOnlyModelConfig: {
    type: "object",
    properties: {
      reasoningType: { const: "reason_only" },
      metadata: { $ref: "#/definitions/configMetadata" },
      default: { $ref: "#/definitions/configModelVariant" },
    },
    required: ["reasoningType", "default"],
  },
  reasonAndInstructModelConfig: {
    type: "object",
    properties: {
      reasoningType: { const: "reason_and_instruct" },
      metadata: { $ref: "#/definitions/configMetadata" },
      instruct: { $ref: "#/definitions/configModelVariant" },
      reasoning: { $ref: "#/definitions/configModelVariant" },
    },
    required: ["reasoningType", "instruct", "reasoning"],
  },
  sweConfig: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["confirm", "yolo", "human"] },
      stepLimit: { type: "integer", minimum: 0 },
      costLimit: { type: "number", minimum: 0 },
      wallTimeLimitSeconds: { type: "integer", minimum: 0 },
      timeout: { type: "number", exclusiveMinimum: 0 },
      maxConsecutiveFormatErrors: { type: "integer", minimum: 0 },
      contextMode: { type: "string", enum: ["full", "truncate", "compact"] },
      contextWindow: { type: "integer", minimum: 1 },
      contextThreshold: { type: "number", exclusiveMinimum: 0, maximum: 1 },
      contextKeepRatio: { type: "number", exclusiveMinimum: 0, maximum: 1 },
      maxObservationChars: { type: "integer", minimum: 1 },
      confirmExit: { type: "boolean" },
      shell: { type: "string" },
      outputPath: { type: "string" },
      systemTemplate: { type: "string" },
      instanceTemplate: { type: "string" },
      extraInstructions: { type: "string" },
      platformInstructions: {
        type: "object",
        properties: {
          win32: { type: "string" },
          linux: { type: "string" },
          darwin: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
} as const;

const appConfigSchema = {
  type: "object",
  properties: {
    DEFAULT_MODEL: { type: "string", minLength: 1 },
    DEFAULT_MODEL_BT: { type: "string", minLength: 1 },
    DEFAULT_MODEL_BP: { type: "string", minLength: 1 },
    DEFAULT_MODEL_OS: { type: "string", minLength: 1 },
    DEFAULT_MODEL_SWE: { type: "string", minLength: 1 },
    DEFAULT_MODEL_CHAT: { type: "string", minLength: 1 },
    DEFAULT_REASONING: { type: "boolean" },
    HARD_TIMEOUT: { type: "number", minimum: 0.1 },
    IDLE_TIMEOUT: { type: "number", minimum: 0.001 },
    CHUNK_SIZE: { type: "number", minimum: 1 },
    BATCH_SIZE: { type: "number", minimum: 1 },
    PARALLEL: { type: "number", minimum: 1 },
    URL: { type: "string", format: "uri" },
    ENDPOINT: {
      type: "string",
      enum: [
        "chatcompletions",
        "deepseek",
        "responses",
        "completions",
        "openrouter-chat",
        "openrouter-responses",
      ],
    },
    RPM: { type: "number", minimum: 1 },
    MAX_FAIL: { type: "number", minimum: 0 },
    RETRY_DELAY: { type: "number", minimum: 1 },
    SOURCE_LANGUAGE: { type: "string" },
    TARGET_LANGUAGE: { type: "string" },
    TEMPLATES: {
      type: "object",
      patternProperties: {
        "^.+$": { type: "string" },
      },
    },
    PREFIX_REPLACEMENTS: {
      type: "object",
      patternProperties: {
        "^.+$": { type: "string" },
      },
      additionalProperties: false,
    },
    PARAM_CONFIGS: {
      type: "object",
      patternProperties: {
        "^.+$": {
          type: "object",
          oneOf: [
            { $ref: "#/definitions/instructOnlyModelConfig" },
            { $ref: "#/definitions/reasonOnlyModelConfig" },
            { $ref: "#/definitions/reasonAndInstructModelConfig" },
          ],
          discriminator: { propertyName: "reasoningType" },
        },
      },
      additionalProperties: false,
    },
    SWE: { $ref: "#/definitions/sweConfig" },
    VERSION: { type: "integer", minimum: 1 },
    FAILURE_MEANS_DEATH: { type: "boolean" },
  },
  required: [
    "DEFAULT_MODEL",
    "DEFAULT_REASONING",
    "HARD_TIMEOUT",
    "IDLE_TIMEOUT",
    "CHUNK_SIZE",
    "BATCH_SIZE",
    "PARALLEL",
    "URL",
    "ENDPOINT",
    "RPM",
    "MAX_FAIL",
    "RETRY_DELAY",
    "SOURCE_LANGUAGE",
    "TARGET_LANGUAGE",
    "TEMPLATES",
    "PARAM_CONFIGS",
    "VERSION",
  ],
  additionalProperties: false,
  definitions,
} as const;

const ajv = new Ajv.default({
  allErrors: true,
  strict: true,
  discriminator: true,
});

// No ajv-formats dependency: `format: "uri"` is a Node `URL` parse check.
ajv.addFormat("uri", (data: string) => {
  try {
    new URL(data);
    return true;
  } catch {
    return false;
  }
});

const validate = ajv.compile<AppConfig>(appConfigSchema);

type ValidationResult =
  | { isValid: true; data: AppConfig }
  | { isValid: false; errors: typeof validate.errors };

/**
 * Keeps the `PREFIX_REPLACEMENTS` matrix rectangular: keys are split at the
 * first underscore into a locale prefix (`EN`, `CN`, ...) and a language
 * suffix, and every prefix must expose the same suffixes as the `CN_`
 * reference group. A missing suffix means that prefix has no language-name
 * template (`resolveLanguageName` in `LLMutils` builds keys as
 * `<PREFIX>_<language>`).
 */
function validatePrefixReplacements(config: AppConfig): ErrorObject[] {
  const errors: ErrorObject[] = [];
  const replacements = config.PREFIX_REPLACEMENTS;
  if (!replacements) {
    return errors;
  }

  // Group keys by the part before the first underscore
  const groups: Record<string, Set<string>> = {};
  for (const key of Object.keys(replacements)) {
    const underscoreIdx = key.indexOf("_");
    if (underscoreIdx === -1) {
      errors.push({
        instancePath: "/PREFIX_REPLACEMENTS",
        schemaPath: "#/properties/PREFIX_REPLACEMENTS/patternProperties",
        keyword: "custom",
        params: { key },
        message: `Invalid PREFIX_REPLACEMENTS key "${key}": missing underscore separator`,
      });
      continue;
    }
    const prefix = key.substring(0, underscoreIdx);
    const suffix = key.substring(underscoreIdx + 1);
    if (!groups[prefix]) groups[prefix] = new Set();
    groups[prefix].add(suffix);
  }

  const referencePrefix = "CN";
  const referenceSet = groups[referencePrefix];
  if (!referenceSet) {
    errors.push({
      instancePath: "/PREFIX_REPLACEMENTS",
      schemaPath: "#/properties/PREFIX_REPLACEMENTS",
      keyword: "custom",
      params: { referencePrefix },
      message: `Reference prefix "${referencePrefix}_" not found in PREFIX_REPLACEMENTS`,
    });
    return errors;
  }

  for (const [prefix, suffixSet] of Object.entries(groups)) {
    if (prefix === referencePrefix) continue;
    if (suffixSet.size !== referenceSet.size) {
      errors.push({
        instancePath: "/PREFIX_REPLACEMENTS",
        schemaPath: "#/properties/PREFIX_REPLACEMENTS",
        keyword: "custom",
        params: {
          prefix,
          expectedSize: referenceSet.size,
          actualSize: suffixSet.size,
        },
        message: `Prefix "${prefix}_" has ${suffixSet.size} suffixes, but "${referencePrefix}_" has ${referenceSet.size}. All suffix sets must be identical.`,
      });
      continue;
    }
    for (const suffix of suffixSet) {
      if (!referenceSet.has(suffix)) {
        errors.push({
          instancePath: "/PREFIX_REPLACEMENTS",
          schemaPath: "#/properties/PREFIX_REPLACEMENTS",
          keyword: "custom",
          params: { prefix, suffix, referencePrefix },
          message: `Prefix "${prefix}_" contains extra suffix "${suffix}" that is not present in "${referencePrefix}_"`,
        });
      }
    }
    for (const suffix of referenceSet) {
      if (!suffixSet.has(suffix)) {
        errors.push({
          instancePath: "/PREFIX_REPLACEMENTS",
          schemaPath: "#/properties/PREFIX_REPLACEMENTS",
          keyword: "custom",
          params: { prefix, suffix, referencePrefix },
          message: `Prefix "${prefix}_" is missing suffix "${suffix}" which is present in "${referencePrefix}_"`,
        });
      }
    }
  }

  return errors;
}

function validateDefaultModels(config: AppConfig): ErrorObject[] {
  const errors: ErrorObject[] = [];
  const defaultFields = [
    "DEFAULT_MODEL",
    "DEFAULT_MODEL_BT",
    "DEFAULT_MODEL_BP",
    "DEFAULT_MODEL_OS",
    "DEFAULT_MODEL_SWE",
    "DEFAULT_MODEL_CHAT",
  ] as const;

  for (const field of defaultFields) {
    const presetKey = config[field];
    if (presetKey === undefined) continue;
    if (
      !Object.prototype.hasOwnProperty.call(config.PARAM_CONFIGS, presetKey)
    ) {
      errors.push({
        instancePath: `/${field}`,
        schemaPath: `#/properties/${field}`,
        keyword: "custom",
        params: { field, presetKey },
        message: `${field} references unknown preset "${presetKey}" not found in PARAM_CONFIGS`,
      });
    }
  }

  return errors;
}

/**
 * Validates a config object: AJV shape first, then the semantic checks above.
 * Exported for the test suite, which pins both acceptance and rejection.
 * Semantic errors are returned only for schema-valid input; schema failures
 * return AJV's error list instead.
 */
export function validateConfig(data: unknown): ValidationResult {
  if (isAppConfig(data)) {
    // Run custom semantic checks on default models and PREFIX_REPLACEMENTS
    const semanticErrors = [
      ...validateDefaultModels(data),
      ...validatePrefixReplacements(data),
    ];
    if (semanticErrors.length > 0) {
      return {
        isValid: false,
        errors: semanticErrors,
      };
    }
    return {
      isValid: true,
      data,
    };
  }
  return {
    isValid: false,
    errors: validate.errors,
  };
}

function isAppConfig(data: unknown): data is AppConfig {
  return validate(data);
}

async function main() {
  console.log("Attempting to validate 'config.json'...");

  try {
    const configPath = "./data/config/template.config.json";
    const fileContent = await readFile(configPath, "utf-8");
    const configData: unknown = JSON.parse(fileContent);

    const result = validateConfig(configData);

    if (result.isValid) {
      console.log("\nConfiguration is valid!");
      console.log(`Default Model: ${result.data.DEFAULT_MODEL}`);
      const perCommandDefaults = [
        result.data.DEFAULT_MODEL_BT
          ? `bt=${result.data.DEFAULT_MODEL_BT}`
          : null,
        result.data.DEFAULT_MODEL_BP
          ? `bp=${result.data.DEFAULT_MODEL_BP}`
          : null,
        result.data.DEFAULT_MODEL_OS
          ? `os=${result.data.DEFAULT_MODEL_OS}`
          : null,
        result.data.DEFAULT_MODEL_SWE
          ? `swe=${result.data.DEFAULT_MODEL_SWE}`
          : null,
        result.data.DEFAULT_MODEL_CHAT
          ? `chat=${result.data.DEFAULT_MODEL_CHAT}`
          : null,
      ].filter((entry): entry is string => entry !== null);
      if (perCommandDefaults.length > 0) {
        console.log(`Command Default Models: ${perCommandDefaults.join(", ")}`);
      }
    } else {
      console.error("\nConfiguration is invalid. Errors:");
      console.error(JSON.stringify(result.errors, null, 2));
      process.exit(1);
    }
  } catch (err) {
    console.error(
      "An error occurred while reading or parsing the config file:",
      err,
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
