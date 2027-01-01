import path from "node:path";

import type { OpenRouterListFilterStatus } from "../../libs/openrouter/index.ts";
import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  blue,
  bold,
  createError,
  formatAlignedList,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
  yellow,
} from "../../libs/core/index.ts";
import {
  listBatches,
  listLocalBatchStates,
  OPENROUTER_LIST_FILTER_STATUSES,
  resolveOpenRouterApiKey,
} from "../../libs/openrouter/index.ts";
import { formatUnixTimestamp } from "./common.ts";

/**
 * `telocity openrouter list [options]`
 *
 * Lists OpenRouter batches newest-first (`GET /api/v1/batches`) and correlates
 * them with any local submission state records in `STATE_DIR`.
 */
export default class OpenRouterBatchListCommand implements Command {
  static get allowPositionals() {
    return false;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
      status: {
        type: "string",
        short: "s",
        completions: OPENROUTER_LIST_FILTER_STATUSES,
      },
      limit: { type: "string", short: "l", default: "20" },
      after: { type: "string", short: "A" },
      all: { type: "boolean", short: "a", default: false },
      apikey: { type: "string", short: "k" },
      params: {
        type: "string",
        short: "p",
        default: appConfig.DEFAULT_MODEL,
        valueCompletion: "preset",
      },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof OpenRouterBatchListCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.list,
          Cmd.options,
        ),
      );
      return 0;
    }

    const limitNum = Number(argValues.limit);
    if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 100) {
      throw createError(
        simpleTemplate(a.s.e.c.or.batchInvalidLimit, {
          Limit: argValues.limit,
        }),
        { code: "OR_BATCH_INVALID_LIMIT" },
      );
    }

    let statuses: OpenRouterListFilterStatus[] | undefined;
    if (argValues.status) {
      const validSet: ReadonlySet<string> = new Set(
        OPENROUTER_LIST_FILTER_STATUSES,
      );
      const parsed = argValues.status
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of parsed) {
        if (!validSet.has(s)) {
          throw createError(
            simpleTemplate(a.s.e.c.or.batchInvalidStatusFilter, {
              Status: s,
              Valid: OPENROUTER_LIST_FILTER_STATUSES.join(", "),
            }),
            { code: "OR_BATCH_INVALID_STATUS_FILTER" },
          );
        }
      }
      if (parsed.length > 0) {
        statuses = parsed as OpenRouterListFilterStatus[];
      }
    }

    const apiKey = resolveOpenRouterApiKey(argValues.apikey, argValues.params);
    const [response, localStates] = await Promise.all([
      listBatches(apiKey, {
        statuses,
        limit: limitNum,
        after: argValues.after,
        fetchAll: argValues.all,
      }),
      listLocalBatchStates(),
    ]);

    const localById = new Map(localStates.map((s) => [s.batchId, s]));

    if (response.data.length === 0) {
      log(a.s.m.c.or.batchListEmpty);
      return 0;
    }

    log("");
    log(bold(blue(`=== ${a.s.m.c.or.batchListHeader} ===`)));
    log("");

    const items = response.data.map((batch) => {
      const counts = batch.request_counts
        ? `${batch.request_counts.completed}/${batch.request_counts.total} (${batch.request_counts.failed} failed)`
        : a.s.m.c.or.notAvailable;
      const parts = [
        `[${batch.status}]`,
        batch.model ?? a.s.m.c.or.notAvailable,
        batch.provider ? `(${batch.provider})` : "",
        counts,
        batch.created_at ? formatUnixTimestamp(batch.created_at) : "",
      ].filter(Boolean);

      const local = localById.get(batch.id);
      if (local) {
        parts.push(`file=${path.basename(local.sourcePath)}`);
      }

      return {
        key: batch.id,
        description: parts.join(" · "),
      };
    });

    log(
      formatAlignedList(items, {
        listIndentWidth: 2,
        firstColumnSeparator: " : ",
      }),
    );

    if (response.has_more && response.last_id) {
      log("");
      log(
        yellow(
          simpleTemplate(a.s.m.c.or.batchListHasMore, {
            LastId: response.last_id,
          }),
        ),
      );
    }
    log("");

    return 0;
  }
}
