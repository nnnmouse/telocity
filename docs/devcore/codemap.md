# Core Framework Code Map

Shallow orientation for the reusable CLI framework. Repository rules live in
`AGENTS.md`; getting started and worked examples in `docs/devcore/README.md`;
public API contracts in `docs/devcore/api.md`. Each entry names the file's job
and the invariants worth reading before changing it — not every export.

## Entry and dispatch

- `bin/start.ts` — dev entry (`<name>-dev`), runs TS sources directly and assigns `main()`'s exit code to `process.exitCode`.
- `src/main.ts` — boots config via `configInit`, handles `--version`, resolves top-level aliases and nested `static subcommands` lazily via `applyCommand`, propagates exit codes, and runs registered shutdown hooks in `finally`.
- `src/cmap.ts` — application manifest: lazy alias → command-module registry (`getCommand`), locale metadata/loading (`getLocaleInfoMap`, `loadLocaleData`, bundled `enUS`), and `prepareDefaultConfig` first-run hook.
- `src/index.ts` — package library barrel exporting `cmap`, `libs/core`, and `libs/types`.

## Core library (`src/libs/core/`)

Use these modules through the `src/libs/core/index.ts` barrel rather than editing them for application-specific logic.

- `context.ts` — process-wide `AppStateSingleton` (`x.a` / `x.appState`), OS-specific `STATE_DIR` and locale resolution, `stringifyReadable`, `resolveAsset`, `createError`/`exitOne`, error type guards, `errlog`, `fastHash`, and shutdown hook registry (`registerShutdownHook`/`runShutdownHooks`).
- `config.ts` — live `config` binding, `configInit`, `reloadConfig`, first-run `config.json` creation from `data/config/template.config.json` (via `prepareDefaultConfig`), and single-pass `{{KEY}}` `TEMPLATES` substitution with LF normalization.
- `CLI.ts` — hand-rolled argv parser (`customParseArgs`), `{{ .Key }}` templating (`simpleTemplate`), Unicode/CJK/ANSI-aware wrapping (`wrapText`), aligned/stacked list formatting (`formatAlignedList`), help generation (`generateHelpText`, `generateLocaleList`), progress-aware `log`, ANSI styling helpers, and `readStdin`.
- `utils.ts` — bounded concurrency (`runConcur`), `AbortSignal` racing (`raceWithSignal`), crash-safe writes (`atomicWriteFile`), and ignore-aware glob wrapper (`miniGlob`).
- `validators.ts` — assert-or-throw validators (`V.num`, `V.str`, `V.bool`, `V.getValueFromArray`) and declarative `resolveConfig`.
- `launch.ts` — detached external editor/command launcher with settle-once timeout heuristic (`tryLaunch`, `awaitLaunch`).
- `completions.ts` — recursive completion tree builder (`buildCompletionTree`) and Bash script renderer (`renderBashCompletionScript`) with extensible `DynamicCompletionSources`.
- `wipe.ts` — multi-layer guarded interactive `STATE_DIR` wipe flow (`assertSafeStateDirForWipe`, `wipeStateDirectoryContents`, `executeWipeFlow`).
- `corevendoring/faststringwidth.ts` — vendored merged `fast-string-width` + `fast-string-truncated-width` (widened for zero-width BiDi/ZWJ controls); dual-licensed `MIT OR LicenseRef-MITNC-1.0`.

## Types (`src/libs/types/`)

- `types.ts` — core framework contracts: `AppState`, `BaseAppConfig`, `Command`, `CommandConstructor`, `CommandLoader`, `CommandOptionConfig`, `ValueCompletionKind`, `EnforceUniqueShorts`, `ConfigMap`, `HelpSection`/`GenericHelpSection`, `LanguageStrings`, error and parser types.
- `build-constants.d.ts` — ambient compile-time constant declarations included by `tsconfig.json`.
- `index.ts` — type barrel and application `AppConfig` definition (extends `BaseAppConfig`).

## Built-in commands (`src/commands/`)

Commands are thin: user-facing contracts live in the class JSDoc plus `data/i18n/en-US.json`.

- `helpcommand.ts` — prints generic help (`<app>`, `<app> help`) or walks `getCommand` / `static subcommands` to delegate `<app> help <cmd> [subcmd...]`.
- `configcommand.ts` — multitool root merging core subcommands (`edit`, `lang`, `reset`, `wipe`) with application-specific subcommands from `config/project.ts`.
- `config/editcommand.ts` — prints `STATE_DIR/config.json` and launches `$EDITOR` or the first available fallback editor.
- `config/langcommand.ts` — lists registered locales or persists `STATE_DIR/locale.json`.
- `config/resetcommand.ts` — removes `STATE_DIR/config.json` and `STATE_DIR/locale.json` (requires TTY confirmation or `-f/--force`).
- `config/wipecommand.ts` — interactive TTY-only destructive cleanup of `STATE_DIR` contents via `executeWipeFlow` (no `--force` bypass).
- `config/project.ts` — application-owned registry merged into `config` (empty `{}` in a fresh extraction).
- `hello.ts` — generated starter example command in extracted repositories (demonstrates options, positionals, i18n help, and `simpleTemplate`).

## Data, build, and tooling

- `data/config/template.config.json` — default `config.json` copied into `STATE_DIR` on first run.
- `data/i18n/en-US.json` — canonical English UI strings, error templates, and help definitions; statically bundled in `src/cmap.ts`.
- `build.ts` — esbuild bundler (`bin/start.ts` → `dist/start.js`, `src/index.ts` → `dist/index.js`), optional verbatim `RUNTIME_ASSETS`, and `--sea` mode (disables splitting and externalizes non-`en-US` locale JSON).
- `scripts/atomicwrite.ts` — script-local atomic file writer (no runtime dependency on `src/`).
- `scripts/cleanstrings.ts` — static scan ensuring every `en-US.json` key is referenced in `src/` (exempts `help.generic` and `help.commands.<alias>` from `src/cmap.ts`).
- `scripts/i18nvalidator.ts` — AJV structural validator for `data/i18n/*.json`.
- `scripts/configvalidator.ts` — strict AJV validator for `data/config/template.config.json` mirroring `AppConfig`.
- `scripts/compile_sea.ts` — generates `sea-config.json` from `getLocaleInfoMap()` + `EXTRA_SEA_ASSETS` and invokes `node --build-sea`.
- `scripts/translationschemagenerator.ts` — deterministically sorts/formats `data/i18n/*.json` and emits a strict JSON Schema.
- `scripts/make_project_translations.ts` — generates missing locale overlays from `en-US.json` via `telocity oneshot`.

## Core contracts and environment variables

- **`STATE_DIR`:** `%APPDATA%\<name>` (Windows), `$XDG_CONFIG_HOME/<name>` or `~/.config/<name>` (Linux), `~/Library/Application Support/<name>` (macOS). Created lazily on first `configInit()`.
- **Exit codes:** commands return `0` on success and `1` (or throw) on failure; `createError()` sets `process.exitCode = 1` unless `immediateExitCode: false` or `NODE_ENV=test`.
- **Two template syntaxes:** `simpleTemplate` uses dot-prefixed `{{ .Key }}` (i18n and help); `config.ts` `TEMPLATES` expansion uses bare `{{KEY}}`. Both are single-pass.
- **Environment variables:** `EDITOR` (`config edit`), `LANG` (locale fallback), `NO_COLOR` (presence check; disables ANSI styles), `NODE_ENV=test` (suppresses `exitOne()` side effect), `DEBUG` / `VERBOSE` (prints stack traces on uncaught errors in `main`).

## Tests

- `tests/coretestutils.ts` — core test harness (`initCoreTest`, temp `STATE_DIR` setup/teardown, `withCapturedConsole`, `withInteractiveState`).
- `tests/unit/` — pure unit contracts (`core`, `cmap`, `launch`, `completions`, `cfg.wipe`, `cleanstrings`, `i18n`, `cli-parity`).
- `tests/integration/` — in-process `main(args, false)` runs (`main`, `configcommand`, and `hello` in extracted repos).
- `vitest.config.ts` — explicit `CORE_ISOLATION_SAFE` / `PROJECT_ISOLATION_SAFE` split (`isolate: false` vs `isolate: true`) and v8 coverage floors.
