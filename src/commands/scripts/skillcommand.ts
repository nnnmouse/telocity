import type { Command, PositionalCompletion } from "../../libs/types/index.ts";

import {
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  x,
} from "../../libs/core/index.ts";

const AGENT_SKILL_MD = `# telocity — Agent Usage Guide

CLI for local/API LLM batch processing, one-shot prompting, coding-agent delegation, and plain-text/JSONL utilities. Works on UTF-8 plain text and JSONL (not EPUB/PDF directly).

## Discovery & Environment

- Inspect live presets, templates, and tokenizers before guessing names:
  - \`telocity <cmd> [subcmd] -h\` (or \`telocity help <cmd> [subcmd]\`) prints configured presets (\`PARAM_CONFIGS\`) and flags.
  - User config lives at \`~/.config/telocity/config.json\` (Linux), \`%APPDATA%\\telocity\\config.json\` (Windows), or \`~/Library/Application Support/telocity/config.json\` (macOS).
- Useful env vars for unattended runs:
  - \`NO_COLOR=1\` — strips ANSI colors and disables markdown re-formatting (use when piping/parsing stdout).
  - \`NOMD=1\` — disables markdown formatting only; \`TNOSTREAM=1\` — buffer full output before printing.
  - \`TELOCITYKEY\` — API key used when \`-k/--apikey\` is unset (overrides preset \`apiKey\`).
  - \`TELOCITY_ERRLOG=1\` — prints raw HTTP error payloads; \`DEBUG=1\` / \`VERBOSE=1\` — stack traces.
  - \`REASONING_CONTENT=1\` — prints reasoning blocks in terminal output.

## Critical Rules & Gotchas

- **Fail-on-exists (\`wx\`)**: \`oneshot -o\`, \`batch export\`, \`chat -e -o\`, \`txt strip <in> <out>\`, and \`txt compare\` fail with \`TARGET_EXISTS\` if the output file already exists. Remove it or choose a fresh path first.
- **Append semantics**: \`batch translate\` and \`batch prompt\` **append** to an existing target \`.jsonl\` (continuing \`request-N\` IDs). Delete the target \`.jsonl\` before regenerating from scratch.
- **Resume & auto-naming**: \`batch run <in.jsonl>\` auto-derives \`<stem>_results.jsonl\` when \`[target]\` is omitted and automatically resumes by skipping completed \`custom_id\` entries.
- **In-place mutation**: \`json merge <target.json> <translations.json>\` updates \`<target.json>\` in-place; \`batch merge <orig.jsonl> <retry.jsonl>\` overwrites \`<orig.jsonl>\` if \`[out.jsonl]\` is omitted.
- **Reasoning toggle**: \`-r/--reason\` **inverts** the preset's default reasoning mode (on dual \`reason_and_instruct\` presets); \`-E/--effort <none|minimal|low|medium|high|xhigh|max>\` overrides reasoning effort.
- **Non-interactive safety**: \`config reset\`, \`config models\`, \`config openrouter\`, and \`openrouter remove\` fail without \`-f/--force\` when non-interactive; \`config wipe\` is strictly interactive-TTY-only and cannot be run programmatically. \`chat\` (TTY REPL) and \`reader\` (blocking HTTP server) are interactive/long-running—avoid in blocking shell calls unless explicitly asked.

## Core Workflows

### 1. Batch Translate (\`batch translate\` -> \`batch run\` -> \`batch export\`)
\`\`\`bash
# Optional: preview chunk boundaries before writing JSONL
telocity batch translate -d book.txt [-c 20 | -x "^第\\d+章"]
# Compile line-chunked or regex-chunked JSONL (optional glossary/context file or inline text)
telocity batch translate book.txt book.jsonl -s ja -t en -p <preset> [-c 20 | -x "^第\\d+章"] [-i context.txt]
# Optional: verify token distribution & outliers before running
telocity tokens book.jsonl -p <preset>
# Execute batch (resumable; derives book_results.jsonl)
telocity batch run book.jsonl -b 50 -P 4
# Inspect succeeded / failed / pending counts and error reasons
telocity batch status book.jsonl
# Retry only failed entries, merge back, then export plain text
telocity batch retry book.jsonl book_results.jsonl book_retry.jsonl
telocity batch merge book_results.jsonl book_retry.jsonl
telocity batch export book_results.jsonl book_en.txt
\`\`\`

### 2. Two-Pass Context / General Batch Transform (\`batch prompt\` -> \`batch run\` -> \`oneshot\`)
\`\`\`bash
# Extract per-chunk notes using a config template (-S) or custom prompt (-i, inline or file)
telocity batch prompt -c 200 -S <template_key> book.txt ctx.jsonl
telocity batch run ctx.jsonl
telocity batch export ctx_results.jsonl ctx.txt
# Synthesize chunks with one-shot
telocity oneshot -S <synthesis_key> -i ctx.txt -o context_final.txt
\`\`\`

### 3. One-Shot Prompting (\`oneshot\`)
\`\`\`bash
NO_COLOR=1 TNOSTREAM=1 telocity oneshot "Summarize key changes" -i diff.txt -o summary.txt -p <preset>
# Pipe stdin, attach images (-I glob/colon-list) or audio (-a, mutually exclusive with -I)
cat notes.txt | NO_COLOR=1 telocity oneshot "Extract TODOs as JSON"
telocity oneshot -P <template_key> -c 100 -i book.txt   # partial: first N lines only
\`\`\`

### 4. Headless SWE Agent Delegation (\`swe\`)
Defaults to interactive \`human\` mode and prompts for follow-up on completion. For non-interactive automation, pass \`-y\` (\`--yolo\`) and \`-e\` (\`--exitimmediately\`) with limits:
\`\`\`bash
telocity swe "Fix failing tests in src/" -p <preset> -d /path/to/repo -y -e -s 30 -l 2 -W 300 -o run.traj.json
\`\`\`

### 5. Multi-File Codebase Merge & JSON i18n Diff
\`\`\`bash
# Merge files into one text bundle separated by "--- File: ..." headers (split back via batch prompt -x "^--- File: ")
telocity txt merge ./src ./out -e ts -C -x "tests/**:*.test.ts"
# Extract missing translation keys -> split -> translate -> merge back in-place
telocity json diff en.json fr.json missing_fr.json
telocity json split missing_fr.json ./parts -s 20
telocity json merge fr.json translated_fr.json
\`\`\`

## Command Reference

### LLM Commands
- \`oneshot "<prompt|file>" [out_file]\` — Single prompt. \`-i/--file\`, \`-o/--outfile\`, \`-Y/--sysprompt\` (text or file), \`-p/--params\`, \`-m/--model\`, \`-u/--url\`, \`-k/--apikey\`, \`-S/--pselector\`, \`-P/--partial\`, \`-c/--chunksize\`, \`-I/--image\` (\`png,jpg,gif,webp\`), \`-a/--audio\` (\`mp3,mp4,m4a,wav,webm,...\`), \`-r/--reason\`, \`-E/--effort\`. Reads \`stdin\` when piped. Prompt, \`-S\`, and \`-P\` are mutually exclusive.
- \`swe [task_or_file]\` — Autonomous coding agent with native \`bash\`, \`read\`, \`edit\`, \`write\`, \`fetch\` (rejects legacy \`completions\` endpoints). \`-i/--file\`, \`-o/--outfile\` (trajectory), \`-p/--params\`, \`-m/--model\`, \`-u/--url\`, \`-k/--apikey\`, \`-r/--reason\`, \`-E/--effort\`, \`-I/--image\`, \`-M/--mode <human|confirm|yolo>\`, \`-y/--yolo\`, \`-e/--exitimmediately\`, \`-d/--cwd\`, \`-S/--shell\`, \`-s/--steplimit\`, \`-l/--costlimit\`, \`-W/--timelimit\`, \`-T/--timeout\`, \`-C/--context <full|truncate|compact>\`, \`-K/--contextwindow\`, \`-Y/--sysprompt\`, \`-P/--prompt\`. Reads piped \`stdin\` as context.
- \`chat <log.jsonl> [out.md]\` — Interactive append-only JSONL chat REPL (resumes saved preset metadata), or non-interactive Markdown export with \`-e/--export\` (\`-o/--outfile\` or positional \`[out.md]\`, stdout if omitted; combine with \`-r/--reason\` to include reasoning blocks). \`-p\`, \`-m\`, \`-u\`, \`-k\`, \`-r\`, \`-E\`, \`-Y/--sysprompt\`.
- \`batch <subcommand>\` — Native JSONL batch workflow multitool (bare \`batch\` displays help). Subcommands:
  - \`batch translate <source> [target.jsonl]\` — Compile translation JSONL (or preview chunks with \`-d/--dryrun\`, target optional). \`-s/--source\`, \`-t/--target\`, \`-i/--context\` (text or file), \`-c/--chunksize\`, \`-x/--regex\`, \`-d/--dryrun\`, \`-p/--params\`, \`-m/--model\`, \`-r/--reason\`, \`-E/--effort\`.
  - \`batch prompt [source|-] [target.jsonl]\` — Compile generic prompt JSONL (reads \`stdin\` if omitted or \`-\`; \`-d/--dryrun\` previews chunks without writing). \`-i/--prompt\` (text or file), \`-S/--pselector\` (exclusive with \`-i\`), \`-s/--sysprompt\`, \`-c/--chunksize\`, \`-x/--regex\`, \`-d/--dryrun\`, \`-p/--params\`, \`-m/--model\`, \`-r/--reason\`, \`-E/--effort\`.
  - \`batch run <source.jsonl> [target.jsonl]\` — Execute or resume a JSONL batch natively. \`-b/--batchsize\`, \`-P/--parallel\`, \`-p/--params\`, \`-m/--model\`, \`-u/--url\`, \`-k/--apikey\`, \`-r/--reason\`, \`-E/--effort\`, \`-F/--force\` (take over existing/stale lock), \`-T/--stream\` (when batchsize=1).
  - \`batch retry <source.jsonl> <results.jsonl> <retry_out.jsonl>\` — Retry only the failed requests from \`<results.jsonl>\` into \`<retry_out.jsonl>\`. Same execution flags as \`batch run\`.
  - \`batch status <source.jsonl> [results.jsonl]\` — Offline progress & failure summary (accepts request+results pair or results-only JSONL).
  - \`batch merge <orig.jsonl> <retry.jsonl> [out.jsonl]\` — Merge successful retry entries back into \`<orig.jsonl>\` (overwrites in-place if \`[out.jsonl]\` is omitted; optional \`-p/--params\` for codec resolution).
  - \`batch export <results.jsonl> [target.txt]\` — Export successful response text from a completed results JSONL to plain text (\`wx\`, auto-derives \`<stem>.txt\` if omitted).
- \`openrouter <subcommand>\` — OpenRouter multitool (bare \`openrouter\` displays help). Subcommands:
  - \`openrouter key\` — Display OpenRouter API key limits, credits, and usage (\`-k\`, \`-p\`).
  - \`openrouter prep <source.jsonl> [target.json]\` — Convert Telocity JSONL to OpenRouter Batch API JSON (default \`<stem>_or.json\`, streaming-safe key order). \`-m/--model\`, \`-e/--endpoint\`, \`-P/--provider <slugs>\`, \`-n/--nofallbacks\`, \`-c/--callback <https-url>\`, \`-p/--params\` (\`metadata.orBatch\`), \`-F/--force\`.
  - \`openrouter run <batch.json|batch_id> [target.jsonl]\` — Submit unsent batch JSON or check/retrieve paginated results as Telocity-compatible JSONL reordered to input \`custom_id\` order (with synthetic error lines for missing IDs so \`batch retry\` can rerun them). \`-k\`, \`-p\`, \`-w/--wait\`, \`-i/--interval <sec>\`, \`-R/--resubmit\`, \`-F/--force\`.
  - \`openrouter list\` — List OpenRouter batches (\`-s/--status\`, \`-l/--limit\`, \`-A/--after\`, \`-a/--all\`, \`-k\`, \`-p\`).
  - \`openrouter cancel <batch.json|batch_id>\` — Cancel a running OpenRouter batch (\`-k\`, \`-p\`).
  - \`openrouter remove <batch.json|batch_id>\` — Delete a finished OpenRouter batch and local state (\`-f/--force\` required when non-interactive, \`-k\`, \`-p\`).
  - \`openrouter stats <results.jsonl>\` — Offline summary of cost, tokens, cache hits, models, providers, and failures.

### Text, JSON, Reader, Config & Script Commands
- \`tokens [file]\` — Exact token stats (total/avg/median + 2x–3x and >3x outlier anomalies); auto-detects JSONL vs plaintext, supports \`stdin\`. \`-p/--params\`, \`-c/--chunksize\`, \`-r/--raw\`.
- \`txt <subcommand>\` — Plain-text and file utilities multitool (bare \`txt\` displays help). Subcommands:
  - \`txt strip [source|-] [target]\` — Strip/extract delimiters or clean text (omitted target writes stdout). \`-s/--startdelimiter\`, \`-e/--enddelimiter\`, \`-p/--params\` (preset \`stripTags\`), \`-x/--extracttag\`, \`-c/--compress\`, \`-b/--brainrot\`, \`-u/--unformat\`, \`-C/--stripcomments\`, \`-l/--lang\`.
  - \`txt merge <src_dir> [target_dir] -e <ext>\` — Recursively merge files (\`-i/--include\`, \`-x/--exclude\` colon-globs or pattern file; reads \`.mginclude\`/\`.mgignore\`, \`-n/--noignore\`, \`-C/--stripcomments\`).
  - \`txt split <source> [target_dir]\` — Line-aligned split by size (\`-s/--size <MB>\`, default 5; defaults to \`<stem>_split/\`).
  - \`txt compare <file1> <file2> <target>\` — Side-by-side or interleaved plain-text diff of text or Telocity output JSONL (auto-extracts JSONL & strips markdown). \`-w/--width <N|L:R>\`, \`-s/--separator\`, \`-a/--align\` (Gale–Church for mismatched lines), \`-f/--force\`, \`-i/--interleaved\`, \`-g/--gap\`, \`-n/--numbers\`, \`-c/--cjkpad\`, \`-k/--keepmarkdown\`.
  - \`txt avg [source]\` — Average graphemes and bytes per non-empty line (supports \`stdin\`).
- \`json <subcommand>\` — Structured JSON translation multitool (bare \`json\` displays help). Subcommands:
  - \`json diff <src.json> <target.json> [out.json]\` — Extract missing keys (default output \`missing_strings.json\`).
  - \`json merge <target.json> <translations.json>\` — Deep-merge translations into \`<target.json>\` in-place.
  - \`json split <src.json> <out_dir> [-s/--size KB]\` — Split preserving object hierarchy (default 20 KB).
- \`reader [source]\` — Local web paginated reader (\`-p/--port\`, default 33636; supports whole-book search via \`/\` or \`Ctrl+F\` and auto content-level RTL).
- \`config <subcommand>\` — Configuration and state-directory multitool (bare \`config\` displays help). Subcommands:
  - \`config edit\` — Open \`config.json\` in \`$EDITOR\` or a fallback editor.
  - \`config lang <locale>\` — Set persisted UI locale in \`locale.json\`.
  - \`config reset [-f/--force]\` — Delete \`config.json\` and \`locale.json\` so defaults regenerate.
  - \`config models [model]\` — List (\`-l/--list\`) or delete downloaded tokenizer files (\`-m/--model\`, \`-b/--bin\`, \`-a/--all\`, \`-f/--force\`).
  - \`config openrouter [batch.json|batch_id]\` — List (\`-l/--list\`) or delete local OpenRouter batch tracking records (\`-a/--all\`, \`-f/--force\`).
  - \`config wipe\` — Delete all contents of Telocity's state directory (interactive TTY only; requires typing \`I_KNOW_WHAT_I_AM_DOING\`).
- \`scripts <subcommand>\` — Standalone output generators (bare \`scripts\` displays help). Subcommands:
  - \`scripts completions\` — Print the Bash completion script to stdout (redirect to a file and source in \`.bashrc\`).
  - \`scripts reader\` — Print a self-contained offline HTML paginated reader to stdout (save as \`.html\` for \`file://\` use).
  - \`scripts skill\` — Print this concise Markdown agent usage guide to stdout.`;

/**
 * `telocity scripts skill`
 *
 * Prints the hand-maintained agent usage guide (`AGENT_SKILL_MD`) verbatim.
 * Keep this document in sync whenever any command's behavior, flags, or
 * positionals change.
 */
export default class ScriptsSkillCommand implements Command {
  static get allowPositionals(): boolean {
    return false;
  }

  static get positionalCompletion(): PositionalCompletion {
    return "none";
  }

  static get options() {
    return {
      help: { type: "boolean", short: "h" },
    } as const;
  }

  // oxlint-disable-next-line require-await
  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof ScriptsSkillCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.scripts.subcommandHelp.skill,
          Cmd.options,
        ),
      );
      return 0;
    }

    log(AGENT_SKILL_MD);
    return 0;
  }
}
