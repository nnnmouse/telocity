# Code map

Shallow orientation for `telocity`'s first-party code. Repository rules live in
`AGENTS.md`; install/usage in `README.md`. Each entry names the file's job and the
contracts worth reading before changing it — not every export.

## Entry and dispatch

- `bin/start.ts` — dev entry (`telocity-dev`), runs the TS sources directly.
- `src/main.ts` — inits config, scans argv, dispatches the command, runs shutdown hooks, and propagates the command's exit code.
- `src/cmap.ts` — lazy alias → command-module registry; locale metadata/loading; `prepareDefaultConfig` hook.

## Core (`src/libs/core/`)

- `context.ts` — app-state singleton (`x`), `STATE_DIR`/locale resolution, error/log helpers, shutdown hook registry.
- `config.ts` — `config.json` load/create/reload, `{{KEY}}` `TEMPLATES` substitution.
- `CLI.ts` — hand-rolled argv parser, help rendering, `{{ .Key }}` templating, ANSI
  styles, stdin.
- `utils.ts` — bounded concurrency, abort races, atomic writes, glob helper.
- `validators.ts` — declarative validators and `resolveConfig`.
- `launch.ts` — editor-launch heuristic.
- `completions.ts` — recursive completion tree builder and Bash script renderer.
- `wipe.ts` — guarded interactive `STATE_DIR` wipe flow (`config wipe`).

## LLM layer (`src/libs/LLM/`, shared types in `src/libs/types/`)

- `types/LLMTypes.ts` — contract hub: payload shapes, `ConfigParam`/`PromptParam`,
  strategy interfaces, config schema, JSONL exchange.
- `LLM.ts` — one completion's lifecycle: config → payload → request/retry →
  stream/render.
- `LLMNetwork.ts` — H1/H2 transport, `NetworkContext` lifecycle, abort and timers.
- `LLMOutputStreamer.ts` — markdown → inline AST → layout → ANSI renderer.
- `OpenAIStrategy.ts` / `OpenAIStrategyCommons.ts` — chat/completions/responses and SSE
  framing.
- `DeepSeekStrategy.ts` / `OpenRouterStrategy.ts` — provider variants.
- `LLMJSONLCompile.ts` — compile chunks into request lines.
- `LLMJSONLBatcher.ts` — run/resume/status state machine; pid lock with `-F/--force` takeover and torn-tail append repair.
- `LLMIOutils.ts` — file split/merge, JSONL parse/inspect/export.
- `TextUtils.ts` — line chunking and canonical text normalization.
- `TokenCountUtils.ts` — token units and statistics.
- `LLMutils.ts` — preset/variant resolution, i18n lookups, session ids.
- `LLMArgConfig.ts` — option → validator registry.
- `LLMReasoningEffort.ts` — the `-E/--effort` pipeline.
- `runtimeFlags.ts` — `NOMD`/`NO_COLOR`/`TNOSTREAM` terminal output flags.

## Agent (`src/libs/agent/`)

- `agent.ts` — SWE loop, limits, trajectory.
- `session.ts` — preset → LLM/model runtime controller.
- `tools.ts`, `policy.ts`, `interactive.ts`, `types.ts` — the four-file tool contract:
  execution, gating, previews, action union.
- `environment.ts` — shells, subprocesses, Windows/MSYS paths.
- `context.ts` — context managers (full/truncate/compact).
- `model.ts` — API message/tool mapping.
- `images.ts`, `actions.ts`, `templates.ts`, `exceptions.ts` — media, observations,
  prompts, control-flow errors.

## Chat (`src/libs/chat/`)

- `session.ts` — append-only chat log and resume controller.
- `interactive.ts` — REPL, slash commands, image staging.
- `types.ts` — log/record/runtime shapes.

## Commands (`src/commands/`)

- Batch: `batch` (`translate`, `prompt`, `run`, `retry`, `status`, `merge`, `export`).
- Interaction: `oneshot`, `chat`, `swe`.
- Providers/tokens: `openrouter` (`prep`, `run`, `list`, `cancel`, `remove`, `key`, `stats`), `tokens`.
- Files/text/JSON: `txt` (`avg`, `compare`, `merge`, `split`, `strip`), `json` (`diff`, `merge`, `split`).
- Config/reader/scripts/help: `config` (core `edit`, `lang`, `reset`, `wipe` + project `models`, `openrouter` via `src/commands/config/project.ts`), `reader`, `scripts` (`completions`, `reader`, `skill`), `help`.

Commands are thin: the user-facing contract lives in the class JSDoc plus the i18n help
tables.

## Supporting

- `comments/` — per-language comment scanner/stripper.
- `compare/` — text normalization, alignment, rendering.
- `paginatedreader/` — HTML paginator, the `readerCore.ts` pure helpers injected into the client, and the `readerClient.js` browser asset.
- `vendoring/`, `corevendoring/` — forked tokenizer/width code; boundary docs only.
- `scripts/` — dev validation, translation generation (`atomicwrite.ts` backs the destructive tools), mock server, build steps, framework extractor (`extract_framework.ts`).
- `build.ts` — esbuild bundle, verbatim assets, SEA externals.

## Terms and units

- preset (`paramsKey`) vs variant (`default`/`instruct`/`reasoning`); resolution order is
  CLI > preset variant > global config > class default.
- chunk = `chunkSize` input lines; batch = `batchSize` chunks per append; parallel =
  concurrent batches.
- request line vs result line; resume counts any target `custom_id` (failures included);
  `-R` writes a retry file from failed ids.
- `hardTimeout`/`idleTimeout` minutes; `retryDelay` milliseconds; `Retry-After` seconds.
- streaming axes: transport (`isStreaming`/`forceStream`), live rendering
  (`verbose`/`TerminalStreamer`), batch `--stream` (forces `batchSize` 1).
- `STATE_DIR` holds `config.json`, `locale.json`, `models/<name>.bin`, pid/timestamp batch
  locks, and the default trajectory.

## Tests

- `tests/coretestutils.ts` / `tests/testutils.ts` — core harness (state, temp `STATE_DIR`, console capture) and telocity extension (fixtures, `llmFetch` fake).
- `tests/unit/` — pure modules plus strategy/streamer/parser contracts.
- `tests/integration/` — in-process `main()` runs against a temp `STATE_DIR`.
- `tests/data/` — fixtures; see its README for provenance and consumers.
