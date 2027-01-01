import type {
  CommandConstructor,
  CommandLoader,
  ValueCompletionKind,
} from "../types/index.ts";

export interface DynamicCompletionSources {
  presets: readonly string[];
  templates: readonly string[];
  tokenizers: readonly string[];
  locales: readonly string[];
}

export interface OptionCompletionSpec {
  longOpt: string;
  shortOpt?: string;
  takesValue: boolean;
  valueSpec: CompletionValueSpec;
}

export type CompletionValueSpec =
  | { kind: "none" }
  | { kind: "file" }
  | { kind: "directory" }
  | { kind: "words"; words: readonly string[] };

export interface CompletionNode {
  alias: string;
  hidden: boolean;
  options: readonly OptionCompletionSpec[];
  allowPositionals: boolean;
  positionalSlots: readonly CompletionValueSpec[];
  defaultPositional: CompletionValueSpec;
  subcommands: readonly CompletionNode[];
  loadError?: string;
}

export interface CompletionTree {
  programName: string;
  globalOpts: readonly string[];
  commands: readonly CompletionNode[];
}

/**
 * Single-quotes an arbitrary string for safe Bash interpolation (`'` becomes
 * `'\''`). Used on every generated word list so preset keys or static choices
 * cannot break the generated script syntax.
 */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveValueKind(
  kind: ValueCompletionKind | undefined,
  sources: DynamicCompletionSources,
): CompletionValueSpec {
  switch (kind ?? "none") {
    case "file":
      return { kind: "file" };
    case "directory":
      return { kind: "directory" };
    case "preset":
      return sources.presets.length > 0
        ? { kind: "words", words: sources.presets }
        : { kind: "none" };
    case "template":
      return sources.templates.length > 0
        ? { kind: "words", words: sources.templates }
        : { kind: "none" };
    case "tokenizer":
      return sources.tokenizers.length > 0
        ? { kind: "words", words: sources.tokenizers }
        : { kind: "none" };
    case "presetOrTokenizer": {
      const combined = Array.from(
        new Set([...sources.presets, ...sources.tokenizers]),
      ).sort();
      return combined.length > 0
        ? { kind: "words", words: combined }
        : { kind: "none" };
    }
    case "locale":
      return sources.locales.length > 0
        ? { kind: "words", words: sources.locales }
        : { kind: "none" };
    case "none":
    default:
      return { kind: "none" };
  }
}

async function buildNode(
  alias: string,
  loader: CommandLoader,
  sources: DynamicCompletionSources,
  onLoadError?: (alias: string, err: unknown) => void,
): Promise<CompletionNode> {
  let CommandClass: CommandConstructor;
  try {
    CommandClass = await loader();
  } catch (err) {
    onLoadError?.(alias, err);
    const msg = err instanceof Error ? err.message : String(err);
    return {
      alias,
      hidden: false,
      options: [],
      allowPositionals: false,
      positionalSlots: [],
      defaultPositional: { kind: "none" },
      subcommands: [],
      loadError: msg,
    };
  }

  const rawOptions = CommandClass.options ?? {};
  const options: OptionCompletionSpec[] = Object.entries(rawOptions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([longName, cfg]) => {
      const takesValue = cfg.type === "string";
      let valueSpec: CompletionValueSpec = { kind: "none" };
      if (takesValue) {
        if (cfg.completions && cfg.completions.length > 0) {
          valueSpec = { kind: "words", words: [...cfg.completions] };
        } else if (cfg.valueCompletion) {
          valueSpec = resolveValueKind(cfg.valueCompletion, sources);
        }
      }
      return {
        longOpt: `--${longName}`,
        shortOpt: cfg.short ? `-${cfg.short}` : undefined,
        takesValue,
        valueSpec,
      };
    });

  const allowPositionals = CommandClass.allowPositionals ?? false;
  const defaultPositional: CompletionValueSpec = allowPositionals
    ? resolveValueKind(CommandClass.positionalCompletion ?? "none", sources)
    : { kind: "none" };
  const positionalSlots: CompletionValueSpec[] =
    allowPositionals && CommandClass.positionalCompletions
      ? CommandClass.positionalCompletions.map((k) =>
          resolveValueKind(k, sources),
        )
      : [];

  const rawSubcommands = CommandClass.subcommands;
  const subcommands: CompletionNode[] = [];
  if (rawSubcommands) {
    const sortedSubs = Object.entries(rawSubcommands).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [subAlias, subLoader] of sortedSubs) {
      subcommands.push(
        await buildNode(subAlias, subLoader, sources, onLoadError),
      );
    }
  }

  return {
    alias,
    hidden: CommandClass.hidden ?? false,
    options,
    allowPositionals,
    positionalSlots,
    defaultPositional,
    subcommands,
  };
}

/**
 * Walks a command registry recursively to arbitrary depth and produces a pure,
 * serializable completion tree ready for shell script rendering or unit tests.
 */
export async function buildCompletionTree(params: {
  programName: string;
  commandMap: Record<string, CommandLoader>;
  sources: DynamicCompletionSources;
  globalOpts?: readonly string[];
  onLoadError?: (alias: string, err: unknown) => void;
}): Promise<CompletionTree> {
  const sortedEntries = Object.entries(params.commandMap)
    .filter(([alias]) => alias !== "_default")
    .sort(([a], [b]) => a.localeCompare(b));

  const commands: CompletionNode[] = [];
  for (const [alias, loader] of sortedEntries) {
    commands.push(
      await buildNode(alias, loader, params.sources, params.onLoadError),
    );
  }

  return {
    programName: params.programName,
    globalOpts: [...(params.globalOpts ?? ["--help", "--version"])].sort(),
    commands,
  };
}

function renderValueSpecAction(
  spec: CompletionValueSpec,
  fnPrefix: string,
  prefixExpr: string,
  valExpr: string,
): string {
  switch (spec.kind) {
    case "file":
      return `${fnPrefix}_complete_file ${prefixExpr} ${valExpr}`;
    case "directory":
      return `${fnPrefix}_complete_dir ${prefixExpr} ${valExpr}`;
    case "words":
      return `${fnPrefix}_complete_words ${shellSingleQuote(spec.words.join(" "))} ${prefixExpr} ${valExpr}`;
    case "none":
    default:
      return "COMPREPLY=()";
  }
}

function renderLeafBody(
  node: CompletionNode,
  depth: number,
  indent: string,
  fnPrefix: string,
): string {
  if (node.loadError) {
    return `${indent}# failed to load command ${node.alias}: ${node.loadError.replace(/\r?\n/g, " ")}\n${indent}COMPREPLY=()`;
  }

  const allOpts: string[] = [];
  const valueOpts: string[] = [];
  const prevValueCases: string[] = [];
  const eqValueCases: string[] = [];

  for (const opt of node.options) {
    allOpts.push(opt.longOpt);
    if (opt.shortOpt) allOpts.push(opt.shortOpt);

    if (opt.takesValue) {
      valueOpts.push(opt.longOpt);
      if (opt.shortOpt) valueOpts.push(opt.shortOpt);

      if (opt.valueSpec.kind !== "none") {
        const prevPattern = opt.shortOpt
          ? `${opt.longOpt}|${opt.shortOpt}`
          : opt.longOpt;
        prevValueCases.push(
          `${indent}      ${prevPattern}) ${renderValueSpecAction(opt.valueSpec, fnPrefix, '""', '"${cur}"')} ;;`,
        );
        eqValueCases.push(
          `${indent}      ${opt.longOpt}) ${renderValueSpecAction(opt.valueSpec, fnPrefix, '"${_opt}="', '"${_val}"')} ;;`,
        );
      }
    }
  }

  const allOptsUnique = Array.from(new Set(allOpts)).sort();
  const valueOptsUnique = Array.from(new Set(valueOpts)).sort();
  const lines: string[] = [];

  const hasSlots = node.positionalSlots.length > 0;
  const hasDefaultPos = node.defaultPositional.kind !== "none";
  const needsScan = allOptsUnique.length > 0 || hasSlots || hasDefaultPos;

  if (needsScan) {
    lines.push(
      `${indent}${fnPrefix}_scan_args ${depth} ${shellSingleQuote(valueOptsUnique.join(" "))}`,
    );
  }

  if (allOptsUnique.length > 0 || valueOptsUnique.length > 0) {
    lines.push(`${indent}if [[ $after_dd -eq 0 ]]; then`);
    if (valueOptsUnique.length > 0) {
      lines.push(`${indent}  if [[ "\${cur}" == --*=* ]]; then`);
      if (eqValueCases.length > 0) {
        lines.push(`${indent}    local _opt="\${cur%%=*}"`);
        lines.push(`${indent}    local _val="\${cur#*=}"`);
        lines.push(`${indent}    case "\${_opt}" in`);
        lines.push(...eqValueCases);
        lines.push(`${indent}      *) COMPREPLY=() ;;`);
        lines.push(`${indent}    esac`);
      } else {
        lines.push(`${indent}    COMPREPLY=()`);
      }
      lines.push(`${indent}    return 0`);
      lines.push(`${indent}  fi`);
      lines.push(
        `${indent}  if [[ " ${valueOptsUnique.join(" ")} " == *" \${prev} "* ]]; then`,
      );
      if (prevValueCases.length > 0) {
        lines.push(`${indent}    case "\${prev}" in`);
        lines.push(...prevValueCases);
        lines.push(`${indent}      *) COMPREPLY=() ;;`);
        lines.push(`${indent}    esac`);
      } else {
        lines.push(`${indent}    COMPREPLY=()`);
      }
      lines.push(`${indent}    return 0`);
      lines.push(`${indent}  fi`);
    }
    if (allOptsUnique.length > 0) {
      lines.push(`${indent}  if [[ "\${cur}" == -* ]]; then`);
      lines.push(
        `${indent}    COMPREPLY=( $(compgen -W ${shellSingleQuote(allOptsUnique.join(" "))} -- "\${cur}") )`,
      );
      lines.push(`${indent}    return 0`);
      lines.push(`${indent}  fi`);
    }
    lines.push(`${indent}fi`);
  }

  if (hasSlots) {
    lines.push(`${indent}case "\${pos_idx}" in`);
    node.positionalSlots.forEach((slot, idx) => {
      lines.push(
        `${indent}  ${idx}) ${renderValueSpecAction(slot, fnPrefix, '""', '"${cur}"')} ;;`,
      );
    });
    lines.push(
      `${indent}  *) ${renderValueSpecAction(node.defaultPositional, fnPrefix, '""', '"${cur}"')} ;;`,
    );
    lines.push(`${indent}esac`);
  } else if (hasDefaultPos) {
    lines.push(
      `${indent}${renderValueSpecAction(node.defaultPositional, fnPrefix, '""', '"${cur}"')}`,
    );
  } else {
    lines.push(`${indent}COMPREPLY=()`);
  }

  return lines.join("\n");
}

function renderNodeBody(
  node: CompletionNode,
  depth: number,
  indent: string,
  fnPrefix: string,
): string {
  if (node.subcommands.length === 0) {
    return renderLeafBody(node, depth, indent, fnPrefix);
  }

  const parentOpts = Array.from(
    new Set(
      node.options.flatMap((opt) =>
        opt.shortOpt ? [opt.longOpt, opt.shortOpt] : [opt.longOpt],
      ),
    ),
  ).sort();
  const visibleSubs = node.subcommands.filter((s) => !s.hidden);
  const subNames = visibleSubs.map((s) => s.alias).join(" ");

  const lines: string[] = [];
  lines.push(`${indent}if [[ $cword -eq ${depth} ]]; then`);
  if (parentOpts.length > 0) {
    lines.push(`${indent}  if [[ "\${cur}" == -* ]]; then`);
    lines.push(
      `${indent}    COMPREPLY=( $(compgen -W ${shellSingleQuote(parentOpts.join(" "))} -- "\${cur}") )`,
    );
    lines.push(`${indent}  else`);
    lines.push(
      `${indent}    COMPREPLY=( $(compgen -W ${shellSingleQuote(subNames)} -- "\${cur}") )`,
    );
    lines.push(`${indent}  fi`);
  } else {
    lines.push(
      `${indent}  COMPREPLY=( $(compgen -W ${shellSingleQuote(subNames)} -- "\${cur}") )`,
    );
  }
  lines.push(`${indent}  return 0`);
  lines.push(`${indent}fi`);
  lines.push(`${indent}case "\${words[${depth}]}" in`);

  for (const sub of node.subcommands) {
    lines.push(`${indent}  ${sub.alias})`);
    lines.push(renderNodeBody(sub, depth + 1, `${indent}    `, fnPrefix));
    lines.push(`${indent}    ;;`);
  }

  lines.push(`${indent}  *)`);
  lines.push(`${indent}    COMPREPLY=()`);
  lines.push(`${indent}    ;;`);
  lines.push(`${indent}esac`);

  return lines.join("\n");
}

function renderHelpTree(
  nodes: readonly CompletionNode[],
  depth: number,
  indent: string,
): string {
  const visible = nodes.filter((n) => !n.hidden && n.alias !== "help");
  if (visible.length === 0) {
    return `${indent}COMPREPLY=()`;
  }

  const names = visible.map((n) => n.alias).join(" ");
  const withChildren = visible.filter((n) =>
    n.subcommands.some((s) => !s.hidden),
  );

  const lines: string[] = [];
  lines.push(`${indent}if [[ $cword -eq ${depth} ]]; then`);
  lines.push(
    `${indent}  COMPREPLY=( $(compgen -W ${shellSingleQuote(names)} -- "\${cur}") )`,
  );
  lines.push(`${indent}  return 0`);
  lines.push(`${indent}fi`);

  if (withChildren.length === 0) {
    lines.push(`${indent}COMPREPLY=()`);
    return lines.join("\n");
  }

  lines.push(`${indent}case "\${words[${depth}]}" in`);
  for (const child of withChildren) {
    lines.push(`${indent}  ${child.alias})`);
    lines.push(renderHelpTree(child.subcommands, depth + 1, `${indent}    `));
    lines.push(`${indent}    ;;`);
  }
  lines.push(`${indent}  *)`);
  lines.push(`${indent}    COMPREPLY=()`);
  lines.push(`${indent}    ;;`);
  lines.push(`${indent}esac`);
  return lines.join("\n");
}

/**
 * Renders a self-contained Bash completion script from a `CompletionTree`.
 * Supports arbitrary subcommand nesting depth, per-slot positional completion,
 * `--opt=value`, `--` end-of-options, dynamic value options without positional
 * leakage, and recursive `help <cmd> [subcmd...]` completions.
 */
export function renderBashCompletionScript(
  tree: CompletionTree,
  generatedAt: string = Temporal.Now.instant().toString(),
): string {
  const prog = tree.programName;
  const fnPrefix = `_${prog.replace(/[^a-zA-Z0-9_]/g, "_")}`;

  const topLevelCommands = tree.commands
    .filter((c) => !c.hidden)
    .map((c) => c.alias)
    .sort();
  const topLevelWordList = [...topLevelCommands, ...tree.globalOpts].join(" ");

  const commandCases: string[] = [];
  for (const node of tree.commands) {
    if (node.alias === "help") continue;
    commandCases.push(`    ${node.alias})`);
    commandCases.push(renderNodeBody(node, 2, "      ", fnPrefix));
    commandCases.push("      ;;");
  }

  const hasHelp = tree.commands.some((c) => c.alias === "help");
  if (hasHelp) {
    commandCases.push("    help)");
    commandCases.push(renderHelpTree(tree.commands, 2, "      "));
    commandCases.push("      ;;");
  }

  return `#!/usr/bin/env bash
# Bash completion for ${prog}
# Generated on: ${generatedAt}

${fnPrefix}_complete_file() {
  local prefix="$1"
  local val="$2"
  compopt -o filenames 2>/dev/null

  local expanded="\${val/#~/$HOME}"
  mapfile -t COMPREPLY < <(compgen -f -- "\${expanded}")

  if [[ "\${val}" == "~"* && "\${#COMPREPLY[@]}" -gt 0 ]]; then
    for i in "\${!COMPREPLY[@]}"; do
      COMPREPLY[i]="~/\${COMPREPLY[i]#"$HOME"/}"
    done
  fi
  if [[ -n "\${prefix}" && "\${#COMPREPLY[@]}" -gt 0 ]]; then
    for i in "\${!COMPREPLY[@]}"; do
      COMPREPLY[i]="\${prefix}\${COMPREPLY[i]}"
    done
  fi
}

${fnPrefix}_complete_dir() {
  local prefix="$1"
  local val="$2"
  compopt -o filenames 2>/dev/null

  local expanded="\${val/#~/$HOME}"
  mapfile -t COMPREPLY < <(compgen -d -- "\${expanded}")

  if [[ "\${val}" == "~"* && "\${#COMPREPLY[@]}" -gt 0 ]]; then
    for i in "\${!COMPREPLY[@]}"; do
      COMPREPLY[i]="~/\${COMPREPLY[i]#"$HOME"/}"
    done
  fi
  if [[ -n "\${prefix}" && "\${#COMPREPLY[@]}" -gt 0 ]]; then
    for i in "\${!COMPREPLY[@]}"; do
      COMPREPLY[i]="\${prefix}\${COMPREPLY[i]}"
    done
  fi
}

${fnPrefix}_complete_words() {
  local word_list="$1"
  local prefix="$2"
  local val="$3"
  mapfile -t COMPREPLY < <(compgen -W "\${word_list}" -- "\${val}")
  if [[ -n "\${prefix}" && "\${#COMPREPLY[@]}" -gt 0 ]]; then
    for i in "\${!COMPREPLY[@]}"; do
      COMPREPLY[i]="\${prefix}\${COMPREPLY[i]}"
    done
  fi
}

${fnPrefix}_scan_args() {
  local start_idx="$1"
  local value_opts="$2"
  after_dd=0
  pos_idx=0
  local i w
  for (( i = start_idx; i < cword; i++ )); do
    w="\${words[i]}"
    if [[ $after_dd -eq 1 ]]; then
      ((pos_idx++))
      continue
    fi
    if [[ "\${w}" == "--" ]]; then
      after_dd=1
      continue
    fi
    if [[ "\${w}" == --*=* ]]; then
      continue
    fi
    if [[ "\${w}" == -* && "\${w}" != "-" ]]; then
      if [[ -n "\${value_opts}" && " \${value_opts} " == *" \${w} "* ]]; then
        ((i++))
      fi
      continue
    fi
    ((pos_idx++))
  done
}

${fnPrefix}_completions() {
  local cur prev words cword
  if declare -F _get_comp_words_by_ref >/dev/null 2>&1; then
    _get_comp_words_by_ref -n : cur prev words cword
  else
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
    words=("\${COMP_WORDS[@]}")
    cword=$COMP_CWORD
  fi

  local after_dd=0
  local pos_idx=0

  if [[ $cword -eq 1 ]]; then
    COMPREPLY=( $(compgen -W ${shellSingleQuote(topLevelWordList)} -- "\${cur}") )
    return 0
  fi

  case "\${words[1]}" in
${commandCases.join("\n")}
    *)
      COMPREPLY=()
      ;;
  esac

  return 0
}

complete -F ${fnPrefix}_completions ${prog}
`;
}
