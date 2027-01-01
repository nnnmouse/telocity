import type { Command } from "../../libs/types/index.ts";

import {
  config as appConfig,
  blue,
  bold,
  formatAlignedList,
  generateHelpText,
  log,
  customParseArgs as parseArgs,
  x,
  yellow,
} from "../../libs/core/index.ts";
import {
  getKeyInfo,
  resolveOpenRouterApiKey,
} from "../../libs/openrouter/index.ts";

/**
 * `telocity openrouter key [options]`
 *
 * Queries `GET /api/v1/key` and displays OpenRouter API key limits, remaining
 * balance, free-tier status, and usage (including BYOK usage).
 */
export default class OpenRouterKeyCommand implements Command {
  static get allowPositionals() {
    return false;
  }
  static get positionalCompletion() {
    return "none" as const;
  }
  static get options() {
    return {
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
    const Cmd = this.constructor as typeof OpenRouterKeyCommand;

    const { values: argValues } = parseArgs({
      args: argv.slice(1),
      options: Cmd.options,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
    });

    if (argValues.help) {
      log(
        generateHelpText(
          a.s.help.commands.openrouter.subcommandHelp.key,
          Cmd.options,
        ),
      );
      return 0;
    }

    const apiKey = resolveOpenRouterApiKey(argValues.apikey, argValues.params);
    const info = await getKeyInfo(apiKey);

    log("");
    log(bold(blue(`=== ${a.s.m.c.or.header} ===`)));
    log("");

    const formatValue = (val: number | null) => {
      if (val === null) return a.s.m.c.or.unlimited;
      return `$${val.toFixed(4)}`;
    };

    const detailsList: Array<{ key: string; description: string }> = [];

    if (info.label) {
      detailsList.push({ key: a.s.m.c.or.label, description: info.label });
    }
    detailsList.push({
      key: a.s.m.c.or.isFreeTier,
      description: info.is_free_tier ? a.s.m.c.or.yes : a.s.m.c.or.no,
    });
    if (info.limit === null || info.limit > 0) {
      detailsList.push({
        key: a.s.m.c.or.limit,
        description: formatValue(info.limit),
      });
    }
    if (info.limit_remaining === null || info.limit_remaining > 0) {
      detailsList.push({
        key: a.s.m.c.or.limitRemaining,
        description: formatValue(info.limit_remaining),
      });
    }
    if (info.limit_reset && (info.limit === null || info.limit > 0)) {
      detailsList.push({
        key: a.s.m.c.or.limitReset,
        description: info.limit_reset,
      });
    }
    if (info.include_byok_in_limit) {
      detailsList.push({
        key: a.s.m.c.or.byokIncluded,
        description: a.s.m.c.or.yes,
      });
    }

    if (detailsList.length > 0) {
      log(bold(yellow(`[${a.s.m.c.or.creditsSection}]`)));
      log(
        formatAlignedList(detailsList, {
          listIndentWidth: 2,
          firstColumnSeparator: ": ",
        }),
      );
      log("");
    }

    const usageList: Array<{ key: string; description: string }> = [];

    if (info.usage > 0) {
      usageList.push({
        key: a.s.m.c.or.usageAllTime,
        description: formatValue(info.usage),
      });
    }
    if (info.usage_daily > 0) {
      usageList.push({
        key: a.s.m.c.or.usageDaily,
        description: formatValue(info.usage_daily),
      });
    }
    if (info.usage_weekly > 0) {
      usageList.push({
        key: a.s.m.c.or.usageWeekly,
        description: formatValue(info.usage_weekly),
      });
    }
    if (info.usage_monthly > 0) {
      usageList.push({
        key: a.s.m.c.or.usageMonthly,
        description: formatValue(info.usage_monthly),
      });
    }
    if (info.byok_usage > 0) {
      usageList.push({
        key: a.s.m.c.or.byokUsageAllTime,
        description: formatValue(info.byok_usage),
      });
    }
    if (info.byok_usage_daily > 0) {
      usageList.push({
        key: a.s.m.c.or.byokUsageDaily,
        description: formatValue(info.byok_usage_daily),
      });
    }
    if (info.byok_usage_weekly > 0) {
      usageList.push({
        key: a.s.m.c.or.byokUsageWeekly,
        description: formatValue(info.byok_usage_weekly),
      });
    }
    if (info.byok_usage_monthly > 0) {
      usageList.push({
        key: a.s.m.c.or.byokUsageMonthly,
        description: formatValue(info.byok_usage_monthly),
      });
    }

    if (usageList.length > 0) {
      log(bold(yellow(`[${a.s.m.c.or.usageSection}]`)));
      log(
        formatAlignedList(usageList, {
          listIndentWidth: 2,
          firstColumnSeparator: ": ",
        }),
      );
      log("");
    }

    return 0;
  }
}
