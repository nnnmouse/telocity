# Core Framework API Reference

Reference documentation for the reusable CLI framework APIs intended to be
**imported and called** by application commands, libraries, and tests.

All runtime exports are re-exported from `src/libs/core/index.ts` (published as
`<pkg>/core`), shared type contracts from `src/libs/types/index.ts` (published
as `<pkg>/types`), and core test helpers from `tests/coretestutils.ts`.

---

## Table of Contents

1. [Application State & Lifecycle](#1-application-state--lifecycle)
2. [Errors, Exit Codes & Type Guards](#2-errors-exit-codes--type-guards)
3. [Logging, Assets & Hashing](#3-logging-assets--hashing)
4. [Configuration Management](#4-configuration-management)
5. [Argument Parsing & Command Contracts](#5-argument-parsing--command-contracts)
6. [Templating, Wrapping, Help & Styling](#6-templating-wrapping-help--styling)
7. [Declarative Validation & Config Resolution](#7-declarative-validation--config-resolution)
8. [Concurrency, Signals & Filesystem Utilities](#8-concurrency-signals--filesystem-utilities)
9. [External Process Launching](#9-external-process-launching)
10. [Shell Completion Generation](#10-shell-completion-generation)
11. [Guarded State-Directory Wipe](#11-guarded-state-directory-wipe)
12. [Core Test Harness](#12-core-test-harness)

---

## 1. Application State & Lifecycle

Source: `src/libs/core/context.ts`, `src/libs/types/types.ts`

### `x` (`x.a` / `x.appState`)

```ts
export const x: {
  readonly appState: AppStateSingleton;
  readonly a: AppStateSingleton;
};
```

Canonical accessor for the initialized `AppStateSingleton`. `x.a` and
`x.appState` are identical getters. Accessing either before
`AppStateSingleton.init()` (called automatically by `configInit()` in `main()`)
throws an `Error`.

### `AppStateSingleton` / `AppState`

Process-wide metadata, localization state, Intl segmenters, and formatting
helpers.

```ts
class AppStateSingleton implements AppState {
  static getInstance(): AppStateSingleton;
  static init(isInteractive: boolean): Promise<AppStateSingleton>;
}
```

`init(isInteractive)` is deliberately asymmetric:

- `init(true)` throws if an instance already exists (guards against double
  boot in production CLI runs).
- `init(false)` returns the existing instance idempotently (allows in-process
  test runs to call `main(args, false)` repeatedly).

#### Properties

| Property                | Type                  | Mutability | Description                                                                                 |
| ----------------------- | --------------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `P_NAME`                | `string`              | readonly   | Package name from `package.json`.                                                           |
| `P_VERSION`             | `string`              | readonly   | Package version from `package.json`.                                                        |
| `P_URL`                 | `string`              | readonly   | Repository URL from `package.json` (defaults to `""`).                                      |
| `HOME_DIR`              | `string`              | readonly   | User home directory (`os.homedir()`).                                                       |
| `STATE_DIR`             | `string`              | readonly   | Per-OS application state directory computed from `P_NAME`.                                  |
| `isInteractive`         | `boolean`             | readonly   | Whether interactive TTY prompts are permitted.                                              |
| `LIST_INDENT_WIDTH`     | `number`              | readonly   | Default list indentation width (`2`).                                                       |
| `TERMINAL_WIDTH`        | `number`              | readonly   | Default help/text wrap width (`80`).                                                        |
| `SEPARATOR`             | `string`              | readonly   | Default separator for `generateLocaleList` (`" - "`).                                       |
| `supportedLocaleSet`    | `Set<string>`         | readonly   | Registered BCP-47 locale keys from `getLocaleInfoMap()`.                                    |
| `languageToLocaleMap`   | `Map<string, string>` | readonly   | Base language tag → default registered locale map.                                          |
| `s`                     | `LanguageStrings`     | readonly   | Active localized string table (base `en-US` with active locale overlaid).                   |
| `segmenter`             | `Intl.Segmenter`      | readonly   | Grapheme-granularity segmenter for the active locale.                                       |
| `wordSegmenter`         | `Intl.Segmenter`      | readonly   | Word-granularity segmenter for the active locale.                                           |
| `collator`              | `Intl.Collator`       | readonly   | Base-sensitivity collator for the active locale.                                            |
| `hasActiveProgressLine` | `boolean`             | read/write | Set `true` while writing an inline `\r` progress line so `log()`/`errlog()` clear it first. |

#### Methods

- **`getStateDirPath(appName: string): string`** — Computes the per-OS state
  path (`%APPDATA%\<name>`, `$XDG_CONFIG_HOME/<name>` or `~/.config/<name>`,
  `~/Library/Application Support/<name>`, or `~/.<name>` with a warning on
  other platforms). Does not create the directory.
- **`getUserLocale(): Promise<string | null>`** — Reads `STATE_DIR/locale.json`
  and returns its `locale` if valid; returns `null` if missing, unreadable, or
  unsupported.
- **`isValidLocale(locale: string): boolean`** — Returns whether `locale` is
  present in `supportedLocaleSet`.
- **`findBestSupportedLocale(localeString: string | undefined | null): string | null`** —
  Normalizes POSIX locale values (drops `.codeset`, converts `_` to `-`),
  checks for an exact match, and falls back to the base language's default
  registered locale.
- **`getLocale(): Promise<string>`** — Resolves locale in order:
  `STATE_DIR/locale.json` → `process.env["LANG"]` → `"en-US"`.
- **`stringifyReadable(obj: unknown, maxLength?: number, indent?: number): string`** —
  Formats JSON-representable values compactly on one line while within
  `maxLength` (default `TERMINAL_WIDTH`), expanding with `indent` spaces
  (default `2`) when wider. Drops `undefined` object keys and converts
  `undefined` array slots to `null`.

### Shutdown Hooks

```ts
export function registerShutdownHook(hook: () => void): void;
export function unregisterShutdownHook(hook: () => void): void;
export function runShutdownHooks(): void;
```

Subsystems that hold process-wide resources (connection pools, sockets, file
handles, background timers) register synchronous teardown callbacks with
`registerShutdownHook()`. `main()` invokes `runShutdownHooks()` in its
`finally` block. Each hook runs best-effort: an exception in one hook is
swallowed so remaining hooks still execute.

```ts
import { registerShutdownHook } from "../libs/core/index.ts";

let pool: ResourcePool | null = null;

export function getPool(): ResourcePool {
  if (!pool) {
    pool = new ResourcePool();
    registerShutdownHook(() => {
      pool?.close();
      pool = null;
    });
  }
  return pool;
}
```

---

## 2. Errors, Exit Codes & Type Guards

Source: `src/libs/core/context.ts`, `src/libs/types/types.ts`

### `createError(message, options?)`

```ts
export interface CreateErrorOptions {
  cause?: unknown;
  code?: string;
  immediateExitCode?: boolean; // default: true
}

export function createError(
  message: string,
  options?: CreateErrorOptions,
): Error;
```

Constructs an `Error` carrying `.code` and `.cause`.

- If `options.code` is omitted and `options.cause` is a `NodeError` with a
  string `.code`, that code is inherited.
- **`immediateExitCode` hazard:** defaults to `true`, which immediately calls
  `exitOne()` when the error is constructed — even if a caller catches and
  recovers from it. Pass `{ immediateExitCode: false }` for control-flow,
  retry, or abort errors.

### `exitOne()`

```ts
export function exitOne(): void;
```

Sets `process.exitCode = 1`. No-op when `process.env["NODE_ENV"] === "test"` so
unit/integration tests never poison the Vitest worker's exit status.

### Type Guards

```ts
export function isNodeError(error: unknown): error is NodeError;
export function isErrCo<T extends string>(
  error: unknown,
  code: T,
): error is NodeError & { code: T };
export function isTypeError(error: unknown): error is TypeError;
export function isEnoentError(
  error: unknown,
): error is NodeError & { code: "ENOENT" };
export function isEexistError(
  error: unknown,
): error is NodeError & { code: "EEXIST" };
export function isObjectNotArray(
  item: unknown,
): item is Record<string, unknown>;
```

---

## 3. Logging, Assets & Hashing

Source: `src/libs/core/CLI.ts`, `src/libs/core/context.ts`

### `log(...msg)`

```ts
export function log(...msg: unknown[]): void;
```

Writes to stdout via `console.log`. If `x.a.hasActiveProgressLine` is `true`,
erases the current line (`\r\x1b[K`) and resets the flag before printing.

### `errlog(firstArg, ...restArgs)`

```ts
export type ErrOpts = { level: "warn" | "error" | "critical" };

export function errlog(
  firstArg: ErrOpts | string | number,
  ...restArgs: unknown[]
): void;
```

Writes to stderr after clearing any active progress line. Passing a leading
`{ level }` prefixes `[WARN]` (via `console.warn`), `[ERROR]`, or `[CRITICAL]`
(via `console.error`).

### `stringWidth(str)`

```ts
export const stringWidth: (str: string) => number;
```

Computes terminal cell width for `str` (ANSI escape sequences = 0, CJK/wide
glyphs and emoji = 2, BiDi controls and zero-width joiners/marks = 0). Backed
by `src/libs/core/corevendoring/faststringwidth.ts`.

### `resolveAsset(key, encoding?)`

```ts
export function resolveAsset(
  key: string,
  encoding?: "utf8",
): Promise<string | ArrayBuffer>;
```

Reads a runtime asset from the Node Single Executable Application (SEA) bundle
when `sea.isSea()` is `true` (throwing `SEA_ASSET_MISSING` if absent), or from
disk relative to `process.cwd()` in normal Node execution.

### `fastHash(str, seed?)`

```ts
export function fastHash(str: string, seed?: number): string;
```

Deterministic, non-cryptographic cyrb53 string hash returned as a hex string.
Suitable for short cache keys or lock-file identifiers.

---

## 4. Configuration Management

Source: `src/libs/core/config.ts`, `src/libs/types/types.ts`

```ts
export let config: AppConfig;
export function configInit(isInteractive: boolean): Promise<AppStateSingleton>;
export function reloadConfig(): Promise<AppConfig>;
```

### Key Contracts

- **Live ES module binding:** `config` is reassigned by `configInit()` and
  `reloadConfig()`. Always read through the module binding (`appConfig.FOO`);
  never destructure top-level fields into module constants at import time.
- **First-run provisioning:** When `STATE_DIR/config.json` does not exist
  (`ENOENT`), `configInit()` creates `STATE_DIR`, clones
  `data/config/template.config.json`, invokes `prepareDefaultConfig()` from
  `src/cmap.ts`, and writes the file atomically via `atomicWriteFile()`.
- **No silent repair:** If `STATE_DIR/config.json` exists but is invalid JSON
  or unreadable, loading throws `CONFIG_LOAD_FAILED` rather than overwriting
  user edits.
- **`TEMPLATES` expansion:** Every string value in the loaded config (at any
  nesting depth) has CRLF/CR normalized to LF and bare `{{KEY}}` placeholders
  substituted in a single pass from `config.TEMPLATES[KEY]`. The `TEMPLATES`
  object itself is preserved verbatim without substitution.

---

## 5. Argument Parsing & Command Contracts

Source: `src/libs/core/CLI.ts`, `src/libs/types/types.ts`

### `Command` & `CommandConstructor`

Every command module exports a default class implementing `Command` with static
metadata matching `CommandConstructor`:

```ts
export interface Command {
  execute(argv: string[]): Promise<number | void>;
}

export type CommandLoader = () => Promise<CommandConstructor>;

export type CommandOptionConfig = CustomOptionConfig & {
  completions?: readonly string[];
  valueCompletion?: ValueCompletionKind;
};

export interface CommandConstructor {
  new (): Command;
  options: Record<string, CommandOptionConfig>;
  allowPositionals?: boolean;
  positionalCompletion?: PositionalCompletion;
  positionalCompletions?: readonly PositionalCompletion[];
  hidden?: boolean;
  helpReplacements?: Record<string, string>;
  subcommands?: Record<string, CommandLoader>;
}
```

- `argv` handed to `execute(argv)` includes the active command (or subcommand)
  alias at `argv[0]`. Slice with `argv.slice(1)` before passing to
  `customParseArgs`.
- Return `0` (or `void`) on success; return `1` or throw on failure.
- Declaring `static get subcommands()` enables recursive lazy dispatch in
  `main.ts` (`applyCommand`) and `helpcommand.ts` (`help <cmd> <subcmd>`).

### `customParseArgs(config)`

```ts
export interface CustomOptionConfig {
  type: "string" | "boolean";
  short?: string;
  default?: string | boolean;
}

export function customParseArgs<T extends CustomParseArgsConfig<...>>(
  config: T & { options?: EnforceUniqueShorts<T["options"]> },
): CustomParsedResults<T>;
```

Hand-rolled, i18n-aware argv parser with compile-time duplicate short-flag
detection (`EnforceUniqueShorts`).

- **Long options:** `--name value` and `--name=value`. Boolean options reject
  `=value`. A separate value is consumed only when it is `"-"` or does not
  start with `"-"` (pass negative numbers as `--offset=-5`).
- **Short options:** booleans cluster (`-ab`), and a string option consumes the
  remainder of the cluster (`-nAlice`) or the next token when last (`-vn Alice`).
- **End of options:** `--` stops option parsing; every subsequent token is
  collected in `positionals`.
- **Defaults & types:** booleans always resolve to `boolean` (their `default`
  or `false`); strings are `string` when `default` is defined, otherwise
  `string | undefined`. Repeated options are last-wins.
- **Strict mode (`strict: true`):** throws localized errors with codes:
  - `ERR_PARSE_ARGS_UNKNOWN_OPTION`
  - `ERR_PARSE_ARGS_INVALID_OPTION_VALUE`
  - `ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL`

```ts
import { customParseArgs as parseArgs } from "../libs/core/index.ts";

const { values, positionals } = parseArgs({
  args: argv.slice(1),
  allowPositionals: true,
  strict: true,
  options: {
    output: { type: "string", short: "o" },
    verbose: { type: "boolean", short: "v", default: false },
    help: { type: "boolean", short: "h" },
  } as const,
});
```

---

## 6. Templating, Wrapping, Help & Styling

Source: `src/libs/core/CLI.ts`, `src/libs/types/types.ts`

### `simpleTemplate(template, data)`

```ts
export function simpleTemplate(
  template: string,
  data: Record<string, string | number | boolean>,
): string;
```

Single-pass substitution for dot-prefixed `{{ .Key }}` placeholders (whitespace
around the dot/key is allowed, dot is mandatory). Values are stringified;
unknown keys remain verbatim; substituted values containing `{{ .Other }}` are
not re-expanded.

### `wrapText(text, options)`

```ts
export function wrapText(text: string, options: { width: number }): string[];
```

Wraps `text` to `options.width` terminal display cells using `stringWidth`,
`appState.wordSegmenter`, and `appState.segmenter`:

- Preserves blank lines as `""`.
- Keeps opening/closing punctuation (including CJK and RTL punctuation) attached
  to adjacent words.
- Splits over-long tokens on grapheme boundaries.
- Preserves active ANSI SGR styling across line breaks (closing each wrapped
  line with `\x1b[0m` and reopening active codes on the next line).

### `formatAlignedList(items, options?)`

```ts
export interface FormatAlignedListOptions {
  terminalWidth?: number; // default: appState.TERMINAL_WIDTH
  columnGap?: number; // default: appState.LIST_INDENT_WIDTH
  firstColumnSeparator?: string; // replaces columnGap when non-empty
  forceFirstColumnWidth?: number;
  listIndentWidth?: number; // default: 0
}

export function formatAlignedList(
  items: Array<{ key: string; description: string }>,
  options?: FormatAlignedListOptions,
): string;
```

Renders two-column aligned key/description rows. Automatically degrades rows
(or the whole list) to a stacked layout when the description column would fall
below 15 display cells (unless `forceFirstColumnWidth` is forced).

### `generateHelpText(helpSection, optionsConfig?, replacements?)`

```ts
export function generateHelpText(
  helpSection: HelpSection | GenericHelpSection,
  optionsConfig?: CommandConstructor["options"],
  replacements?: Record<string, string>,
): string;
```

Renders either the top-level help screen (`GenericHelpSection`) or a
command/subcommand help screen (`HelpSection`) with `simpleTemplate` applied
using `replacements`. Option labels (`-s, --long <value>`) are derived from
`optionsConfig` and paired with descriptions from `helpSection.flags`.

### `generateLocaleList(localeData)`

```ts
export function generateLocaleList(
  localeData: Record<string, { name: string }>,
): string;
```

Formats `getLocaleInfoMap()` into an aligned `<code> - <name>` list for help
footers.

### ANSI Styling Helpers

```ts
export const ANSI_CODES: {
  readonly red: "\x1b[31m";
  readonly yellow: "\x1b[33m";
  readonly yellowBright: "\x1b[93m";
  readonly blue: "\x1b[34m";
  readonly bold: "\x1b[1m";
  readonly dim: "\x1b[2m";
  readonly italic: "\x1b[3m";
  readonly underline: "\x1b[4m";
  readonly strikethrough: "\x1b[9m";
  readonly reset: "\x1b[0m";
  readonly resetBoldDim: "\x1b[22m";
  readonly resetItalic: "\x1b[23m";
  readonly resetUnderline: "\x1b[24m";
  readonly resetStrikethrough: "\x1b[29m";
};

export type AnsiStyle = (text: string) => string;

export const style: (start: string, end: string) => AnsiStyle;
export const colorize: (color: keyof typeof ANSI_CODES) => AnsiStyle;
export const noop: AnsiStyle;
export const compose: (...fns: AnsiStyle[]) => AnsiStyle;

export const red: AnsiStyle;
export const yellow: AnsiStyle;
export const yellowBright: AnsiStyle;
export const blue: AnsiStyle;
export const bold: AnsiStyle;
export const dim: AnsiStyle;
export const italic: AnsiStyle;
export const underline: AnsiStyle;
export const strikethrough: AnsiStyle;
```

Color/style functions bind once at module import: they are active only when
`process.stdout.isTTY === true` and `process.env["NO_COLOR"]` is absent (any
value for `NO_COLOR`, including `"0"`, disables ANSI output).

### `readStdin()`

```ts
export function readStdin(): Promise<string>;
```

Reads all of `process.stdin` using a streaming UTF-8 `TextDecoder` so multi-byte
characters split across chunks decode cleanly. Returns `""` on closed stdin
without appending a trailing newline.

---

## 7. Declarative Validation & Config Resolution

Source: `src/libs/core/validators.ts`, `src/libs/types/types.ts`

### `V` (Assert-or-Throw Validators)

Every validator throws `createError(...)` on failure, substituting the first
occurrence of `errorPlaceholder` (default `"{{ .Value }}"`, or
`"{{ .OptionValue }}"` for `getValueFromArray`). Supplying all four
`secondary*` arguments runs a custom domain predicate after structural checks.

- **`V.num(constraints, errorMsg, errorCode, errorPlaceholder?, secondaryCheck?, secondaryErrorMsg?, secondaryErrorCode?, secondaryErrorPlaceholder?)`**
  - `NumConstraints`: `{ min?, max?, minExclusive?, maxExclusive?, integer?, isFloat?, finite? }`
  - Rejects `NaN` and non-numbers; rejects `Infinity` unless `finite: false`.
- **`V.str(constraints, errorMsg, errorCode, errorPlaceholder?, secondaryCheck?, secondaryErrorMsg?, secondaryErrorCode?, secondaryErrorPlaceholder?)`**
  - `StrConstraints`: `{ notEmpty?: boolean }` (`notEmpty: true` rejects whitespace-only strings).
- **`V.bool(constraints?, errorMsg, errorCode, errorPlaceholder?)`**
  - With `{ strictTrueFalse: true }`, accepts only booleans; otherwise also accepts `0` and `1`.
- **`V.getValueFromArray<T>(errorMsg, errorCode, errorPlaceholder?)`**
  - Adapter for `[enabled, payload]` tuples: asserts an array of length `>= 2`
    and returns element `[1]` as `T`.

### `resolveConfig(targetInstance, options, configMap)`

```ts
export interface ConfigDef<TClass, TValue> {
  prop: keyof TClass;
  validate: (val: unknown) => asserts val is TValue;
  getValue?: (val: unknown) => TValue;
  storeTransformedValue?: boolean;
  customHandler?: (instance: TClass, val: unknown) => void;
}

export type ConfigMap<TClass, TOptions> = {
  [K in keyof TOptions]?: ConfigDef<TClass, unknown>;
};

export function resolveConfig<TClass extends object, TOptions extends object>(
  targetInstance: TClass,
  options: TOptions,
  configMap: ConfigMap<TClass, TOptions>,
): Partial<TClass>;
```

Iterates over the keys present on `options`, ignores unmapped keys, runs
`customHandler` directly when supplied, or validates via `getValue` → `validate`
and returns a partial object mapped to `configEntry.prop`. Stores the raw option
unless `storeTransformedValue: true` is set.

```ts
import { resolveConfig, V } from "../libs/core/index.ts";

interface WorkerSettings {
  concurrency: number;
  label: string;
}

const defaults: WorkerSettings = { concurrency: 4, label: "default" };
const resolved = resolveConfig(
  defaults,
  { concurrency: 8, label: "sync" },
  {
    concurrency: {
      prop: "concurrency",
      validate: V.num(
        { integer: true, min: 1, max: 64 },
        "Invalid concurrency: {{ .Value }}",
        "INVALID_CONCURRENCY",
      ),
    },
    label: {
      prop: "label",
      validate: V.str(
        { notEmpty: true },
        "Invalid label: {{ .Value }}",
        "INVALID_LABEL",
      ),
    },
  },
);
```

---

## 8. Concurrency, Signals & Filesystem Utilities

Source: `src/libs/core/utils.ts`

### `runConcur(tasks, options?)`

```ts
export function runConcur<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  options?: { concurrency?: number },
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }>;

export function runConcur<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  options: { concurrency?: number; allSettled: true },
): Promise<{
  [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
}>;
```

Runs async task factories with bounded worker concurrency (`concurrency`
defaults to `1`, clamped to `>= 1`) and returns results index-aligned with
`tasks`. Default mode is fail-fast (rejects on the first failure and stops
launching new tasks without cancelling in-flight ones); pass
`{ allSettled: true }` to collect every `fulfilled` / `rejected` outcome.

### `raceWithSignal(promise, signal)`

```ts
export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T>;
```

Resolves/rejects with `promise`, or rejects immediately with `code: "ABORT_ERR"`
(`immediateExitCode: false`) when `signal` aborts. Cleans up its abort listener
when `promise` settles.

### `atomicWriteFile(filePath, data, encoding?)`

```ts
export function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding, // default: "utf-8"
): Promise<void>;
```

Writes to a random sibling `.name.<hex>.tmp` file with exclusive `wx` flags and
renames it over `filePath`. Parent directory must already exist. Cleans up the
temp file before rethrowing on error.

### `miniGlob(patterns, options?)`

```ts
export function miniGlob(
  patterns: string | string[],
  options?: {
    cwd?: string;
    ignore?: string[];
    nodir?: boolean;
    absolute?: boolean;
  },
): Promise<string[]>;
```

Wrapper over Node's `fs/promises` `glob` adding deduplication across patterns,
segment-wise `ignore` filtering (prefix patterns with `**/` to ignore at any
depth), `nodir` directory exclusion, and optional absolute paths.

---

## 9. External Process Launching

Source: `src/libs/core/launch.ts`

```ts
export interface LaunchChild {
  on(event: "error", listener: () => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  removeAllListeners(): unknown;
  unref(): void;
}

export function awaitLaunch(
  child: LaunchChild,
  timeout?: number, // default: 200ms
): Promise<boolean>;

export function tryLaunch(
  cmd: string,
  filePath: string,
  timeout?: number, // default: 200ms
): Promise<boolean>;
```

`tryLaunch` spawns `<cmd> "<filePath>"` detached through a shell with inherited
stdio and delegates to `awaitLaunch`. Resolves `true` (and calls `unref()`) on
exit code `0`, signal termination (`null`), or surviving until `timeout`;
resolves `false` on spawn error or non-zero immediate exit.

---

## 10. Shell Completion Generation

Source: `src/libs/core/completions.ts`, `src/libs/types/types.ts`

```ts
export type DynamicCompletionSources = Record<string, readonly string[]>;

export function buildCompletionTree(params: {
  programName: string;
  commandMap: Record<string, CommandLoader>;
  sources: DynamicCompletionSources;
  globalOpts?: readonly string[]; // default: ["--help", "--version"]
  onLoadError?: (alias: string, err: unknown) => void;
}): Promise<CompletionTree>;

export function renderBashCompletionScript(
  tree: CompletionTree,
  generatedAt?: string,
): string;

export function shellSingleQuote(value: string): string;
```

Walks a command registry (and nested `static subcommands`) recursively and
emits a self-contained Bash completion script supporting:

- Arbitrary subcommand nesting depth and recursive `help <cmd> [subcmd...]`.
- Static option values (`completions: [...]`), built-in kinds (`"file"`,
  `"directory"`, `"none"`), and custom dynamic word lists resolved from
  `sources[kind]` (e.g., `valueCompletion: "locale"` → `sources["locale"]`).
- Per-slot positional completions (`static positionalCompletions`) and fallback
  (`static positionalCompletion`).
- `--opt=value`, `--` end-of-options, hidden command omission (`static hidden`),
  and single-quote shell escaping.

```ts
import { getCommand, getLocaleInfoMap } from "../cmap.ts";
import {
  buildCompletionTree,
  log,
  renderBashCompletionScript,
  x,
} from "../libs/core/index.ts";

const tree = await buildCompletionTree({
  programName: x.a.P_NAME,
  commandMap: await getCommand(true),
  sources: {
    locale: Object.keys(getLocaleInfoMap()).sort(),
  },
});
log(renderBashCompletionScript(tree));
```

---

## 11. Guarded State-Directory Wipe

Source: `src/libs/core/wipe.ts`

```ts
export const WIPE_CONFIRMATION_PHRASE = "I_KNOW_WHAT_I_AM_DOING" as const;

export function assertSafeStateDirForWipe(
  stateDir: string,
  options: SafeStateDirOptions,
): Promise<string>;

export function wipeStateDirectoryContents(
  resolvedStateDir: string,
): Promise<number>;

export function executeWipeFlow(
  options: WipeFlowOptions,
): Promise<WipeFlowResult>;
```

Multi-layer defense for destructive state cleanup (used by `config wipe`):

1. Requires `isInteractive && isTty` (throws `INTERACTIVE_NOT_SUPPORTED`).
2. `assertSafeStateDirForWipe` rejects empty, relative, missing, symlinked,
   non-directory, wrong-basename, filesystem-root, and `home`/`tmp`/`cwd`
   (or ancestor) paths with `UNSAFE_STATE_DIR`.
3. Lists entries and requires the caller's `prompt()` to return the exact
   case-sensitive `WIPE_CONFIRMATION_PHRASE`.
4. Deletes only direct children of `stateDir` (unlinking symlinks without
   following targets) and leaves `stateDir` itself intact.

---

## 12. Core Test Harness

Source: `tests/coretestutils.ts`

```ts
export let appState: AppStateSingleton;

export function initCoreTest(): Promise<void>;
export function setupTestEnvironment(): Promise<TestEnvironment>;
export function teardownTestEnvironment(
  env: Partial<TestEnvironment>,
): Promise<void>;
export function withCapturedConsole(fn: () => Promise<void>): Promise<string>;
export function withInteractiveState<T>(
  isInteractive: boolean,
  fn: () => Promise<T>,
): Promise<T>;
```

- **`initCoreTest()`** — Idempotently initializes `AppStateSingleton.init(true)`
  once per Vitest module registry.
- **`setupTestEnvironment()` / `teardownTestEnvironment(env)`** — Creates a temp
  workspace and redirects `appState.STATE_DIR` into it (restoring the original
  `STATE_DIR` and removing the temp directory on teardown), guaranteeing tests
  never touch the developer's real profile.
- **`withCapturedConsole(fn)`** — Captures `log()`, `errlog()`,
  `process.stdout.write`, and `process.stderr.write` into a newline-joined
  string, always restoring spies in `finally`.
- **`withInteractiveState(isInteractive, fn)`** — Temporarily toggles
  `appState.isInteractive` for testing interactive vs. unattended error gates.
