import type { CommandLoader } from "../../libs/types/index.ts";

/**
 * Application-specific subcommands merged into `config`.
 * Keep reusable framework subcommands (`edit`, `lang`, `reset`, `wipe`) in
 * `src/commands/configcommand.ts` and register project-only subcommands here.
 */
export const projectConfigSubcommands: Record<string, CommandLoader> = {
  models: () => import("./modelscommand.ts").then((m) => m.default),
  openrouter: () => import("./openroutercommand.ts").then((m) => m.default),
};
