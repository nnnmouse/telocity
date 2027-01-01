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
const CORE_ISOLATION_SAFE: string[] = [
  "tests/unit/cleanstrings.test.ts",
  "tests/unit/cmap.test.ts",
  "tests/unit/completions.test.ts",
  "tests/unit/core.test.ts",
  "tests/unit/i18n.test.ts",
  "tests/unit/launch.test.ts",
];

const PROJECT_ISOLATION_SAFE: string[] = [
  "tests/unit/agent.environment.test.ts",
  "tests/unit/comments.test.ts",
  "tests/unit/compare.test.ts",
  "tests/unit/llm.argconfig.test.ts",
  "tests/unit/llm.network.test.ts",
  "tests/unit/llm.responses.test.ts",
  "tests/unit/llm.strategies.test.ts",
  "tests/unit/llm.streamer.test.ts",
  "tests/unit/paginatedreader.test.ts",
  "tests/unit/sessionid.test.ts",
  "tests/unit/tokencounter.test.ts",
];

const ISOLATION_SAFE = [...CORE_ISOLATION_SAFE, ...PROJECT_ISOLATION_SAFE];

/**
 * Tooling tests excluded from standard test lifecycles (`pnpm test`,
 * `test:watch`, `test:coverage`, `test:shared`). Run explicitly via
 * `pnpm test:extract`.
 */
const PROJECT_EXCLUDED_TESTS: string[] = [
  "tests/unit/extract-framework.test.ts",
];

const CORE_COVERAGE_EXCLUDE: string[] = [
  // Type declarations and re-export-only barrels add rows, not logic.
  "**/*.d.ts",
  "src/index.ts",
  "src/libs/core/index.ts",
  "src/libs/types/index.ts",

  // Pure type modules.
  "src/libs/**/types.ts",

  // Vendored third-party implementations in core.
  "src/libs/core/corevendoring/**",
];

const PROJECT_COVERAGE_EXCLUDE: string[] = [
  // Re-export-only project barrels.
  // (`src/libs/comments/index.ts` is deliberately NOT listed: it has logic.)
  "src/libs/agent/index.ts",
  "src/libs/chat/index.ts",
  "src/libs/compare/index.ts",
  "src/libs/LLM/index.ts",

  // Generated assets.
  "src/libs/paginatedreader/paginatedreader.css.ts",

  // Vendored third-party implementations.
  "src/libs/vendoring/**",

  // Intentionally untested: long-running local reader server. Its
  // pagination/HTML pieces are covered through the paginator/export tests.
  "src/commands/rdcommand.ts",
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
          exclude: [...ISOLATION_SAFE, ...PROJECT_EXCLUDED_TESTS],
          isolate: true,
        },
      },
      ...(process.env["TEST_EXTRACT"] === "1" &&
      PROJECT_EXCLUDED_TESTS.length > 0
        ? [
            {
              extends: true,
              test: {
                name: "extractor",
                include: PROJECT_EXCLUDED_TESTS,
                isolate: true,
              },
            },
          ]
        : []),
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
      exclude: [...CORE_COVERAGE_EXCLUDE, ...PROJECT_COVERAGE_EXCLUDE],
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
