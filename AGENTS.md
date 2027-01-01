# AGENTS.md

Repository rules for `telocity` (strict TypeScript CLI, ESM, Node.js, pnpm).

## Architecture & Workflow

- Orientation: read `docs/devtelocity/codemap.md` when editing `telocity`; reusable core framework docs live in `docs/devcore/`.
- Small, clear edits: execute directly. Non-trivial/architectural changes: propose a brief plan first; push back if a requested design is overly complex, redundant, or misplaced (e.g., global logic in a strategy leaf instead of the orchestration layer).
- Favor first-class refactors over bolted-on compatibility hacks; delete dead/legacy code unless backwards compatibility is requested.
- Do not commit or push unless explicitly asked.

## TypeScript & Lint

- Follow `tsconfig.json` strict settings: `strict`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, `noImplicitOverride`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions` (keep `.ts` extensions on relative imports).
- No `any`: explicit types, unions, generics, narrowing, or `unknown`. `as Type` casts only at untyped boundaries (e.g., `JSON.parse`).
- Single-file types stay local; shared types in `src/libs/types/`.
- Config type changes (`LLMConfigurableProps` etc.): declare resolved fields statically and sync concrete classes (`LLM`, `LLMJSONLBatcher`, …) and strategy `supportedParams`.
- Respect `oxlint` (`no-explicit-any`, `require-await`, `prefer-const`, `no-unused-vars`, `preserve-caught-error`).

## Repo Conventions

- **Global state:** access via `x.a` / `x.appState`.
- **Templating:** `simpleTemplate(template, data)` with dot-prefixed `{{ .VariableName }}` (never omit the dot). Exception: `renderAgentTemplate()` (`src/libs/agent/templates.ts`) also accepts `{{ key }}`.
- **i18n:** user-facing CLI strings/errors via `appState.s` keys, never hardcoded. Default to editing `data/i18n/en-US.json` (other locales are normally generated via `scripts/make_project_translations.ts`; edit them directly only if asked). Run `pnpm schema` when keys change.
- **Commands & `config` subcommands:** register top-level commands in `src/cmap.ts` (`getCommand`) and keep `data/i18n/en-US.json` (`help.generic.commandDescriptions`, `help.commands.<alias>`) in sync. Keep reusable `config` subcommands (`edit`, `lang`, `reset`, `wipe`) in `src/commands/configcommand.ts` and register project-specific ones in `src/commands/config/project.ts`.
- **Config:** keep `src/libs/types/LLMTypes.ts`, `scripts/configvalidator.ts`, `data/config/template.config.json`, and `docs/config.md` in sync.
- **Shutdown cleanup:** register process-wide resource teardown via `registerShutdownHook()` (`src/libs/core/context.ts`) instead of importing subsystems into `src/main.ts`.
- **Core framework & extractor:** when editing core framework files (`src/libs/core/`, `src/libs/types/types.ts`, `src/main.ts`, `src/commands/helpcommand.ts`, `src/commands/configcommand.ts`, core `config` subcommands, core tests, core `en-US.json` keys, or `docs/devcore/`), keep `docs/devcore/` and `scripts/extract_framework.ts` in sync and run `pnpm test:extract` (excluded from default test scripts).
- **telocity SWE agent source code:** (`AgentAction` union in `src/libs/agent/types.ts`, execution in `tools.ts`, gating in `policy.ts`, previews in `interactive.ts`). Keep all four in sync when changing tools.
- **Agent skill export:** keep `src/commands/scripts/skillcommand.ts` (`telocity scripts skill`) in sync whenever a command's behavior, flags, or positionals change.
- **Exit codes:** a command that reports failure must `return 1` (or throw); `main` and `bin/start.ts` now propagate that code. Treat every `return 1` path as a real process failure and keep tests aligned with it.
- **Reader client:** `readerClient.js` ships as a classic inline script. Add pure, DOM-free helpers to `readerCore.ts` and inject them through `preprocessPaginator` markers (never imports); render host-provided book titles with `textContent`.
- **Batch lock:** `batch run` / `batch retry` write `{pid, startedAt, token}` into `<hash>.lock`. A dead/legacy lock is recovered, a live one refuses the run, and `-F/--force` takes over explicitly; `close()` unlinks only a lock that still carries this run's pid/timestamp/token.
- **`batch prompt` prompts:** `batch prompt` deliberately ignores the preset's `defPrep` (presets carry translation templates); its instruction comes from `-i/--prompt` or `-S/--pselector`.

## Third-Party Code & Licensing

- **Derivative/vendored library files (including modifications):** dual-/multi-license under the original permissive license(s) (MIT, Apache-2.0, etc.) `OR LicenseRef-MITNC-1.0` with an SPDX file header (add `MITNC-1.0` only when compatible with upstream terms), honoring the spirit of giving improvements back unencumbered. Non-derivative code (CLI commands, orchestration, unrelated modules) stays solely under `LICENSE` (`MITNC-1.0`, no header). Keep `NOTICE` and `README.md` credits matched to exact file-level provenance.
- **Copyleft ban:** never vendor, fork, or incorporate GPL/LGPL/AGPL (or similarly restrictive copyleft) code into the repo — push back immediately even if asked. Unvendored LGPL packages in `package.json` `devDependencies` are acceptable.

## Documentation Comments

- Explain what the code cannot: the contract or invariant, the non-obvious why
  (platform quirk, ordering, retry/abort semantics), a domain term, or a hazard.
  Do not restate what the code already says.
- Prose JSDoc for exported and non-obvious symbols; `//` only for a local
  surprise. Skip `@param`/`@returns` that repeat the signature; use `@throws`
  only for surprising failures.
- Module headers only when the name does not tell the story (state machines,
  parsers, batch/resume protocols) — not barrels, trivial commands, or vendored
  algorithm dumps.
- Prefer symbol names over line numbers, and update the comment with the
  behavior. A stale comment is worse than none.
- Vendored forks get one header: upstream origin and what diverged here.

## Testing Conventions

- Tests are contracts: pin the behavior, invariant, or named hazard a change
  protects. Every behavior fix ships a regression test that fails without it.
- Integration tests drive `main(args, false)` in-process against a temp
  `STATE_DIR` and capture output with `withCapturedConsole`; never touch the
  real profile. The harness and its invariants live in `tests/coretestutils.ts`
  (core) and `tests/testutils.ts` (LLM/fixtures).
- Keep tests offline and deterministic through the existing seams: mocked
  `llmFetch`, scripted model/UI doubles, `LocalEnvironment.execute` stubs. No
  real network or shell in tests.
- Prefer node-testable modules. There is no DOM/IndexedDB harness: browser
  decisions belong in injected pure helpers (see `readerCore.ts`), while DOM
  glue stays a manual smoke check.
- Isolation is audited, not assumed: only files on `ISOLATION_SAFE` in
  `vitest.config.ts` share a process. Check that header before adding one;
  default to the isolated project.
- Fixtures and goldens live in `tests/data` (provenance and consumers in its
  README); use `initTest()`/`SOURCE_FILE`, and change goldens deliberately.
- Name and comment the trap (EOF vs empty input, torn append, same-length edit,
  lock recovery), not the assertion syntax. Run the targeted file while
  iterating, the full suite before finishing; coverage floors are ratchets.

## Validation & Build

After edits, run: `pnpm fmt`, `pnpm clean:strings`, `pnpm typecheck`, `pnpm lint`, `pnpm i18ns`, `pnpm confs`, `pnpm exec cross-env TDEVELOPER=1 vitest run` (targeted files while iterating).
Rebuild JS artifacts with `pnpm build:esbuild` — not `pnpm build`/`rimraf dist` if `dist/telocity.exe` must be preserved.
