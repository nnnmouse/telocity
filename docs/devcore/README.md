# Core CLI Framework — Getting Started

A zero-runtime-dependency, strict TypeScript (ESM, Node.js) CLI framework
extracted from `telocity`. It gives you lazy command & nested subcommand
dispatch, strict argv parsing, localized i18n strings and help screens, atomic
user configuration with `TEMPLATES` expansion, a built-in `config` multitool
(`edit`, `lang`, `reset`, `wipe`), Bash completion generation, esbuild + Node
Single Executable Application (SEA) packaging, and an audited Vitest test
harness out of the box.

- **Architecture orientation:** [codemap.md](./codemap.md)
- **Public API reference:** [api.md](./api.md)

---

## 1. Extracting a New CLI Project

From the `telocity` repository root, run the extraction script:

```bash
# Interactive mode (prompts for project name, output directory, description, author, URL, copyright year)
pnpm extract
```

Or run non-interactively with flags:

```bash
node ./scripts/extract_framework.ts \
  --name my-cli \
  --out ../my-cli \
  --description "A focused developer CLI." \
  --author "Your Name" \
  --url "https://github.com/your-username/my-cli" \
  --year 2027 \
  --yes
```

### Extractor Options

| Flag                       | Description                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `-n, --name <name>`        | Project & CLI binary name (kebab-case: `^[a-z][a-z0-9-]*$`).                                    |
| `-o, --out <dir>`          | Target output directory (defaults to `../<name>`).                                              |
| `-d, --description <text>` | Package description (also used in generic CLI help).                                            |
| `-a, --author <name>`      | Developer / author name(s) written to `package.json` and `LICENSE` (defaults to `"Your Name"`). |
| `-u, --url <url>`          | Repository URL written to `package.json`.                                                       |
| `--year <year>`            | Copyright year written to `LICENSE` (defaults to current year).                                 |
| `-f, --force`              | Allow writing into an existing non-empty target directory.                                      |
| `-y, --yes`                | Skip interactive prompts and accept flags/defaults (requires `--name`).                         |

### What Gets Scaffolded

- Full `src/libs/core/` (including vendored `faststringwidth.ts`) and core types (`src/libs/types/types.ts`, `build-constants.d.ts`, starter `index.ts`).
- Entry points (`bin/start.ts`, `src/main.ts`, `src/index.ts`, `src/cmap.ts`).
- Built-in `help` and `config` (`edit`, `lang`, `reset`, `wipe` + empty `src/commands/config/project.ts`) commands, plus a working starter command `src/commands/hello.ts`.
- Minimal `data/config/template.config.json` and pruned core + `hello` `data/i18n/en-US.json`.
- Build, lint, format, i18n, config validation, and SEA packaging tooling (`build.ts`, `scripts/*`, `tsconfig.json`, `vitest.config.ts`, `.oxfmtrc.json`, `.oxlintrc.json`, etc.).
- Verbatim core unit & integration test suite (`tests/coretestutils.ts`, `tests/unit/*`, `tests/integration/*`, plus `tests/integration/hello.test.ts`).
- `package.json` (`version: "0.0.1"`, copying `telocity`'s `devDependencies` verbatim), updated `LICENSE`, tailored `NOTICE`, `AGENTS.md`, and this `docs/devcore/` folder.

### Post-Extraction Quickstart

```bash
cd ../my-cli
pnpm install
pnpm test
pnpm build:esbuild
pnpm start:dev hello --name "World"
pnpm start:dev help
```

---

## 2. How the Program Works

### Boot & Dispatch Lifecycle

1. `bin/start.ts` (or compiled `dist/start.js`) calls `main(process.argv.slice(2), true)` and assigns the returned number to `process.exitCode`.
2. `main()` runs `configInit(isInteractive)` **before** inspecting arguments:
   - Initializes `AppStateSingleton` (`x.a` / `x.appState`), loading package metadata, OS-specific `STATE_DIR`, active locale, and `en-US` + locale overlay strings (`a.s`).
   - Loads `STATE_DIR/config.json` (creating `STATE_DIR` and copying `data/config/template.config.json` via `prepareDefaultConfig()` on first run) and expands `TEMPLATES`.
3. `main()` checks for a leading `--version` flag, extracts the first non-flag token as the command alias (defaulting to `help`), and calls `applyCommand()`.
4. `applyCommand()` lazily imports the command from `src/cmap.ts`, walks any declared `static subcommands` chain lazily, instantiates the command, and executes `command.execute(argv)`.
5. Any thrown error is logged in red (`DEBUG=1` or `VERBOSE=1` also prints stack traces) and returns `1`.
6. `finally` runs `runShutdownHooks()` so subsystems can cleanly release handles before process exit.

### Files You Use vs. Files You Edit

| Role                                    | Files                                                                                                                                                                                                         | Guidance                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Framework APIs (use, rarely edit)**   | `src/libs/core/*`, `src/libs/types/types.ts`, `src/main.ts`, `src/commands/helpcommand.ts`, `src/commands/configcommand.ts`, `src/commands/config/{edit,lang,reset,wipe}command.ts`, `tests/coretestutils.ts` | Import via `src/libs/core/index.ts` and `src/libs/types/index.ts`. See [api.md](./api.md). |
| **Application extension points (edit)** | `src/cmap.ts`, `src/commands/*`, `src/commands/config/project.ts`, `src/libs/types/index.ts`, `data/config/template.config.json`, `data/i18n/en-US.json`, `scripts/configvalidator.ts`                        | Register your commands, subcommands, config fields, and localized strings here.            |

### `STATE_DIR` Locations

- **Windows:** `%APPDATA%\<name>` (fallback: `%USERPROFILE%\AppData\Roaming\<name>`)
- **Linux:** `$XDG_CONFIG_HOME/<name>` (fallback: `~/.config/<name>`)
- **macOS:** `~/Library/Application Support/<name>`

---

## 3. Worked Examples

### Example 1: Adding a Top-Level Command

1. **Create `src/commands/greetcommand.ts`:**

```ts
import type { Command } from "../libs/types/index.ts";

import {
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";

export default class GreetCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
      shout: { type: "boolean", short: "s", default: false },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  // oxlint-disable-next-line require-await
  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof GreetCommand;

    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (values.help) {
      log(generateHelpText(a.s.help.commands.greet, Cmd.options));
      return 0;
    }

    const who = positionals[0] ?? "friend";
    const text = simpleTemplate(a.s.m.c.greet.line, { Who: who });
    log(values.shout ? text.toUpperCase() : text);
    return 0;
  }
}
```

2. **Register it in `src/cmap.ts`:**

```ts
const commandMap = {
  config: () => import("./commands/configcommand.ts").then((m) => m.default),
  greet: () => import("./commands/greetcommand.ts").then((m) => m.default),
  hello: () => import("./commands/hello.ts").then((m) => m.default),
  help: () => import("./commands/helpcommand.ts").then((m) => m.default),
} as const;
```

3. **Add matching i18n keys in `data/i18n/en-US.json`:**
   - `help.generic.commandDescriptions.greet`
   - `help.commands.greet` (`usage`, `description`, `flags.help`, `flags.shout`)
   - `m.c.greet.line`: `"Welcome, {{ .Who }}!"`
   - Run `pnpm schema` to sort/format `en-US.json`. (`tests/unit/cli-parity.test.ts` and `pnpm clean:strings` automatically enforce 1-to-1 parity between `Command.options`, `cmap.ts`, and `en-US.json`.)

4. **Test it in `tests/integration/greet.test.ts`:**

```ts
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initCoreTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  type TestEnvironment,
  withCapturedConsole,
} from "../coretestutils.ts";

describe("greet command", () => {
  let env: TestEnvironment;

  beforeAll(async () => {
    await initCoreTest();
    env = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(env);
  });

  test("prints a shouted greeting", async () => {
    const out = await withCapturedConsole(async () => {
      expect(await main(["greet", "Ada", "--shout"], false)).toBe(0);
    });
    expect(out).toContain("WELCOME, ADA!");
  });
});
```

### Example 2: Adding a Project-Specific `config` Subcommand

Drop your subcommand class under `src/commands/config/cachecommand.ts`, add its
help entry under `help.commands.config.subcommands.cache` and
`help.commands.config.subcommandHelp.cache` in `data/i18n/en-US.json`, and
register its lazy loader in `src/commands/config/project.ts`:

```ts
import type { CommandLoader } from "../../libs/types/index.ts";

export const projectConfigSubcommands: Record<string, CommandLoader> = {
  cache: () => import("./cachecommand.ts").then((m) => m.default),
};
```

`ConfigCommand` merges `projectConfigSubcommands` automatically — no edits to
`src/commands/configcommand.ts` needed.

### Example 3: Extending Typed `AppConfig`

Keep three files in sync whenever you add a config field:

1. **`src/libs/types/index.ts`**: convert `export type AppConfig = BaseAppConfig;` to:
   ```ts
   export interface AppConfig extends BaseAppConfig {
     CONCURRENCY: number;
     ENDPOINT_URL: string;
   }
   ```
2. **`data/config/template.config.json`**: add default values (`"CONCURRENCY": 4`, `"ENDPOINT_URL": "https://api.example.com"`).
3. **`scripts/configvalidator.ts`**: add the fields to `appConfigSchema.properties` and `required`.

Then read live values anywhere through the module binding:

```ts
import { config as appConfig, reloadConfig } from "../libs/core/index.ts";

const limit = appConfig.CONCURRENCY;
await reloadConfig(); // re-reads STATE_DIR/config.json and updates appConfig
```

### Example 4: Bounded Concurrency + Atomic Writes + Shutdown Cleanup

```ts
import path from "node:path";

import {
  atomicWriteFile,
  miniGlob,
  registerShutdownHook,
  runConcur,
} from "../libs/core/index.ts";

const controller = new AbortController();
registerShutdownHook(() => controller.abort());

const files = await miniGlob("**/*.txt", {
  cwd: inputDir,
  ignore: ["**/node_modules/**", "**/dist/**"],
  nodir: true,
  absolute: true,
});

const tasks = files.map((file) => async () => {
  const result = await transformFile(file, controller.signal);
  await atomicWriteFile(path.join(outputDir, path.basename(file)), result);
});

await runConcur(tasks, { concurrency: 8 });
```

---

## 4. Development & Packaging Scripts

| Command                       | Purpose                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `pnpm pretest`                | Runs `clean:strings`, `typecheck`, `lint`, `i18ns`, and `confs`.                                                            |
| `pnpm test`                   | Runs `pretest` followed by the full Vitest suite.                                                                           |
| `pnpm test:shared`            | Runs `ISOLATION_SAFE` unit tests in one worker (`--no-file-parallelism`).                                                   |
| `pnpm test:coverage`          | Runs Vitest with v8 coverage and threshold ratchets.                                                                        |
| `pnpm fmt` / `pnpm fmt:check` | Formats or checks formatting with `oxfmt`.                                                                                  |
| `pnpm schema`                 | Sorts/formats `data/i18n/*.json` and writes `data/i18n-schema.json`.                                                        |
| `pnpm translate`              | Generates missing locale overlays using an external `telocity` install (register newly generated locales in `src/cmap.ts`). |
| `pnpm build:esbuild`          | Bundles `dist/start.js` and `dist/index.js` without wiping existing `dist/` binaries.                                       |
| `pnpm build`                  | Cleans `dist/` and runs `build:esbuild`.                                                                                    |
| `pnpm sea:package`            | Bundles with `--sea` and compiles a standalone executable via `node --build-sea`.                                           |
