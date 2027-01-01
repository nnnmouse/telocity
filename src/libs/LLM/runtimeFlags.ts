/**
 * LLM-specific terminal output flags derived once from environment variables
 * (`NOMD`, `NO_COLOR`, `TNOSTREAM`). Kept in the LLM layer so the generic CLI
 * core singleton carries no streaming/markdown coupling.
 *
 * `NO_STREAM` is writable because commands such as `batch run` toggle it from
 * their `--stream` flag; `NO_MARKDOWN` is read-only after first evaluation.
 */
function parseEnvFlag(name: string): boolean {
  const value = process.env[name];
  return !!value && value !== "false" && value !== "0";
}

let initialized = false;
let noMarkdown = false;
let noStream = false;

function ensureInitialized(): void {
  if (initialized) return;
  const noColor = !!process.env["NO_COLOR"];
  noMarkdown = parseEnvFlag("NOMD") || noColor;
  noStream = parseEnvFlag("TNOSTREAM");
  initialized = true;
}

export const llmRuntimeFlags = {
  get NO_MARKDOWN(): boolean {
    ensureInitialized();
    return noMarkdown;
  },
  get NO_STREAM(): boolean {
    ensureInitialized();
    return noStream;
  },
  set NO_STREAM(value: boolean) {
    ensureInitialized();
    noStream = value;
  },
};
