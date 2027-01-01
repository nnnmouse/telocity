import { defineConfig } from "vitest/config";

/**
 * Test files that may share one module registry and process (`isolate: false`).
 *
 * Every entry was audited against the same checklist, and must keep satisfying
 * it before being added:
 *
 * - No `main()` / command execution (no config reload, no state directory use).
 * - No `configInit`/`reloadConfig`, so the shared `config` module variable is
 *   never rewritten by one file for the next one to observe.
 * - No `process.chdir` and no `process.env` writes that outlive the file.
 * - No writes to the real state directory and no long-lived servers/sockets.
 * - Every spy, fake timer and `process.stdin` override is restored in
 *   `afterEach`/`finally`, so nothing leaks into the next file.
 *
 * These are all pure, in-memory unit tests: they read the initialized app state
 * (i18n strings, grapheme segmenter) and construct objects, nothing more.
 *
 * Verified with all of them packed into a single worker:
 *   pnpm test:shared
 * Note that `isolate: false` only pays off when files outnumber workers; on a
 * machine with one worker per file it changes nothing measurable, so the list
 * below is about safety and intent more than raw speed.
 */
const ISOLATION_SAFE = [
  "tests/unit/agent.environment.test.ts",
  "tests/unit/cmap.test.ts",
  "tests/unit/comments.test.ts",
  "tests/unit/compare.test.ts",
  "tests/unit/core.test.ts",
  "tests/unit/launch.test.ts",
  "tests/unit/llm.argconfig.test.ts",
  "tests/unit/llm.network.test.ts",
  "tests/unit/llm.responses.test.ts",
  "tests/unit/llm.strategies.test.ts",
  "tests/unit/llm.streamer.test.ts",
  "tests/unit/paginatedreader.test.ts",
  "tests/unit/sessionid.test.ts",
  "tests/unit/tokencounter.test.ts",
];

/**
 * Coverage is scoped to first-party, shipped TypeScript source.
 *
 * Non-source files (tests, scripts, data/config JSON, package metadata) are
 * kept out so the report reflects the code this project owns and maintains.
 */
export default defineConfig({
  test: {
    environment: "node",
    /**
     * The split is explicit rather than a global switch: only the audited files
     * above share a process, and everything else keeps the default isolation.
     */
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          include: ISOLATION_SAFE,
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          include: ["tests/**/*.test.ts"],
          exclude: ISOLATION_SAFE,
          isolate: true,
        },
      },
    ],
    coverage: {
      provider: "v8",
      // Keep routine runs terminal-only: no `coverage/` tree written to disk.
      // Ask for a browsable report explicitly when needed:
      //   pnpm exec cross-env TDEVELOPER=1 vitest run --coverage --coverage.reporter=html
      reporter: ["text"],
      // Keep the report useful while tests are still being written.
      reportOnFailure: true,
      // Focus the table on files that still have uncovered code.
      skipFull: true,
      include: ["src/**/*.ts"],
      exclude: [
        // Type declarations and re-export-only barrels add rows, not logic.
        // (`src/libs/comments/index.ts` is deliberately NOT listed: it has logic.)
        "**/*.d.ts",
        "src/index.ts",
        "src/libs/agent/index.ts",
        "src/libs/chat/index.ts",
        "src/libs/compare/index.ts",
        "src/libs/core/index.ts",
        "src/libs/LLM/index.ts",
        "src/libs/types/index.ts",

        // Pure type modules. `src/libs/types/LLMTypes.ts` is deliberately NOT
        // listed because it exports runtime constants.
        "src/libs/**/types.ts",

        // Generated assets.
        "src/libs/paginatedreader/paginatedreader.css.ts",

        // Vendored third-party implementations. They ship and are exercised by
        // the tokenizer/string-width tests, but are not first-party code.
        "src/libs/vendoring/**",
        "src/libs/core/corevendoring/**",

        // Intentionally untested: long-running local reader server. Its
        // pagination/HTML pieces are covered through the paginator/export tests.
        "src/commands/rdcommand.ts",
      ],
      // Regression floors, intentionally a few points below the current
      // numbers so day-to-day work has headroom. Ratchet upward as coverage
      // improves.
      thresholds: {
        statements: 78,
        branches: 69,
        functions: 85,
        lines: 78,
      },
    },
  },
});
