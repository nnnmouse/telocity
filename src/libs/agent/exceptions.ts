/*
 * SPDX-License-Identifier: MIT OR LicenseRef-MITNC-1.0
 *
 * Upstream portions and designs derived from:
 * - mini-swe-agent (https://github.com/swe-agent/mini-swe-agent) —
 *   Copyright (c) 2025 Kilian A. Lieret and Carlos E. Jimenez.
 *   Licensed under the MIT License (see LICENSE-SWE).
 *
 * This derivative library file (including telocity modifications) is
 * dual-licensed under MIT and the repository LICENSE (MIT + NO CLAUDE License /
 * MITNC-1.0). Non-derivative parts of telocity (such as CLI commands and
 * non-derivative wrappers) are licensed solely under LICENSE (MITNC-1.0).
 */
/**
 * Control-flow exceptions for the agent loop, not failure reports: each one
 * carries the trajectory messages to append. An exit-role message (as
 * `Submitted` and `LimitsExceeded` produce) stops the loop; a user-role
 * message (as `UserInterruption` produces) continues it, which is how
 * steering works.
 */
import type { AgentMessage } from "./types.ts";

export class InterruptAgentFlow extends Error {
  public readonly messages: AgentMessage[];

  public constructor(messages: AgentMessage[], message = "InterruptAgentFlow") {
    super(message);
    this.name = new.target.name;
    this.messages = messages;
  }
}

export class Submitted extends InterruptAgentFlow {
  public constructor(messages: AgentMessage[]) {
    super(messages, "Submitted");
  }
}

export class LimitsExceeded extends InterruptAgentFlow {
  public constructor(messages: AgentMessage[]) {
    super(messages, "LimitsExceeded");
  }
}

/**
 * A `LimitsExceeded` subtype so generic limit handling catches wall-clock
 * overruns too; callers that must not extend the limit check it first.
 */
export class TimeExceeded extends LimitsExceeded {
  public constructor(messages: AgentMessage[]) {
    super(messages);
    this.message = "TimeExceeded";
  }
}

export class UserInterruption extends InterruptAgentFlow {
  public constructor(messages: AgentMessage[]) {
    super(messages, "UserInterruption");
  }
}

/**
 * Raised when a response cannot be turned into a valid tool call. The failed
 * call was billed, so its cost and token usage travel with the exception even
 * though no action ran.
 */
export class FormatError extends InterruptAgentFlow {
  public readonly cost: number;
  public readonly totalTokens: number;

  public constructor(
    messages: AgentMessage[],
    options: { cost?: number; totalTokens?: number } = {},
  ) {
    super(messages, "FormatError");
    this.cost = options.cost ?? 0;
    this.totalTokens = options.totalTokens ?? 0;
  }
}
