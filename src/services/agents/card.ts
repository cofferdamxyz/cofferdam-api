// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's run as a card document (workspace decision 0133 rule 2, the card contract; rule 6 (a): a run's output is
 * a card, never an action taken). Its reader, words and view are `cofferdam-common`'s
 * (`src/cards/agentRun/agentRun.ts`), which the app draws; the two must stay the same shape.
 *
 * `agent_run` v1:
 *  - `title` (the agent's name) and `lines`, the run's answer cut into at most `RUN_CARD_LIMITS.lines` short lines;
 *  - `status`: `done`, `needs_you` (a write the agent wanted, or its step cap reached: the person decides), `failed`
 *    (the model failed), `skipped` (a routine run the meter, the clock or a run already going skipped), `cant_do` (the
 *    agent lacks the tool or the permission the instruction needs; its lines say what it can do instead),
 *    `nothing_new` (a routine found nothing worth telling) or `tool_failed` (the tools it needed failed, so it has no
 *    answer). A refusal is never `done`. The statuses are shared with `cofferdam-common`'s `AGENT_RUN_STATUSES`;
 *  - `needsYou`: true for `needs_you`, so a host can badge it without reading `status`;
 *  - `asks`: the writes the agent wanted and did not make (a tool name and its title, and for an ask the browse
 *    executor recorded, its opaque `ref`), each a step the person opens;
 *  - `cards`: the documents of the read tools it called that draw as cards (`{ card, v, … }`), at most four;
 *  - `reason`: why it stopped short, a fixed code the host words in the person's language;
 *  - `trigger` and `at`.
 *
 * Nothing here executes (decision 0024). The plane builds it with `buildRunCard`, the one pure builder.
 */

export const RUN_STATUSES = ['done', 'needs_you', 'failed', 'skipped', 'cant_do', 'nothing_new', 'tool_failed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** `resume` (contract 1.1.0, workspace decision 0136 C6.5): a run handed a paid response after the person paid; nothing starts one yet. */
export type RunTrigger = 'manual' | 'routine' | 'resume';
export type RunReason =
  | 'step_cap'
  | 'write_wanted'
  | 'model_failed'
  | 'tool_failed'
  | 'fair_use_cap'
  | 'ai_budget_reached'
  | 'missed'
  | 'unreadable'
  /** A routine's run that met a run already going (Run now), recorded skipped. */
  | 'busy'
  // Contract 1.1.0 (workspace decision 0136 C7.1), append-only, reached only by a browsing run (`COMPUTER_USE` on):
  /** A browsing run met a sign-in wall: the bot cannot sign in for the person (C3.5). */
  | 'login_wanted'
  /** A browsing run met an x402 payment that passed the policy: the person approves it on the phone (C6.1). */
  | 'payment_wanted'
  /** A page was blocked by the strict gateway's DLP (C4.2). */
  | 'browse_blocked'
  /** The person stopped the run, or `COMPUTER_USE` was turned off under it (C2.4). */
  | 'cancelled';

export interface RunAsk {
  tool: string;
  title: string;
  /**
   * The ask's opaque handle (contract 1.1.0, decision 0136 C6.2), set only when the browse executor recorded the ask
   * itself: 8 to 64 of `[A-Za-z0-9_-]`, bound to this bot and run, never an identifier. The run keys such asks by it.
   */
  ref?: string;
}

export interface AgentRunCard {
  card: 'agent_run';
  v: 1;
  agentId: string;
  title: string;
  lines: string[];
  status: RunStatus;
  needsYou: boolean;
  reason: RunReason | null;
  asks: RunAsk[];
  cards: Record<string, unknown>[];
  trigger: RunTrigger;
  /** ISO 8601, UTC. */
  at: string;
}

export const RUN_CARD_LIMITS = {
  lines: 8,
  lineChars: 280,
  titleChars: 80,
  asks: 4,
  cards: 4,
  /** A tool card larger than this, as JSON, is left out of the run card. */
  cardBytes: 8_000,
} as const;

export interface RunCardInput {
  agentId: string;
  title: string;
  text: string;
  status: RunStatus;
  reason?: RunReason | null;
  asks?: RunAsk[];
  cards?: Record<string, unknown>[];
  trigger: RunTrigger;
  at: number;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

/** The answer as short lines: Markdown bullets and headings stripped, blank lines dropped, long ones cut. */
export function answerLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)]|#{1,6})\s+/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length > 0)
    .slice(0, RUN_CARD_LIMITS.lines)
    .map((l) => clip(l, RUN_CARD_LIMITS.lineChars));
}

/** The card a tool document draws as, when it is one (`{ card: string, v: number }`) and small enough. */
export function isCardDocument(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const d = v as Record<string, unknown>;
  return typeof d.card === 'string' && typeof d.v === 'number' && JSON.stringify(d).length <= RUN_CARD_LIMITS.cardBytes;
}

export function buildRunCard(input: RunCardInput): AgentRunCard {
  const status = input.status;
  return {
    card: 'agent_run',
    v: 1,
    agentId: input.agentId,
    title: clip(input.title.trim() || 'Agent', RUN_CARD_LIMITS.titleChars),
    lines: answerLines(input.text),
    status,
    needsYou: status === 'needs_you',
    reason: input.reason ?? null,
    asks: (input.asks ?? []).slice(0, RUN_CARD_LIMITS.asks),
    cards: (input.cards ?? []).filter(isCardDocument).slice(0, RUN_CARD_LIMITS.cards),
    trigger: input.trigger,
    at: new Date(input.at).toISOString(),
  };
}
