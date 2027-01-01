# telocity

A CLI thing for poking at local LLMs. Only works with plain text files (use [calibre](https://github.com/kovidgoyal/calibre)'s ebook-convert, luke) Not a srs script, just a playground for myself.

## Installation

Node+script bundle on Windows: just download the SEA package in Releases.

Otherwise:
Scripts depend on Node.js and pnpm being installed.

```bash
git clone https://github.com/nnnmouse/telocity
cd telocity
pnpm install
pnpm build
pnpm add -g .
```

Instead of `pnpm build` you can run `pnpm sea:package` if you feel adventurous. I have not tested it on other OSes.

Generate bash completions with:

```bash
# Generates completions for all commands, nested subcommands, flags, locales,
# tokenizers, and your current config's presets and templates.
telocity scripts completions > _telocity_completions
```

Quickstart typical use with your default preset:

```bash
# Generate a jsonl with the preset's chunksize.
# Segments some.txt into chunks of X lines injected with a translation prompt.
# Each chunk becomes a JSON line request.
telocity batch translate some.txt some.jsonl

# Run inference. This uses your default preset to decide --parallel
# and --batchsize checkpoints (number of requests before saving,
# printing content to terminal).
telocity batch run some.jsonl

# A few examples of other flows:
# Low context backend? no prob. generate multiple keypoints chunks
# (main cast information, glossary, writing style)
telocity batch prompt \
  --chunksize 200 \
  --pselector contextualinformation \
  some.txt context.jsonl

telocity batch run context.jsonl
telocity batch export context_results.jsonl context.txt

# Merge the multiple context chunks into one
telocity oneshot \
  --pselector synthesis \
  --file context.txt \
  --outfile context_final.txt

vim context_final.txt
# LGTM

# Extract a regexp to create JSON line chunks by chapter start
# instead of segmenting by number of X lines
telocity oneshot --partial chapterformat --file some.txt
# llm said "^第\d+章"

telocity batch translate \
  --context context_final.txt \
  --regex "^第\d+章" \
  some.txt some.jsonl

telocity batch run some.jsonl --batchsize 50 --parallel 4
telocity batch export some_results.jsonl mytranslatedcontent.txt
# enjoy a good read
```

If you are a lazinessmaxxxer like me and want to have shorthands to call upon presets, throw dat in yer bashrc

```bash
_telocity_preset_wrapper() {
  local preset="$1"
  shift

  if [ $# -eq 0 ]; then
    command telocity
  elif [[ "$1" == -* ]]; then
    command telocity "$@"
  else
    command telocity "$@" --params "$preset"
  fi
}

deepseek() { _telocity_preset_wrapper "deepseek" "$@"; }
alias ds='deepseek'
qwen() { _telocity_preset_wrapper "qwen" "$@"; }
alias qw='qwen'
alias tc='telocity'
complete -F _telocity_completions telocity tc deepseek ds qwen qw
```

What the earlier "A few example" looks like as lazymaxxer, aliasing
telocity to tc:

```bash
tc b—TAB p—TAB -c 200 -S con—TAB s—TAB context.jsonl
tc b—TAB r—TAB co—TAB
tc b—TAB e—TAB co—TABTAB context.txt
tc on—TAB -S syn—TAB -i co—TABTABTAB -o context_final.txt
vim co—TABHARDER
tc on—TAB -P ch—TAB -i s—TAB
tc b—TAB t—TAB -i context_final.txt -x "^第\d+章" s—TAB some.jsonl
tc b—TAB r—TAB s—TABTAB -b 50 -P 4
tc b—TAB e—TAB so—TABTABTAB mytranslatedcontent.txt
```

grug dun wanna typ mor than nesry

Highly recommended to keep a local model as the default preset of the program and use a specific preset shorthand for API models.

## Batch Workflows (`batch`)

`telocity batch` manages the complete local JSONL batch lifecycle (`translate`, `prompt`, `run`, `retry`, `status`, `merge`, `export`):

```bash
# Compile translation JSONL (by preset chunksize or regex + glossary/context)
telocity batch translate some.txt some.jsonl
telocity batch translate some.txt some.jsonl --context context_final.txt --regex "^第\d+章" -p qwen

# Compile generic prompt JSONL (line-based --chunksize or --regex; reads stdin if omitted or `-`)
telocity batch prompt --chunksize 200 --pselector contextualinformation some.txt context.jsonl
telocity batch prompt --regex "^--- File: " --pselector contextualinformation merged.txt context.jsonl

# Execute or resume a batch (auto-derives <name>_results.jsonl if target is omitted)
telocity batch run some.jsonl --batchsize 50 --parallel 4

# Inspect progress and failure reasons offline
telocity batch status some.jsonl

# Retry only failed entries, merge successes back, then export plain text
telocity batch retry some.jsonl some_results.jsonl some_retry.jsonl
telocity batch merge some_results.jsonl some_retry.jsonl
telocity batch export some_results.jsonl output.txt
```

- `batch translate` supports `--source`/`--target`, `--chunksize`, `--regex`, `--context`, `--dryrun`, `--model`, `--params`, `--reason`, and `--effort`. When `metadata.localJSONL` is set, embeds request settings (`telocity` metadata, without `apiKey`) into each line for portable execution by `batch run`. See [docs/useful_batchgen_regexp_cheatsheet.md](docs/useful_batchgen_regexp_cheatsheet.md) for common chapter-splitting regexes.
- `batch prompt` accepts `--prompt` (inline text or file path), `--pselector` (template key from config), `--sysprompt`, `--chunksize`, `--regex`, `--dryrun`, `--model`, `--params`, `--reason`, and `--effort`.
- `batch run` and `batch retry` support `--batchsize`, `--parallel`, `--params`, `--model`, `--url`, `--apikey`, `--reason`, `--effort`, `--force` (lock takeover), and `--stream` (streams in real time when batch size is `1`).
- `batch status`, `batch merge`, and `batch export` run completely offline.

## SWE Agent (`swe`)

`telocity swe` runs an autonomous coding agent loop (inspired by [mini-swe-agent](https://github.com/swe-agent/mini-swe-agent) and [huggingface/oppi](https://github.com/huggingface/oppi)) using any preset from `PARAM_CONFIGS`:

```bash
# Interactive task prompt (human mode by default: workspace read/edit/write & fetch auto-approved; bash & out-of-workspace files prompt)
telocity swe

# Require confirmation on every tool call
telocity swe "review the repo" --mode confirm

# Run a task directly in yolo mode using a specific preset
telocity swe "fix the failing test" -p deepseek -y
```

Key optional preset metadata / `SWE` config flags:

- Native tools (`bash`, `read`, `edit`, `write`, `fetch`) are always active with symlink-aware workspace gating in `human` mode, full per-tool confirmation in `confirm` mode, and plain-text completion when no tool calls are emitted.
- `metadata.preserveReasoning: true` — replays assistant reasoning across turns (automatically pauses when `/r off` is used mid-session).
- `metadata.imageSupport: true` (or `-I` / `--image` on launch) — enables visual inspection of `png`, `jpg`/`jpeg`, `gif`, and `webp` images (up to 20 MB) via `read` and `fetch`, adapts the system prompt/tool descriptions, and stays pinned across `/reload` and `/r` (disabled by default).
- `SWE.extraInstructions` / `SWE.platformInstructions` — append extra instructions without replacing the built-in prompt, OS rules, or `<system_information>`.

## Interactive Chat (`chat`)

`telocity chat` starts or resumes an interactive chat session backed by an append-only JSONL log (`telocity-chat-jsonl-1.0`):

```bash
# Create a new chat log (or resume an existing one using its saved preset metadata)
telocity chat session.jsonl

# Start with a specific preset and inline/file system prompt
telocity chat session.jsonl -p qwen -Y "Be concise."
```

- Every appended line stores reasoning output and preset metadata (`telocity`, without `apiKey`); resuming restores settings from the last line containing `telocity`.
- Respects each preset's `metadata.preserveReasoning` when sending historical assistant reasoning across turns, while always saving reasoning in the log.
- Output wrapping and formatting follow `oneshot` conventions (`TERMINAL_WIDTH`, `stripEmpty`, `markdownBrainRot`, `NO_STREAM`, `NO_MARKDOWN`, `REASONING_CONTENT`), including static AST formatting for `/history`.
- Interactive slash commands include `/sp [text|file|clear]` (system prompt), `/img [path|url|clear]` (alias `/image`; queues local or remote `png`/`jpg`/`jpeg`/`gif`/`webp` images up to 20 MB for the next message, saved in the JSONL log and rejected on legacy `completions`), `/m` (multiline), `/r [on|off]`, `/e [level|reset]`, `/reload`, `/status`, `/history`, `/q`, and `/h`.

## Other LLM Commands

### One-Shot (`oneshot`)

`telocity oneshot` runs a single prompt against an LLM with optional file, `stdin`, image, or audio context:

```bash
telocity oneshot "Summarize this" -i notes.txt -o summary.txt
telocity oneshot --partial chapterformat -i book.txt
```

- Supports `--file`, `--outfile` (or positional `[output_file]`), `--sysprompt`, `--image` (globs/colon-separated: `png`, `jpg`/`jpeg`, `gif`, `webp`), `--audio` (`mp3`, `mp4`, `mpeg`, `mpga`, `m4a`, `wav`, `webm`), `--pselector`, `--partial` (truncates input to first `--chunksize` chunk), `--params`, `--model`, `--url`, `--apikey`, `--reason`, and `--effort`.

### OpenRouter Multitool (`openrouter`)

`telocity openrouter` manages OpenRouter API key status and asynchronous OpenRouter Batch API workflows:

- **`openrouter key [-k key] [-p preset]`** — Displays OpenRouter API key limits, daily/weekly/monthly usage, and remaining credits.
- **`openrouter prep <source.jsonl> [target.json]`** — Converts a Telocity request JSONL into a streaming-safe OpenRouter Batch JSON file (`--model`, `--endpoint`, `--provider`, `--nofallbacks`, `--callback`, `--params`, `--force`).
- **`openrouter run <batch.json|batch_id> [target.jsonl]`** — Submits an unsent batch JSON or polls/retrieves paginated results as Telocity-compatible JSONL (`--wait`, `--interval`, `--resubmit`, `--force`).
- **`openrouter list [-s status] [-l limit] [-A after] [-a]`** — Lists remote OpenRouter batches correlated with local filenames.
- **`openrouter cancel <batch.json|batch_id>`** — Requests cancellation of a running OpenRouter batch.
- **`openrouter remove <batch.json|batch_id> [-f]`** — Deletes a finished batch from OpenRouter and cleans up its local tracking record.
- **`openrouter stats <results.jsonl>`** — Offline summary of requests, costs, tokens, cache hits, models, providers, and failures.

## Utilities

- **`tokens [file] [-p preset] [-c lines] [-r]`** — Exact token counts using a downloaded model tokenizer; auto-detects JSONL batches (requests or responses) vs line-bounded plaintext chunks (`--raw` forces plaintext chunking).
- **`txt <subcommand>`** — Plain-text and file utilities multitool:
  - `txt strip [source|-] [target]` — Strips or extracts text between delimiters (`-s`/`-e` or `-p`, `-x`), plus `--compress`, `--brainrot`, `--unformat`, and `--stripcomments` (`--lang`).
  - `txt merge <src_dir> [target_dir] -e <ext>` — Recursively merges text files with `--include`/`--exclude`, `.mginclude`/`.mgignore` (`--noignore`), and `--stripcomments`.
  - `txt split <source> [target_dir] [--size MB]` — Splits a large text file into line-aligned parts.
  - `txt compare <file1> <file2> <target>` — Compares two plain-text or output JSONL files side-by-side or interleaved (`--width`, `--align`, `--force`, `--interleaved`, `--gap`, `--numbers`, `--separator`, `--cjkpad`, `--keepmarkdown`).
  - `txt avg [source]` — Reports average graphemes and bytes per non-empty line.
- **`json <subcommand>`** — Structured JSON translation-tree multitool:
  - `json diff <src.json> <target.json> [out.json]` — Extracts keys missing from `<target.json>`.
  - `json merge <target.json> <translations.json>` — Deep-merges translations into `<target.json>` in-place.
  - `json split <src.json> <out_dir> [--size KB]` — Splits hierarchical JSON safely by size while preserving object paths.
- **`reader [source] [-p port]`** — Launches a local web server with a paginated plain-text reader. Books, positions, and page-break caches live in the browser's IndexedDB; entries not opened for 30 days are pruned on boot, and CLI edits are detected by content hash rather than length.
- **`config <subcommand>`** — Configuration and state-directory multitool:
  - `config edit` — Opens `config.json` in `$EDITOR` or a fallback editor.
  - `config lang <locale>` — Persists the application UI locale in `locale.json`.
  - `config models [model] [-l|-m|-b|-a|-f]` — Lists or removes cached tokenizer files.
  - `config openrouter [batch.json|batch_id] [-l|-a|-f]` — Lists or removes local OpenRouter batch tracking records.
  - `config reset [-f]` — Deletes `config.json` and `locale.json` so defaults regenerate.
  - `config wipe` — Permanently empties Telocity's state directory (interactive TTY only).
- **`scripts <subcommand>`** — Standalone stdout artifact generators:
  - `scripts completions` — Prints the Bash completion script (see [Installation](#installation)).
  - `scripts reader` — Prints a self-contained offline HTML paginated reader (`file://` use, no server required).
  - `scripts skill` — Prints a concise Markdown CLI usage guide for AI coding agents.
- **`help [command] [subcommand...]`** — Displays generic help or help for a specific command/subcommand.

Full configuration and environment variable references: [docs/config.md](docs/config.md) and [docs/env.md](docs/env.md).

## Recommended local models for us vramlets

[OS-Software/Swift-Qwen4-35B-A3B-Uncensored-Heretic-GGUF](https://huggingface.co/OS-Software/Swift-Qwen4-35B-A3B-Uncensored-Heretic-GGUF) the top tier vramlet model if you have enough system ram for it, runs butter smooth with llama.cpp's MoE cache. Unbound/heretic/abliterated versions are recommended for translation work, since the base model tends to refuse translating text it considers potentially copyrighted.

[IndexTeam/Index-Translate-9B-GGUF](https://huggingface.co/IndexTeam/Index-Translate-9B-GGUF) && [IndexTeam/Index-Translate-2B-GGUF](https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF) A close almost best pick for 9B, and decent performance for the 2B, on pure translation tasks.

[inclusionAI/Uni-Merge-Qwen3.5-4B-General-10in1](https://huggingface.co/inclusionAI/Uni-Merge-Qwen3.5-4B-General-10in1) Current favorite for quick local agentic tasks.

## Credits:

[huggingface for transformers.js](https://github.com/huggingface/transformers.js) (the derivative file `src/libs/vendoring/worker/tokenworker.js`, including modifications, is dual-licensed under Apache License 2.0 and [LICENSE](LICENSE), with attribution in [NOTICE](NOTICE).)

[fast string width implementation in TS](https://github.com/fabiospampinato/fast-string-width) (the derivative file `src/libs/core/corevendoring/faststringwidth.ts`, including modifications, is dual-licensed under MIT and [LICENSE](LICENSE), with attribution in [NOTICE](NOTICE).)

[mini-swe-agent](https://github.com/swe-agent/mini-swe-agent) (derivative files in `src/libs/agent/`, including modifications, are dual-licensed under MIT ([LICENSE-SWE](LICENSE-SWE)) and [LICENSE](LICENSE) for `agent.ts`, `context.ts`, `exceptions.ts`, and `model.ts`, and triple-licensed with Apache-2.0 ([LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)) for `actions.ts`, `environment.ts`, `interactive.ts`, `templates.ts`, `tools.ts`, and `types.ts`; see [NOTICE](NOTICE). Non-derivative modules and CLI wrappers remain solely under [LICENSE](LICENSE).)

[huggingface/oppi](https://github.com/huggingface/oppi) (derivative files `actions.ts`, `environment.ts`, `interactive.ts`, `templates.ts`, `tools.ts`, and `types.ts` in `src/libs/agent/`, including modifications, are triple-licensed under MIT ([LICENSE-SWE](LICENSE-SWE)), Apache-2.0 ([LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)), and [LICENSE](LICENSE); see [NOTICE](NOTICE). Non-derivative modules and CLI wrappers remain solely under [LICENSE](LICENSE).)
