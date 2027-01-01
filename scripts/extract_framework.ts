#!/usr/bin/env node
/**
 * Extracts the reusable CLI framework from `telocity` into a standalone,
 * ready-to-build TypeScript CLI repository.
 *
 * Interactive by default; pass `--name <name>` (and optional `--out`,
 * `--description`, `--author`, `--url`, `--year`, `--force`, `--yes`) for
 * non-interactive execution.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// ---------------------------------------------------------------------------
// Generic AGENTS.md template emitted into extracted repositories
// ---------------------------------------------------------------------------

const AGENTS_MD_TEMPLATE = `# AGENTS.md

Repository rules for \`{{PROJECT_NAME}}\` (strict TypeScript CLI, ESM, Node.js, pnpm).

## Architecture & Workflow

- Orientation: read \`docs/devcore/codemap.md\` for layout and \`docs/devcore/api.md\` for core framework API contracts.
- Small, clear edits: execute directly. Non-trivial/architectural changes: propose a brief plan first; push back if a requested design is overly complex, redundant, or misplaced.
- Favor first-class refactors over bolted-on compatibility hacks; delete dead/legacy code unless backwards compatibility is requested.
- Do not commit or push unless explicitly asked.

## TypeScript & Lint

- Follow \`tsconfig.json\` strict settings: \`strict\`, \`noUncheckedIndexedAccess\`, \`noPropertyAccessFromIndexSignature\`, \`noImplicitOverride\`, \`erasableSyntaxOnly\`, \`verbatimModuleSyntax\`, \`allowImportingTsExtensions\` (keep \`.ts\` extensions on relative imports).
- No \`any\`: explicit types, unions, generics, narrowing, or \`unknown\`. \`as Type\` casts only at untyped boundaries (e.g., \`JSON.parse\`).
- Single-file types stay local; shared types belong in \`src/libs/types/\`.
- Respect \`oxlint\` (\`no-explicit-any\`, \`require-await\`, \`prefer-const\`, \`no-unused-vars\`, \`preserve-caught-error\`).

## Repo Conventions

- **Global state:** access via \`x.a\` / \`x.appState\`.
- **Templating:** \`simpleTemplate(template, data)\` uses dot-prefixed \`{{ .VariableName }}\` (never omit the dot). Config-level \`TEMPLATES\` expansion uses bare \`{{KEY}}\`.
- **i18n:** user-facing CLI strings and errors come from \`appState.s\` keys, never hardcoded. Default to editing \`data/i18n/en-US.json\` (other locales are generated via \`scripts/make_project_translations.ts\`; edit them directly only if asked). Run \`pnpm schema\` when keys change.
- **Commands & \`config\` subcommands:** register top-level commands in \`src/cmap.ts\` (\`getCommand\`) and keep \`data/i18n/en-US.json\` (\`help.generic.commandDescriptions\`, \`help.commands.<alias>\`) in sync. Keep reusable \`config\` subcommands (\`edit\`, \`lang\`, \`reset\`, \`wipe\`) in \`src/commands/configcommand.ts\` and register project-specific ones in \`src/commands/config/project.ts\`.
- **Config:** keep \`src/libs/types/index.ts\` (\`AppConfig\`), \`scripts/configvalidator.ts\`, and \`data/config/template.config.json\` in sync.
- **Shutdown cleanup:** register process-wide resource teardown via \`registerShutdownHook()\` (\`src/libs/core/context.ts\`) instead of importing subsystems into \`src/main.ts\`.
- **Exit codes:** a command that reports failure must \`return 1\` (or throw); \`main\` and \`bin/start.ts\` propagate that code. Treat every \`return 1\` path as a real process failure and keep tests aligned with it.

## Third-Party Code & Licensing

- **Derivative/vendored library files (including modifications):** dual-/multi-license under the original permissive license(s) (MIT, Apache-2.0, etc.) \`OR LicenseRef-MITNC-1.0\` with an SPDX file header (add \`MITNC-1.0\` only when compatible with upstream terms), honoring the spirit of giving improvements back unencumbered. Non-derivative code (CLI commands, orchestration, unrelated modules) stays solely under \`LICENSE\` (\`MITNC-1.0\`, no header). Keep \`NOTICE\` credits matched to exact file-level provenance.
- **Copyleft ban:** never vendor, fork, or incorporate GPL/LGPL/AGPL (or similarly restrictive copyleft) code into the repo — push back immediately even if asked. Unvendored LGPL packages in \`package.json\` \`devDependencies\` are acceptable.

## Documentation Comments

- Explain what the code cannot: the contract or invariant, the non-obvious why (platform quirk, ordering, retry/abort semantics), a domain term, or a hazard. Do not restate what the code already says.
- Prose JSDoc for exported and non-obvious symbols; \`//\` only for a local surprise. Skip \`@param\`/\`@returns\` that repeat the signature; use \`@throws\` only for surprising failures.
- Module headers only when the name does not tell the story (state machines, parsers, protocols) — not barrels, trivial commands, or vendored algorithm dumps.
- Prefer symbol names over line numbers, and update the comment with the behavior. A stale comment is worse than none.
- Vendored forks get one header: upstream origin and what diverged here.

## Testing Conventions

- Tests are contracts: pin the behavior, invariant, or named hazard a change protects. Every behavior fix ships a regression test that fails without it.
- Integration tests drive \`main(args, false)\` in-process against a temp \`STATE_DIR\` and capture output with \`withCapturedConsole\`; never touch the real profile. The harness and its invariants live in \`tests/coretestutils.ts\`.
- Keep tests offline and deterministic; avoid real network calls or destructive shell commands in tests.
- Isolation is audited, not assumed: only files on \`ISOLATION_SAFE\` in \`vitest.config.ts\` share a process. Check that header before adding one; default to the isolated project.
- Name and comment the trap, not the assertion syntax. Run targeted files while iterating and the full suite before finishing; coverage floors are ratchets.

## Validation & Build

After edits, run: \`pnpm fmt\`, \`pnpm clean:strings\`, \`pnpm typecheck\`, \`pnpm lint\`, \`pnpm i18ns\`, \`pnpm confs\`, \`pnpm exec vitest run\` (targeted files while iterating).
Rebuild JS artifacts with \`pnpm build:esbuild\` — not \`pnpm build\`/\`rimraf dist\` if \`dist/{{PROJECT_NAME}}.exe\` must be preserved.
`;

// ---------------------------------------------------------------------------
// Extraction configuration & file manifests
// ---------------------------------------------------------------------------

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const CORE_TEST_FILES: readonly string[] = [
  "tests/coretestutils.ts",
  "tests/unit/cfg.wipe.test.ts",
  "tests/unit/cleanstrings.test.ts",
  "tests/unit/cli-parity.test.ts",
  "tests/unit/cmap.test.ts",
  "tests/unit/completions.test.ts",
  "tests/unit/core.test.ts",
  "tests/unit/i18n.test.ts",
  "tests/unit/launch.test.ts",
  "tests/integration/configcommand.test.ts",
  "tests/integration/main.test.ts",
];

const VERBATIM_DOTFILES: readonly string[] = [
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  "pnpm-workspace.yaml",
  "tsconfig.json",
];

const DEFAULT_AUTHOR = "Your Name";

const CORE_CONFIG_SUBCOMMAND_FILES: readonly string[] = [
  "src/commands/config/editcommand.ts",
  "src/commands/config/langcommand.ts",
  "src/commands/config/resetcommand.ts",
  "src/commands/config/wipecommand.ts",
];

const CORE_I18N_KEYS = {
  e_c_cfg: [
    "editorNotFound",
    "failedToWriteLocale",
    "invalidLocale",
    "unsafeStateDir",
    "wipeRequiresInteractiveTty",
  ],
  e_lcli: [
    "booleanWithValue",
    "causePrefix",
    "cfgCouldNotBeLoaded",
    "commandNotImplemented",
    "missingValue",
    "notInteractive",
    "processingAborted",
    "unexpectedPositional",
    "unknownOption",
    "unknownSubcommand",
  ],
  m_c_cfg: [
    "cfgDeletedSuccessfully",
    "localeSuccessfullyChanged",
    "wipeAlreadyEmpty",
    "wipeConfirmPrompt",
    "wipeSuccess",
    "wipeWarningHeader",
  ],
  m_lcli: ["deletionAborted", "deletionConfirm", "yN"],
  config_subcommands: ["edit", "lang", "reset", "wipe"],
} as const;

export interface ExtractOptions {
  projectName: string;
  outDir: string;
  description: string;
  author: string;
  url: string;
  copyrightYear: string;
  force: boolean;
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function isValidProjectName(name: string): boolean {
  return /^[a-z][a-z0-9-]*$/.test(name);
}

function toDisplayName(projectName: string): string {
  return projectName;
}

function replaceProjectNameText(text: string, projectName: string): string {
  return text
    .replace(/\bTelocity\b/g, toDisplayName(projectName))
    .replace(/\btelocity\b/g, projectName);
}

function replaceProjectNameDeep(value: unknown, projectName: string): unknown {
  if (typeof value === "string") {
    return replaceProjectNameText(value, projectName);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceProjectNameDeep(item, projectName));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replaceProjectNameDeep(v, projectName);
    }
    return out;
  }
  return value;
}

function sortJsonObject(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return obj;
  }
  const record = obj as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = sortJsonObject(record[key]);
  }
  return sorted;
}

function pickKeys(
  source: Record<string, unknown>,
  keys: readonly string[],
  contextLabel: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      throw new Error(
        `Expected key '${key}' in ${contextLabel} (source en-US.json may have changed).`,
      );
    }
    result[key] = source[key];
  }
  return result;
}

function replaceRequired(
  content: string,
  pattern: RegExp,
  replacement: string,
  label: string,
): string {
  if (!pattern.test(content)) {
    throw new Error(
      `Extraction invariant failed: could not locate ${label} while adapting source file.`,
    );
  }
  return content.replace(pattern, replacement);
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

async function writeText(targetPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, "utf-8");
}

function readSourceText(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), "utf-8");
}

async function copySourceFile(
  relPath: string,
  outDir: string,
  transform?: (content: string) => string,
): Promise<void> {
  const raw = await readSourceText(relPath);
  const content = transform ? transform(raw) : raw;
  await writeText(path.join(outDir, relPath), content);
}

// ---------------------------------------------------------------------------
// Generators for adapted / scaffolded files
// ---------------------------------------------------------------------------

function buildPackageJson(
  sourcePkg: Record<string, unknown>,
  opts: ExtractOptions,
): string {
  const devDependencies = sourcePkg["devDependencies"];
  if (!devDependencies || typeof devDependencies !== "object") {
    throw new Error("Source package.json is missing devDependencies.");
  }

  const nextPkg: Record<string, unknown> = {
    name: opts.projectName,
    version: "0.0.1",
    private: true,
    description: opts.description,
    author: opts.author,
    bin: {
      [opts.projectName]: "./dist/start.js",
      [`${opts.projectName}-dev`]: "./bin/start.ts",
    },
    files: ["dist/", "data/", "bin/", "src/", "LICENSE", "NOTICE"],
    type: "module",
    exports: {
      ".": "./dist/index.js",
      "./core": "./dist/libs/core/index.js",
      "./types": "./dist/libs/types/index.js",
    },
    scripts: {
      schema: "node ./scripts/translationschemagenerator.ts && pnpm fmt",
      clean: "rimraf dist",
      "clean:strings": "node ./scripts/cleanstrings.ts",
      pretest:
        "pnpm clean:strings && pnpm typecheck && pnpm lint && pnpm i18ns && pnpm confs",
      typecheck: "tsc --noEmit",
      lint: "oxlint .",
      "lint:fix": "oxlint --fix",
      fmt: "oxfmt",
      "fmt:check": "oxfmt --check",
      i18ns: "node ./scripts/i18nvalidator.ts",
      confs: "node ./scripts/configvalidator.ts",
      test: "vitest run",
      "test:watch": "vitest",
      "test:coverage": "vitest run --coverage",
      "test:shared": "vitest run --project shared --no-file-parallelism",
      build: "pnpm clean && pnpm build:esbuild",
      "build:esbuild": "node build.ts",
      "build:sea": "node build.ts --sea",
      "sea:inject": "node scripts/compile_sea.ts",
      "sea:package": "pnpm clean && pnpm build:sea && pnpm sea:inject",
      start: "node ./dist/start.js",
      "start:dev": "node ./bin/start.ts",
      translate:
        "pnpm schema && node ./scripts/make_project_translations.ts && pnpm fmt",
    },
    devDependencies,
    url: opts.url,
  };

  return `${JSON.stringify(nextPkg, null, 2)}\n`;
}

function buildLicense(sourceLicense: string, opts: ExtractOptions): string {
  return replaceRequired(
    sourceLicense,
    /^Copyright \(c\) .+$/m,
    `Copyright (c) ${opts.copyrightYear} ${opts.author}`,
    "Copyright line in LICENSE",
  );
}

function buildNotice(opts: ExtractOptions): string {
  return `================================================================================
                                     NOTICE
================================================================================

This project, ${opts.projectName}, incorporates components from
third-party software.

The derivative library files listed below (including ${opts.projectName}'s modifications
to those files) are dual-licensed under their upstream MIT license (without any
NO CLAUDE clause) OR the repository LICENSE (MIT + NO CLAUDE License /
MITNC-1.0). Non-derivative parts of ${opts.projectName} — including the CLI commands,
UI, orchestration, and other modules that call upon those libraries — are
licensed solely under LICENSE (MITNC-1.0).

The following sections detail the third-party software used, their origins,
and license information.

--------------------------------------------------------------------------------
Component: fast-string-width / fast-string-truncated-width

*   File in this project: src/libs/core/corevendoring/faststringwidth.ts
*   Description: Vendored merged implementation of \`fast-string-width\` and
    \`fast-string-truncated-width\`. This derivative library file (including
    ${opts.projectName} modifications) is dual-licensed under \`MIT OR LicenseRef-MITNC-1.0\`.
*   Original Copyright: Copyright (c) 2024-present Fabio Spampinato
*   Original Sources:
    https://github.com/fabiospampinato/fast-string-width
    https://github.com/fabiospampinato/fast-string-truncated-width
*   License: MIT License

    Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

--------------------------------------------------------------------------------
`;
}

function buildSrcIndex(): string {
  return `export * from "./cmap.ts";
export * from "./libs/core/index.ts";
export * from "./libs/types/index.ts";
`;
}

function buildTypesIndex(): string {
  return `import type { BaseAppConfig } from "./types.ts";

export * from "./types.ts";

/**
 * Application configuration schema (\`config.json\`).
 * Extend \`BaseAppConfig\` into an interface as you add project-specific
 * settings, and keep \`data/config/template.config.json\` and
 * \`scripts/configvalidator.ts\` in sync.
 */
export type AppConfig = BaseAppConfig;
`;
}

function buildCmap(): string {
  return `/**
 * Command registry and i18n string loading. Aliases map to lazy imports so a
 * run only pays for the command it loads; the locale metadata drives the
 * \`config lang\` list and the language-to-locale fallback.
 */
import { isSea } from "node:sea";

import type {
  AppConfig,
  AppState,
  CommandConstructor,
  LanguageStrings,
} from "./libs/types/index.ts";

import enUsData from "../data/i18n/en-US.json" with { type: "json" };
import { resolveAsset } from "./libs/core/context.ts";

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export type EnUsStrings = typeof enUsData;
export const enUS = enUsData as EnUsStrings;

/**
 * Hook called before a brand-new default \`config.json\` is written to disk.
 * Mutate \`defaultConfig\` here if your CLI needs environment-dependent defaults.
 */
export function prepareDefaultConfig(
  _defaultConfig: AppConfig,
  _appState: AppState,
): void {
  // No-op by default.
}

/**
 * Locale metadata keyed by BCP-47 tag: display name for \`config lang\` and
 * \`defaultForLanguage\` for picking a language's default locale. Adding a
 * locale here also requires a matching file under \`data/i18n/\` and a branch in
 * \`loadLocaleData\`.
 */
export function getLocaleInfoMap() {
  return {
    "en-US": {
      name: "English (United States)",
      path: "../data/i18n/en-US.json",
      defaultForLanguage: true,
    },
    // Example additional locale after running \`pnpm translate\`:
    // "fr-FR": {
    //   name: "Français (France)",
    //   path: "../data/i18n/fr-FR.json",
    //   defaultForLanguage: true,
    // },
  } as const;
}

/**
 * Loads a locale's translation overlay, or null when it cannot be loaded.
 * \`en-US\` is bundled as a static import; a compiled SEA reads the JSON from the
 * asset bundle; in development a switch imports each registered locale.
 */
export async function loadLocaleData(
  locale: string,
): Promise<DeepPartial<LanguageStrings> | null> {
  const infoMap = getLocaleInfoMap();

  if (!(locale in infoMap)) return null;
  if (locale === "en-US") return enUS as DeepPartial<LanguageStrings>;

  const compiledSeaActive = isSea();
  if (compiledSeaActive) {
    try {
      const assetContent = await resolveAsset(\`\${locale}.json\`, "utf8");
      return JSON.parse(assetContent as string) as DeepPartial<LanguageStrings>;
    } catch {
      return null;
    }
  }

  try {
    switch (locale) {
      // Example additional locale loader:
      // case "fr-FR":
      //   return (
      //     await import("../data/i18n/fr-FR.json", { with: { type: "json" } })
      //   ).default as DeepPartial<LanguageStrings>;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Resolves a command alias to its constructor, importing the module lazily.
 * With \`true\` it returns the whole alias-to-loader map without importing
 * anything. An unknown alias resolves to undefined, which \`main\` turns into a
 * fatal CLI error.
 */
export async function getCommand(
  key: true,
): Promise<Record<string, () => Promise<CommandConstructor>>>;
export async function getCommand(
  key: string,
): Promise<CommandConstructor | undefined>;
export async function getCommand(
  key: string | true,
): Promise<
  | CommandConstructor
  | undefined
  | Record<string, () => Promise<CommandConstructor>>
> {
  const commandMap = {
    config: () => import("./commands/configcommand.ts").then((m) => m.default),
    hello: () => import("./commands/hello.ts").then((m) => m.default),
    help: () => import("./commands/helpcommand.ts").then((m) => m.default),
  } as const;

  if (key === true) {
    return commandMap;
  }

  if (!Object.hasOwn(commandMap, key)) {
    return undefined;
  }
  const loader = commandMap[key as keyof typeof commandMap];
  return await loader();
}
`;
}

function buildConfigProjectStub(): string {
  return `import type { CommandLoader } from "../../libs/types/index.ts";

/**
 * Application-specific subcommands merged into \`config\`.
 * Keep reusable framework subcommands (\`edit\`, \`lang\`, \`reset\`, \`wipe\`) in
 * \`src/commands/configcommand.ts\` and register project-only subcommands here.
 */
export const projectConfigSubcommands: Record<string, CommandLoader> = {};
`;
}

function buildHelloCommand(projectName: string): string {
  return `import type { Command } from "../libs/types/index.ts";

import {
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

/**
 * \`${projectName} hello [name] [options]\`
 *
 * Starter example command demonstrating positional arguments, string/boolean
 * options, localized help output, and \`simpleTemplate\` interpolation.
 */
export default class HelloCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
      name: { type: "string", short: "n" },
      uppercase: { type: "boolean", short: "u", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  // oxlint-disable-next-line require-await
  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof HelloCommand;

    const { values: argValues, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(a.s.help.commands.hello, Cmd.options, {
          DefaultName: a.s.m.c.hello.defaultTarget,
        }),
      );
      return 0;
    }

    const target =
      argValues.name ?? positionals[0] ?? a.s.m.c.hello.defaultTarget;
    const message = simpleTemplate(a.s.m.c.hello.greeting, { Name: target });
    log(argValues.uppercase ? message.toUpperCase() : message);
    return 0;
  }
}
`;
}

function buildHelloIntegrationTest(projectName: string): string {
  return `import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initCoreTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
} from "../coretestutils.ts";

describe("Hello Command", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initCoreTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  test("prints the default greeting, accepts positional or --name, and supports --uppercase", async () => {
    const defaultOut = await withCapturedConsole(async () => {
      expect(await main(["hello"], false)).toBe(0);
    });
    expect(defaultOut).toContain("Hello, World!");

    const positionalOut = await withCapturedConsole(async () => {
      expect(await main(["hello", "Alice"], false)).toBe(0);
    });
    expect(positionalOut).toContain("Hello, Alice!");

    const flaggedOut = await withCapturedConsole(async () => {
      expect(await main(["hello", "-n", "Bob", "--uppercase"], false)).toBe(0);
    });
    expect(flaggedOut).toContain("HELLO, BOB!");
  });

  test("displays help output with --help", async () => {
    const helpOut = await withCapturedConsole(async () => {
      expect(await main(["hello", "--help"], false)).toBe(0);
    });
    expect(helpOut).toContain("Usage: ${projectName} hello [name] [options]");
    expect(helpOut).toContain("--name <value>");
    expect(helpOut).toContain("--uppercase");
  });
});
`;
}

function buildEnUsJson(
  sourceEnUs: Record<string, unknown>,
  opts: ExtractOptions,
): string {
  const e = sourceEnUs["e"] as Record<string, unknown>;
  const eC = e["c"] as Record<string, unknown>;
  const eCCfg = eC["cfg"] as Record<string, unknown>;
  const eLcli = e["lcli"] as Record<string, unknown>;

  const m = sourceEnUs["m"] as Record<string, unknown>;
  const mC = m["c"] as Record<string, unknown>;
  const mCCfg = mC["cfg"] as Record<string, unknown>;
  const mLcli = m["lcli"] as Record<string, unknown>;

  const help = sourceEnUs["help"] as Record<string, unknown>;
  const helpGeneric = help["generic"] as Record<string, unknown>;
  const helpGenericCmds = helpGeneric["commandDescriptions"] as Record<
    string,
    unknown
  >;
  const helpCommands = help["commands"] as Record<string, unknown>;
  const helpConfig = helpCommands["config"] as Record<string, unknown>;
  const helpConfigSubHelp = helpConfig["subcommandHelp"] as Record<
    string,
    unknown
  >;
  const helpConfigSubs = helpConfig["subcommands"] as Record<string, unknown>;

  const extracted = {
    e: {
      c: {
        cfg: replaceProjectNameDeep(
          pickKeys(eCCfg, CORE_I18N_KEYS.e_c_cfg, "e.c.cfg"),
          opts.projectName,
        ),
      },
      lcli: replaceProjectNameDeep(
        pickKeys(eLcli, CORE_I18N_KEYS.e_lcli, "e.lcli"),
        opts.projectName,
      ),
    },
    help: {
      commands: {
        config: {
          description: `Manages ${opts.projectName} configuration, active locale, and state-directory cleanup. Run with no arguments to display this help.`,
          flags: helpConfig["flags"],
          footer: replaceProjectNameDeep(
            helpConfig["footer"],
            opts.projectName,
          ),
          subcommandHelp: replaceProjectNameDeep(
            pickKeys(
              helpConfigSubHelp,
              CORE_I18N_KEYS.config_subcommands,
              "help.commands.config.subcommandHelp",
            ),
            opts.projectName,
          ),
          subcommands: replaceProjectNameDeep(
            pickKeys(
              helpConfigSubs,
              CORE_I18N_KEYS.config_subcommands,
              "help.commands.config.subcommands",
            ),
            opts.projectName,
          ),
          subcommandsHeader: helpConfig["subcommandsHeader"],
          usage: replaceProjectNameDeep(helpConfig["usage"], opts.projectName),
        },
        hello: {
          description:
            "Prints a greeting message. Serves as a starter example command demonstrating options, positional arguments, and i18n help text.",
          flags: {
            help: "Display help information for this command.",
            name: "Name to greet (overrides the positional argument; default: {{ .DefaultName }}).",
            uppercase: "Print the greeting in uppercase.",
          },
          footer: `Example: ${opts.projectName} hello --name Alice --uppercase`,
          usage: `Usage: ${opts.projectName} hello [name] [options]`,
        },
      },
      generic: {
        commandDescriptions: {
          config:
            "Manages configuration, active locale, and state directory cleanup.",
          hello: "Prints a greeting (example starter command).",
          help: helpGenericCmds["help"],
        },
        commandHeader: helpGeneric["commandHeader"],
        flags: helpGeneric["flags"],
        footer: replaceProjectNameDeep(helpGeneric["footer"], opts.projectName),
        globalOptionsHeader: helpGeneric["globalOptionsHeader"],
        header: `${opts.projectName}: ${opts.description}`,
        usage: replaceProjectNameDeep(helpGeneric["usage"], opts.projectName),
      },
      optionsHeader: help["optionsHeader"],
    },
    m: {
      c: {
        cfg: replaceProjectNameDeep(
          pickKeys(mCCfg, CORE_I18N_KEYS.m_c_cfg, "m.c.cfg"),
          opts.projectName,
        ),
        hello: {
          defaultTarget: "World",
          greeting: "Hello, {{ .Name }}!",
        },
      },
      lcli: pickKeys(mLcli, CORE_I18N_KEYS.m_lcli, "m.lcli"),
    },
  };

  return `${JSON.stringify(sortJsonObject(extracted), null, 2)}\n`;
}

function buildTemplateConfigJson(): string {
  return `${JSON.stringify({ TEMPLATES: {}, VERSION: 1 }, null, 2)}\n`;
}

function buildConfigValidator(): string {
  return `#!/usr/bin/env node
/**
 * Strict AJV validation for the shipped \`data/config/template.config.json\`.
 *
 * The schema mirrors \`AppConfig\` in \`src/libs/types/index.ts\`;
 * \`additionalProperties: false\` acts as a CI tripwire so new or renamed keys
 * stay in sync across types, template, and validator.
 */
import Ajv from "ajv";
import { readFile } from "node:fs/promises";

import type { AppConfig } from "../src/libs/types/index.ts";

const appConfigSchema = {
  type: "object",
  properties: {
    TEMPLATES: {
      type: "object",
      patternProperties: {
        "^.+$": { type: "string" },
      },
      additionalProperties: false,
    },
    VERSION: { type: "integer", minimum: 1 },
  },
  required: ["TEMPLATES", "VERSION"],
  additionalProperties: false,
} as const;

const ajv = new Ajv.default({
  allErrors: true,
  strict: true,
});

const validate = ajv.compile<AppConfig>(appConfigSchema);

type ValidationResult =
  | { isValid: true; data: AppConfig }
  | { isValid: false; errors: typeof validate.errors };

export function validateConfig(data: unknown): ValidationResult {
  if (validate(data)) {
    return { isValid: true, data };
  }
  return { isValid: false, errors: validate.errors };
}

async function main() {
  console.log("Attempting to validate 'template.config.json'...");

  try {
    const configPath = "./data/config/template.config.json";
    const fileContent = await readFile(configPath, "utf-8");
    const configData: unknown = JSON.parse(fileContent);

    const result = validateConfig(configData);

    if (result.isValid) {
      console.log("\\nConfiguration is valid!");
    } else {
      console.error("\\nConfiguration is invalid. Errors:");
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
`;
}

function adaptI18nValidator(source: string): string {
  let out = replaceRequired(
    source,
    /const definitions = \{\r?\n\s*languageEntry:[\s\S]*?additionalProperties: false,\r?\n\s*\},\r?\n\s*stringOrNestedObject:/,
    "const definitions = {\n  stringOrNestedObject:",
    "languageEntry/languagesObject definitions in i18nvalidator.ts",
  );
  out = replaceRequired(
    out,
    /\r?\n\s*languages: \{ \$ref: "#\/definitions\/languagesObject" \},/,
    "",
    "languages property in i18nvalidator.ts",
  );
  out = replaceRequired(
    out,
    /required: \["m", "e", "help", "languages"\],/,
    'required: ["m", "e", "help"],',
    "required keys in i18nvalidator.ts",
  );
  return out;
}

function buildTranslationSchemaGenerator(): string {
  return `#!/usr/bin/env node
/**
 * \`pnpm schema\`: normalizes, sorts, and reformats every \`data/i18n/*.json\`
 * in place, then writes a strict JSON Schema mirroring \`en-US.json\` to
 * \`data/i18n-schema.json\` for use with external translation tooling.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { atomicWriteText } from "./atomicwrite.ts";

const I18N_PATH = "./data/i18n/en-US.json";
const I18N_DIR = path.dirname(I18N_PATH);
const SCHEMA_OUTPUT_PATH = "./data/i18n-schema.json";

function sortArrayElements(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    const sortedArray = obj.map((item) => sortArrayElements(item));
    if (
      sortedArray.every(
        (item) => typeof item === "string" || typeof item === "number",
      )
    ) {
      sortedArray.sort((a, b) => String(a).localeCompare(String(b)));
    }
    return sortedArray;
  }
  if (obj !== null && typeof obj === "object") {
    const record = obj as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      result[key] = sortArrayElements(record[key]);
    }
    return result;
  }
  return obj;
}

function sortJsonObject(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return obj;
  }

  const record = obj as Record<string, unknown>;
  const sortedRecord: Record<string, unknown> = {};
  const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));

  for (const k of keys) {
    sortedRecord[k] = sortJsonObject(record[k]);
  }

  return sortedRecord;
}

function stringifyReadable(obj: unknown, maxLength = 80, indent = 2): string {
  const space = " ".repeat(indent);

  function toCompact(val: unknown): string {
    if (val === null || typeof val !== "object") {
      return JSON.stringify(val);
    }

    if (Array.isArray(val)) {
      const items = (val as unknown[]).map((v: unknown): string => {
        return toCompact(v === undefined ? null : v);
      });
      return \`[\${items.join(", ")}]\`;
    }

    const record = val as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(record)) {
      const v = record[k];
      if (v === undefined) continue;
      parts.push(\`\${JSON.stringify(k)}: \${toCompact(v)}\`);
    }

    if (parts.length === 0) {
      return "{}";
    }
    return \`{ \${parts.join(", ")} }\`;
  }

  function _stringify(val: unknown, currentIndent: string): string {
    if (val === null || typeof val !== "object") {
      return JSON.stringify(val);
    }

    const compact = toCompact(val);
    if (compact.length <= maxLength) {
      return compact;
    }

    const nextIndent = currentIndent + space;

    if (Array.isArray(val)) {
      const expanded = (val as unknown[]).map((v: unknown): string => {
        return _stringify(v === undefined ? null : v, nextIndent);
      });
      return \`[\\n\${nextIndent}\${expanded.join(\`,\\n\${nextIndent}\`)}\\n\${currentIndent}]\`;
    }

    const record = val as Record<string, unknown>;
    const keys = Object.keys(record);
    const parts: string[] = [];
    for (const k of keys) {
      const v = record[k];
      if (v === undefined) continue;
      parts.push(\`\${JSON.stringify(k)}: \${_stringify(v, nextIndent)}\`);
    }

    if (parts.length === 0) {
      return "{}";
    }
    return \`{\\n\${nextIndent}\${parts.join(\`,\\n\${nextIndent}\`)}\\n\${currentIndent}}\`;
  }

  return _stringify(obj, "") + "\\n";
}

function generateStrictJsonSchema(obj: unknown): Record<string, unknown> {
  if (Array.isArray(obj)) {
    if (obj.length === 0) {
      return { type: "array", items: { type: "string" } };
    }
    const itemSchema = generateStrictJsonSchema(obj[0]);
    return { type: "array", items: itemSchema };
  }

  if (typeof obj === "string") {
    return { type: "string" };
  }

  if (typeof obj === "object" && obj !== null) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    const sortedEntries = Object.entries(obj).sort((a, b) =>
      a[0].localeCompare(b[0]),
    );

    for (const [key, value] of sortedEntries) {
      properties[key] = generateStrictJsonSchema(value);
      required.push(key);
    }

    return {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    };
  }

  return { type: "string" };
}

async function main() {
  try {
    const files = await readdir(I18N_DIR);
    const jsonFiles = files.filter((f) => f.endsWith(".json"));

    console.log(
      \`Formatting \${jsonFiles.length} locale file(s) in '\${I18N_DIR}'...\`,
    );

    let enData: unknown = null;
    const formattedFiles: Array<{ filePath: string; formatted: string }> = [];

    for (const file of jsonFiles) {
      const filePath = path.join(I18N_DIR, file);
      const content = await readFile(filePath, "utf-8");
      let parsed: unknown = JSON.parse(content);

      parsed = sortArrayElements(parsed);
      parsed = sortJsonObject(parsed);

      const formatted = stringifyReadable(parsed);
      formattedFiles.push({ filePath, formatted });

      if (file === path.basename(I18N_PATH)) {
        enData = parsed;
      }
    }

    for (const { filePath, formatted } of formattedFiles) {
      await atomicWriteText(filePath, formatted);
      console.log(\`✓ Formatted: \${filePath}\`);
    }

    if (!enData) {
      throw new Error(\`Could not find or parse \${I18N_PATH}\`);
    }

    const strictSchema = generateStrictJsonSchema(enData);
    await atomicWriteText(SCHEMA_OUTPUT_PATH, stringifyReadable(strictSchema));
    console.log(\`✓ Wrote strict i18n schema to '\${SCHEMA_OUTPUT_PATH}'.\`);
  } catch (err) {
    console.error("An error occurred during execution:", err);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
`;
}

function buildMakeProjectTranslations(projectName: string): string {
  return `#!/usr/bin/env node
/**
 * Regenerates missing locale files from \`data/i18n/en-US.json\` by shelling out
 * to an installed \`telocity oneshot\` CLI (preset configurable via
 * \`TRANSLATE_PRESET\`, defaulting to \`internaltranslationonline\`).
 * Existing locale files are skipped, so deleting one re-translates it.
 *
 * After generating new locales, register them in \`src/cmap.ts\`
 * (\`getLocaleInfoMap\` and \`loadLocaleData\`) so the CLI and SEA bundle load
 * them.
 */
import { spawn } from "node:child_process";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { atomicWriteText } from "./atomicwrite.ts";

const VERBOSE = false;
const IS_WINDOWS = os.platform() === "win32";
const TELOCITY_BIN = process.env["TELOCITY_BIN"] || "telocity";
const TRANSLATE_PRESET =
  process.env["TRANSLATE_PRESET"] || "internaltranslationonline";

const languages = {
  "fr-FR": "French (France)",
  "ja-JP": "Japanese (Japan)",
  "zh-CN": "Simplified Chinese (China)",
} as const;

const PROJECT_ROOT = process.cwd();
const I18N_DIR = path.join(PROJECT_ROOT, "data", "i18n");
const SOURCE_FILE = path.join(I18N_DIR, "en-US.json");

function isEnoentError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function cleanTranslatedJson(rawContent: string): string {
  return rawContent
    .trim()
    .replace(/^\`\`\`json\\s*/i, "")
    .replace(/^\`\`\`\\s*/, "")
    .replace(/\`\`\`\\s*$/, "")
    .trim();
}

function runTelocityOneshot(
  targetFile: string,
  inputFile: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      "oneshot",
      "--file",
      inputFile,
      "--outfile",
      targetFile,
      "--params",
      TRANSLATE_PRESET,
    ];

    const command = IS_WINDOWS ? "cmd.exe" : TELOCITY_BIN;
    const finalArgs = IS_WINDOWS ? ["/c", TELOCITY_BIN, ...args] : args;

    if (VERBOSE) console.log(\`[EXEC]: \${command} \${finalArgs.join(" ")}\`);

    const child = spawn(command, finalArgs, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.end();

    child.stdout.on("data", (data: Buffer) => {
      if (VERBOSE) process.stdout.write(data);
    });

    child.stderr.on("data", (data: Buffer) => {
      if (VERBOSE) process.stderr.write(data);
    });

    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(\`Process exited with code \${code}\`));
    });
  });
}

async function translationTask() {
  try {
    await stat(I18N_DIR);
    await stat(SOURCE_FILE);
  } catch (err) {
    if (isEnoentError(err)) {
      console.error(\`Error: Path not found: \${err.path ?? "unknown"}\`);
      process.exit(1);
    }
    throw err;
  }

  const sourceContent = await readFile(SOURCE_FILE, "utf-8");
  const sortedLangs = Object.keys(languages).sort();
  let failures = 0;

  for (const lang of sortedLangs as (keyof typeof languages)[]) {
    const langName = languages[lang];
    const langFile = path.join(I18N_DIR, \`\${lang}.json\`);

    try {
      await stat(langFile);
      console.log(\`[-] Skipping \${lang} (Exists)\`);
      continue;
    } catch (err) {
      if (!isEnoentError(err)) throw err;
    }

    const tempInputPath = path.join(
      os.tmpdir(),
      \`${projectName}-temp-input-\${Date.now()}.txt\`,
    );
    const rawFile = \`\${langFile}.raw\`;
    try {
      console.log(\`[+] Translating: \${lang}...\`);

      const instruction = [
        "### Translation Instructions",
        "",
        \`You are a professional software localization system. Localize the provided application JSON file into \${langName} (\${lang}) while strictly preserving all technical structures, keys, and formatting.\`,
        "",
        "### Technical & Formatting Constraints",
        "",
        "1. **Structure Lock:** Retain the exact hierarchical JSON structure and all keys without alteration. Never translate, rename, or omit any JSON key under any circumstance.",
        "",
        "2. **Template Variable Lock:** Do not translate, modify, or strip any template variables wrapped in double curly braces (e.g., \`{{ .ErrorMessage }}\`, \`{{ .Name }}\`, \`{{ .Count }}\`). They must remain identical to the source text.",
        "",
        "3. **CLI & Escape Sequence Preservation:** Retain all command-line flags (e.g., \`--help\`, \`-f\`), command names, markdown formatting, backticks, and escape sequences (such as \`\\\\n\`) exactly as written.",
        "",
        "### Localization Tasks",
        "",
        \`Translate all user-facing string values within the "e" (errors), "help" (CLI help menus), and "m" (messages) sections into natural, fluent, and context-appropriate \${langName}.\`,
        "",
        "### Output Constraints",
        "",
        "Output ONLY the raw, updated JSON text. Do not wrap the output in Markdown code blocks (do NOT use \`\`\`json or \`\`\`). Do not include any introductory text, concluding notes, or explanations.",
      ].join("\\n");

      const fullPayload = \`\${instruction}\\n\\n### Source Content to Localize:\\n\\n\${sourceContent}\`;

      await writeFile(tempInputPath, fullPayload, "utf-8");

      await unlink(rawFile).catch(() => undefined);
      await runTelocityOneshot(rawFile, tempInputPath);

      const rawOutput = await readFile(rawFile, "utf-8");
      const cleanedOutput = cleanTranslatedJson(rawOutput);

      try {
        JSON.parse(cleanedOutput);
        await atomicWriteText(langFile, cleanedOutput);
        await unlink(rawFile).catch(() => undefined);
        console.log(\`[OK] Saved \${langFile}\`);
      } catch {
        failures += 1;
        console.error(
          \`[!] Failed to parse LLM response for \${lang} as JSON; raw output kept at \${rawFile}.\`,
        );
      }
    } catch (err) {
      failures += 1;
      console.error(
        \`[FAIL] \${lang}:\`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      await unlink(tempInputPath).catch(() => {});
    }
  }

  if (failures > 0) {
    console.error(\`[FAIL] \${failures} locale(s) did not complete.\`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  translationTask().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
`;
}

function adaptBuildTs(source: string): string {
  let out = replaceRequired(
    source,
    /const RUNTIME_ASSETS: ReadonlyArray<\{ from: string; to: string \}> = \[[\s\S]*?\];/,
    "const RUNTIME_ASSETS: ReadonlyArray<{ from: string; to: string }> = [];",
    "RUNTIME_ASSETS in build.ts",
  );
  out = out.replace(
    /,\s*then copies the assets that are read at runtime instead of\r?\n \* bundled — `readerClient\.js` and `worker\/tokenworker\.js`\. Those exact `dist\/`\r?\n \* paths are the values `scripts\/compile_sea\.ts` embeds as SEA assets\./,
    ", plus any extra runtime assets listed in `RUNTIME_ASSETS`.",
  );
  return out;
}

function adaptCompileSea(source: string, projectName: string): string {
  let out = replaceRequired(
    source,
    /const EXTRA_SEA_ASSETS: Record<string, string> = \{[\s\S]*?\};/,
    "const EXTRA_SEA_ASSETS: Record<string, string> = {};",
    "EXTRA_SEA_ASSETS in scripts/compile_sea.ts",
  );
  out = out
    .replace(/dist\/telocity\.exe/g, `dist/${projectName}.exe`)
    .replace(/dist\/telocity/g, `dist/${projectName}`)
    .replace(
      /the reader and tokenizer assets throw\r?\n \* `SEA_ASSET_MISSING`, while a locale key/,
      "extra assets throw `SEA_ASSET_MISSING`, while a locale key",
    );
  return out;
}

function adaptCleanStrings(source: string): string {
  let out = replaceRequired(
    source,
    /const PROJECT_WHOLESALE_SUBTREES: string\[\] = \[[\s\S]*?\];/,
    "const PROJECT_WHOLESALE_SUBTREES: string[] = [];",
    "PROJECT_WHOLESALE_SUBTREES in scripts/cleanstrings.ts",
  );
  out = replaceRequired(
    out,
    /const PROJECT_DYNAMIC_PREFIXES: string\[\] = \[[\s\S]*?\];/,
    "const PROJECT_DYNAMIC_PREFIXES: string[] = [];",
    "PROJECT_DYNAMIC_PREFIXES in scripts/cleanstrings.ts",
  );
  return out;
}

function adaptVitestConfig(source: string): string {
  let out = replaceRequired(
    source,
    /const PROJECT_ISOLATION_SAFE: string\[\] = \[[\s\S]*?\];/,
    "const PROJECT_ISOLATION_SAFE: string[] = [];",
    "PROJECT_ISOLATION_SAFE in vitest.config.ts",
  );
  out = replaceRequired(
    out,
    /\r?\n\/\*\*(?:(?!\*\/)[\s\S])*?\*\/\r?\nconst PROJECT_EXCLUDED_TESTS: string\[\] = \[[\s\S]*?\];\r?\n/,
    "",
    "PROJECT_EXCLUDED_TESTS in vitest.config.ts",
  );
  out = replaceRequired(
    out,
    /const PROJECT_COVERAGE_EXCLUDE: string\[\] = \[[\s\S]*?\];/,
    "const PROJECT_COVERAGE_EXCLUDE: string[] = [];",
    "PROJECT_COVERAGE_EXCLUDE in vitest.config.ts",
  );
  out = replaceRequired(
    out,
    /exclude: \[\.\.\.ISOLATION_SAFE, \.\.\.PROJECT_EXCLUDED_TESTS\],/,
    "exclude: ISOLATION_SAFE,",
    "isolated exclude in vitest.config.ts",
  );
  out = replaceRequired(
    out,
    /\r?\n\s*\.\.\.\(process\.env\["TEST_EXTRACT"\][\s\S]*?:\s*\[\]\),/,
    "",
    "extractor project block in vitest.config.ts",
  );
  out = out.replace(
    "pnpm exec cross-env TDEVELOPER=1 vitest run --coverage --coverage.reporter=html",
    "pnpm exec vitest run --coverage --coverage.reporter=html",
  );
  return out;
}

function adaptOxfmtrc(source: string): string {
  return replaceRequired(
    source,
    /"ignorePatterns": \[[\s\S]*?\]/,
    '"ignorePatterns": ["dist", "node_modules", "coverage"]',
    "ignorePatterns in .oxfmtrc.json",
  );
}

function adaptOxlintrc(source: string): string {
  return replaceRequired(
    source,
    /"ignorePatterns": \[[\s\S]*?\]/,
    '"ignorePatterns": ["dist", "node_modules", "coverage"]',
    "ignorePatterns in .oxlintrc.json",
  );
}

function adaptRgignore(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "tp/")
    .join("\n");
}

function adaptGitignore(source: string): string {
  if (source.includes("data/i18n-schema.json")) {
    return source;
  }
  return `${source.trimEnd()}\ndata/i18n-schema.json\n`;
}

// ---------------------------------------------------------------------------
// Extraction pipeline
// ---------------------------------------------------------------------------

async function validateTargetDirectory(
  outDir: string,
  force: boolean,
): Promise<void> {
  const resolvedOut = path.resolve(outDir);
  const resolvedRepo = path.resolve(REPO_ROOT);
  const compareOut =
    process.platform === "win32" ? resolvedOut.toLowerCase() : resolvedOut;
  const compareRepo =
    process.platform === "win32" ? resolvedRepo.toLowerCase() : resolvedRepo;

  if (compareOut === compareRepo) {
    throw new Error(
      `Refusing to extract into the source repository root '${resolvedRepo}'.`,
    );
  }

  try {
    const info = await stat(resolvedOut);
    if (!info.isDirectory()) {
      throw new Error(
        `Target path '${resolvedOut}' already exists and is not a directory.`,
      );
    }
    const existing = await readdir(resolvedOut);
    if (existing.length > 0 && !force) {
      throw new Error(
        `Target directory '${resolvedOut}' is not empty. Pass --force to overwrite.`,
      );
    }
  } catch (err) {
    if (
      err instanceof Error &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return;
    }
    throw err;
  }
}

export async function extractFramework(opts: ExtractOptions): Promise<void> {
  if (!isValidProjectName(opts.projectName)) {
    throw new Error(
      `Invalid project name '${opts.projectName}'. Use lowercase letters, digits, and hyphens starting with a letter (e.g., 'my-cli').`,
    );
  }

  const outDir = path.resolve(opts.outDir);
  await validateTargetDirectory(outDir, opts.force);
  await mkdir(outDir, { recursive: true });

  // 1. Copy everything under src/libs/core (including corevendoring)
  const coreDir = path.join(REPO_ROOT, "src", "libs", "core");
  const coreFiles = await listFilesRecursive(coreDir);
  for (const absPath of coreFiles) {
    const relPath = path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
    const isFastStringWidth = relPath.endsWith(
      "corevendoring/faststringwidth.ts",
    );
    await copySourceFile(
      relPath,
      outDir,
      isFastStringWidth
        ? (content) => replaceProjectNameText(content, opts.projectName)
        : undefined,
    );
  }

  // 2. Types: types.ts, build-constants.d.ts, and adapted index.ts
  await copySourceFile("src/libs/types/types.ts", outDir);
  try {
    await copySourceFile("src/libs/types/build-constants.d.ts", outDir);
  } catch {
    await writeText(
      path.join(outDir, "src/libs/types/build-constants.d.ts"),
      "",
    );
  }
  await writeText(
    path.join(outDir, "src/libs/types/index.ts"),
    buildTypesIndex(),
  );

  // 3. Entrypoints & command registry
  await copySourceFile("bin/start.ts", outDir);
  await copySourceFile("src/main.ts", outDir);
  await writeText(path.join(outDir, "src/index.ts"), buildSrcIndex());
  await writeText(path.join(outDir, "src/cmap.ts"), buildCmap());

  // 4. Commands: help, config (core subcommands + empty project stub), and hello.ts
  await copySourceFile("src/commands/helpcommand.ts", outDir, (content) =>
    replaceProjectNameText(content, opts.projectName),
  );
  await copySourceFile("src/commands/configcommand.ts", outDir);
  for (const relPath of CORE_CONFIG_SUBCOMMAND_FILES) {
    await copySourceFile(relPath, outDir, (content) =>
      replaceProjectNameText(content, opts.projectName),
    );
  }
  await writeText(
    path.join(outDir, "src/commands/config/project.ts"),
    buildConfigProjectStub(),
  );
  await writeText(
    path.join(outDir, "src/commands/hello.ts"),
    buildHelloCommand(opts.projectName),
  );

  // 5. Data: template.config.json and core + hello en-US.json
  const sourceEnUs = JSON.parse(
    await readSourceText("data/i18n/en-US.json"),
  ) as Record<string, unknown>;
  await writeText(
    path.join(outDir, "data/config/template.config.json"),
    buildTemplateConfigJson(),
  );
  await writeText(
    path.join(outDir, "data/i18n/en-US.json"),
    buildEnUsJson(sourceEnUs, opts),
  );

  // 6. Build and tooling scripts
  await copySourceFile("build.ts", outDir, adaptBuildTs);
  await copySourceFile("scripts/atomicwrite.ts", outDir);
  await copySourceFile("scripts/cleanstrings.ts", outDir, adaptCleanStrings);
  await copySourceFile("scripts/compile_sea.ts", outDir, (content) =>
    adaptCompileSea(content, opts.projectName),
  );
  await copySourceFile("scripts/i18nvalidator.ts", outDir, adaptI18nValidator);
  await writeText(
    path.join(outDir, "scripts/configvalidator.ts"),
    buildConfigValidator(),
  );
  await writeText(
    path.join(outDir, "scripts/translationschemagenerator.ts"),
    buildTranslationSchemaGenerator(),
  );
  await writeText(
    path.join(outDir, "scripts/make_project_translations.ts"),
    buildMakeProjectTranslations(opts.projectName),
  );

  // 7. Core tests (copied verbatim) + starter hello integration test
  for (const relPath of CORE_TEST_FILES) {
    await copySourceFile(relPath, outDir);
  }
  await writeText(
    path.join(outDir, "tests/integration/hello.test.ts"),
    buildHelloIntegrationTest(opts.projectName),
  );

  // 8. Package metadata, configs, dotfiles (omitting .mgignore), legal, AGENTS.md
  // Copy core framework documentation (`docs/devcore/`)
  const devCoreDocsDir = path.join(REPO_ROOT, "docs", "devcore");
  const devCoreDocFiles = await listFilesRecursive(devCoreDocsDir);
  for (const absPath of devCoreDocFiles) {
    const relPath = path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
    await copySourceFile(relPath, outDir);
  }

  const sourcePkg = JSON.parse(await readSourceText("package.json")) as Record<
    string,
    unknown
  >;
  await writeText(
    path.join(outDir, "package.json"),
    buildPackageJson(sourcePkg, opts),
  );

  for (const relPath of VERBATIM_DOTFILES) {
    await copySourceFile(
      relPath,
      outDir,
      relPath === ".gitignore" ? adaptGitignore : undefined,
    );
  }
  await copySourceFile(".oxfmtrc.json", outDir, adaptOxfmtrc);
  await copySourceFile(".oxlintrc.json", outDir, adaptOxlintrc);
  await copySourceFile(".rgignore", outDir, adaptRgignore);
  await copySourceFile("vitest.config.ts", outDir, adaptVitestConfig);

  const sourceLicense = await readSourceText("LICENSE");
  await writeText(
    path.join(outDir, "LICENSE"),
    buildLicense(sourceLicense, opts),
  );
  await writeText(path.join(outDir, "NOTICE"), buildNotice(opts));
  await writeText(
    path.join(outDir, "AGENTS.md"),
    AGENTS_MD_TEMPLATE.replace(/\{\{PROJECT_NAME\}\}/g, opts.projectName),
  );
}

// ---------------------------------------------------------------------------
// CLI entrypoint (interactive prompts + CLI flag overrides)
// ---------------------------------------------------------------------------

function printUsage(): void {
  console.log(`Usage: node ./scripts/extract_framework.ts [options]

Extracts the generic CLI framework into a new standalone TypeScript project.

Options:
  -n, --name <name>           Project & CLI binary name (kebab-case, e.g. my-cli)
  -o, --out <dir>             Target output directory (default: ../<name>)
  -d, --description <text>    Package description
  -a, --author <name>         Developer / author name(s)
  -u, --url <url>             Project repository URL
      --year <year>           Copyright year for LICENSE (default: current year)
  -f, --force                 Allow extracting into a non-empty directory
  -y, --yes                   Skip interactive prompts and use defaults/flags
  -h, --help                  Show this help message
`);
}

async function promptLine(
  rl: ReturnType<typeof createInterface>,
  label: string,
  defaultValue?: string,
): Promise<string> {
  const suffix =
    defaultValue !== undefined && defaultValue !== ""
      ? ` (${defaultValue})`
      : "";
  const answer = (await rl.question(`${label}${suffix}: `)).trim();
  return answer || defaultValue || "";
}

async function collectOptions(): Promise<ExtractOptions | null> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      name: { type: "string", short: "n" },
      out: { type: "string", short: "o" },
      description: { type: "string", short: "d" },
      author: { type: "string", short: "a" },
      url: { type: "string", short: "u" },
      year: { type: "string" },
      force: { type: "boolean", short: "f", default: false },
      yes: { type: "boolean", short: "y", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    printUsage();
    return null;
  }

  const defaultYear = String(new Date().getFullYear());

  if (values.yes) {
    if (!values.name) {
      throw new Error("--name is required when running with --yes.");
    }
    const projectName = values.name.trim();
    const author = values.author?.trim() || DEFAULT_AUTHOR;
    const defaultUrl =
      author && author !== DEFAULT_AUTHOR && !/\s/.test(author)
        ? `https://github.com/${author}/${projectName}`
        : "";
    return {
      projectName,
      outDir: values.out
        ? path.resolve(values.out)
        : path.resolve(REPO_ROOT, "..", projectName),
      description:
        values.description?.trim() || "A TypeScript CLI application.",
      author,
      url: values.url !== undefined ? values.url.trim() : defaultUrl,
      copyrightYear: values.year?.trim() || defaultYear,
      force: values.force,
    };
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    let projectName = values.name?.trim() ?? "";
    while (!isValidProjectName(projectName)) {
      if (projectName !== "") {
        console.error(
          "Project name must start with a lowercase letter and contain only lowercase letters, digits, and hyphens (e.g. my-cli).",
        );
      }
      projectName = await promptLine(rl, "Project name");
    }

    const defaultOut = path.resolve(REPO_ROOT, "..", projectName);
    const outDir = values.out
      ? path.resolve(values.out)
      : path.resolve(await promptLine(rl, "Output directory", defaultOut));

    const description =
      values.description?.trim() ||
      (await promptLine(rl, "Description", "A TypeScript CLI application."));

    const author =
      values.author?.trim() ||
      (await promptLine(rl, "Developer / author name(s)", DEFAULT_AUTHOR));

    const suggestedUrl =
      author && author !== DEFAULT_AUTHOR && !/\s/.test(author)
        ? `https://github.com/${author}/${projectName}`
        : "";
    const url =
      values.url !== undefined
        ? values.url.trim()
        : await promptLine(rl, "Repository URL", suggestedUrl);

    const copyrightYear =
      values.year?.trim() ||
      (await promptLine(rl, "Copyright year", defaultYear));

    console.log("\nExtraction summary:");
    console.log(`  Name:        ${projectName}`);
    console.log(`  Output dir:  ${outDir}`);
    console.log(`  Description: ${description}`);
    console.log(`  Author:      ${author}`);
    console.log(`  URL:         ${url || "(none)"}`);
    console.log(`  Copyright:   ${copyrightYear} ${author}`);

    const confirm = (await rl.question("\nProceed? (Y/n): "))
      .trim()
      .toLowerCase();
    if (confirm !== "" && confirm !== "y" && confirm !== "yes") {
      console.log("Extraction cancelled.");
      return null;
    }

    return {
      projectName,
      outDir,
      description,
      author,
      url,
      copyrightYear,
      force: values.force,
    };
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = await collectOptions();
  if (!opts) return;

  await extractFramework(opts);

  console.log(`\nFramework extracted successfully to: ${opts.outDir}`);
  console.log("\nNext steps:");
  console.log(`  cd "${opts.outDir}"`);
  console.log("  pnpm install");
  console.log("  pnpm test");
  console.log("  pnpm build:esbuild");
  console.log(`  pnpm start:dev hello`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
