// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cofferdam AI's plans: what each allows, what it costs, and what its AI limit
 * stops (workspace decision 0106 rules 12, 16 and 17; build plan
 * `docs/runbooks/cofferdam-ai-build.md`, "Plans, prices and limits", step D1).
 * Pure: no store, no clock. The store's side is `planStore.ts`.
 *
 * Provisional until ruled, and marked where they are set:
 * - the AI numbers (credit value, budgets, overage): decision 0106 question 2,
 *   set at build step B5 from a week of the console's own use;
 * - Team's US and Mexican prices, its 5 included unlocks, its 10 members and the
 *   Enterprise floor: decision 0106 question 12.
 */

export type PlanId = 'free' | 'team' | 'enterprise';
export const PLAN_IDS: readonly PlanId[] = ['free', 'team', 'enterprise'];

export type Market = 'us' | 'br' | 'mx';
export type Currency = 'USD' | 'BRL' | 'MXN';
export const MARKET_CURRENCY: Readonly<Record<Market, Currency>> = { us: 'USD', br: 'BRL', mx: 'MXN' };

/** An amount in a currency's minor unit (cents, centavos). */
export interface Money {
  currency: Currency;
  minor: number;
}

// ─────────────────────────────────────────────────────────────────────
// Features and limits
// ─────────────────────────────────────────────────────────────────────

export type Feature =
  | 'passkey_sign_in'
  | 'google_microsoft_sign_in'
  | 'personal_connections'
  | 'members_and_roles'
  | 'company_connections'
  | 'audit_log'
  | 'code_mode'
  | 'sso'
  | 'scim'
  | 'enterprise_managed_authorization'
  | 'org_tree'
  | 'managed_accounts'
  | 'role_grants'
  | 'server_chat_history'
  | 'audit_export'
  | 'company_safe'
  | 'payroll_escrows'
  | 'base_ledgers';

const FREE_FEATURES: readonly Feature[] = ['passkey_sign_in', 'google_microsoft_sign_in', 'personal_connections'];
const TEAM_FEATURES: readonly Feature[] = [
  ...FREE_FEATURES,
  'members_and_roles',
  'company_connections',
  'audit_log',
  'code_mode', // opt-in per company (build plan E6)
];
const ENTERPRISE_FEATURES: readonly Feature[] = [
  ...TEAM_FEATURES,
  'sso',
  'scim',
  'enterprise_managed_authorization',
  'org_tree',
  'managed_accounts',
  'role_grants',
  'server_chat_history',
  'audit_export',
  'company_safe',
  'payroll_escrows',
  'base_ledgers', // once decision 0105's gates clear
];

/** What happens when the month's AI budget is spent (decision 0106 rule 12). */
export type AtAiLimit = 'stop' | 'overage';

export interface PlanLimits {
  plan: PlanId;
  /** Members, the admin included; null is unlimited. */
  members: number | null;
  /** AI credits a month (1 credit = US$0.0001 of model cost, provisional). */
  aiCreditsMonth: number;
  /** AI credits a day, on top of the month's; null is no daily cap. */
  aiCreditsDay: number | null;
  atAiLimit: AtAiLimit;
  /** Fractions of the month's budget at which the company is alerted. */
  aiAlertsAt: readonly number[];
  /** Overage per 2,000 credits past the month's budget; Enterprise only. */
  overagePer2000Credits: Money | null;
  /** Unlocks included each month, rolled over once (`unlocks.ts`). */
  includedUnlocksMonth: number;
  features: ReadonlySet<Feature>;
}

/** 1 AI credit = US$0.0001 of model cost. PROVISIONAL (decision 0106 question 2). */
export const AI_CREDIT_USD = 0.0001;

/**
 * The plans' defaults (build plan, "Plans, prices and limits"). AI numbers
 * PROVISIONAL (0106 question 2); Team's members and unlocks PROVISIONAL (0106
 * question 12). Enterprise's floor includes 100 members, 50 unlocks and
 * 1,000,000 credits a month (0106 question 12, ruled 2026-12-02); a contract
 * (`plan_contracts`) sets more.
 */
export const PLAN_LIMITS: Readonly<Record<PlanId, PlanLimits>> = {
  free: {
    plan: 'free',
    members: 1,
    aiCreditsMonth: 1_000,
    aiCreditsDay: 100,
    atAiLimit: 'stop',
    aiAlertsAt: [0.8],
    overagePer2000Credits: null,
    includedUnlocksMonth: 0,
    features: new Set(FREE_FEATURES),
  },
  team: {
    plan: 'team',
    members: 10,
    aiCreditsMonth: 20_000,
    aiCreditsDay: null,
    atAiLimit: 'stop',
    aiAlertsAt: [0.8],
    overagePer2000Credits: null,
    includedUnlocksMonth: 5,
    features: new Set(TEAM_FEATURES),
  },
  enterprise: {
    plan: 'enterprise',
    members: 100,
    aiCreditsMonth: 1_000_000,
    aiCreditsDay: null,
    atAiLimit: 'overage',
    aiAlertsAt: [0.8, 1],
    overagePer2000Credits: { currency: 'USD', minor: 100 },
    includedUnlocksMonth: 50,
    features: new Set(ENTERPRISE_FEATURES),
  },
};

/** An Enterprise contract's own terms (`plan_contracts`), set by the founder's audited route. */
export interface EnterpriseContract {
  membersLimit: number | null;
  aiCreditsMonth: number;
  unlocksMonth: number;
  overagePer2000Credits: Money | null;
  startsAt: Date;
  endsAt: Date;
}

/**
 * A company's limits: its plan's defaults, with an Enterprise contract's terms in
 * their place while the contract runs. A contract outside its dates, or on
 * another plan, changes nothing. A contract without an overage rate stops at its
 * budget, as Team does: the plan's US-dollar default never stands in for a rate
 * the contract left out.
 */
export function limitsFor(plan: PlanId, contract: EnterpriseContract | null = null, now?: Date): PlanLimits {
  const base = PLAN_LIMITS[plan];
  if (plan !== 'enterprise' || !contract) return base;
  if (now && (now < contract.startsAt || now >= contract.endsAt)) return base;
  return {
    ...base,
    members: contract.membersLimit,
    aiCreditsMonth: contract.aiCreditsMonth,
    includedUnlocksMonth: contract.unlocksMonth,
    overagePer2000Credits: contract.overagePer2000Credits,
    atAiLimit: contract.overagePer2000Credits ? 'overage' : 'stop',
  };
}

export function hasFeature(limits: PlanLimits, feature: Feature): boolean {
  return limits.features.has(feature);
}

// ─────────────────────────────────────────────────────────────────────
// Members
// ─────────────────────────────────────────────────────────────────────

export interface SeatUsage {
  /** Members not deactivated (staged, invited or active). */
  members: number;
  /** Invitations still open (created or sent, not expired) that name no member row yet. */
  openInvitations: number;
}

export type SeatCheck = { ok: true; left: number | null } | { ok: false; reason: 'member_limit'; limit: number };

/** Whether `adding` more people (an invite counts as a seat) fit the plan. */
export function seatCheck(limits: PlanLimits, usage: SeatUsage, adding = 1): SeatCheck {
  if (!Number.isInteger(adding) || adding < 1) throw new RangeError('adding must be a positive integer');
  if (limits.members === null) return { ok: true, left: null };
  const after = usage.members + usage.openInvitations + adding;
  if (after > limits.members) return { ok: false, reason: 'member_limit', limit: limits.members };
  return { ok: true, left: limits.members - after };
}

// ─────────────────────────────────────────────────────────────────────
// The AI limit stops only model work (decision 0106 rule 12)
// ─────────────────────────────────────────────────────────────────────

/**
 * Everything a person or an agent can do that a budget could be asked about.
 * Only the first three run a model of ours.
 */
export type ActionKind =
  // model work
  | 'chat_turn'
  | 'draft'
  | 'matching_run'
  // never stopped by the AI limit
  | 'hand_off'
  | 'signature'
  | 'escrow_fund'
  | 'escrow_release'
  | 'escrow_dispute'
  | 'withdrawal'
  | 'spend_unlock'
  | 'read_unlocks'
  | 'read_grants'
  | 'read_invoices'
  | 'read_audit_log'
  | 'tool_read';

export const MODEL_WORK: ReadonlySet<ActionKind> = new Set<ActionKind>(['chat_turn', 'draft', 'matching_run']);

export type AiBudgetState = 'ok' | 'alert' | 'stopped' | 'overage';

export interface AiBudget {
  state: AiBudgetState;
  /** The month's use as a share of its budget, rounded down to a whole percent (the console's "62 %"). */
  percentOfMonth: number;
  /** The highest alert threshold crossed this month, if any. */
  alertCrossed: number | null;
}

/** The AI budget's state from the month's and the day's credits used. */
export function aiBudget(limits: PlanLimits, used: { month: number; day: number }): AiBudget {
  if (used.month < 0 || used.day < 0) throw new RangeError('usage is never negative');
  const ratio = limits.aiCreditsMonth > 0 ? used.month / limits.aiCreditsMonth : 1;
  const percentOfMonth = Math.floor(ratio * 100);
  const crossed = limits.aiAlertsAt.filter((t) => ratio >= t);
  const alertCrossed = crossed.length ? Math.max(...crossed) : null;
  const monthSpent = used.month >= limits.aiCreditsMonth;
  const daySpent = limits.aiCreditsDay !== null && used.day >= limits.aiCreditsDay;
  let state: AiBudgetState;
  if (limits.atAiLimit === 'overage') state = monthSpent ? 'overage' : alertCrossed !== null ? 'alert' : 'ok';
  else state = monthSpent || daySpent ? 'stopped' : alertCrossed !== null ? 'alert' : 'ok';
  return { state, percentOfMonth, alertCrossed };
}

/**
 * Whether an action may run under the budget's state. Running out stops chat
 * turns, drafts and matching runs, and nothing else: never a hand-off, a
 * signature, an escrow step, a withdrawal, a read of what the company holds, or
 * spending an unlock it holds (decision 0106 rule 12).
 */
export function mayRun(action: ActionKind, state: AiBudgetState): boolean {
  if (!MODEL_WORK.has(action)) return true;
  return state !== 'stopped';
}

/** Overage owed for a month's use past the budget, rounded up to the next 2,000 credits. */
export function overageFor(limits: PlanLimits, usedMonth: number): Money | null {
  if (limits.atAiLimit !== 'overage' || !limits.overagePer2000Credits) return null;
  const over = usedMonth - limits.aiCreditsMonth;
  if (over <= 0) return { currency: limits.overagePer2000Credits.currency, minor: 0 };
  return {
    currency: limits.overagePer2000Credits.currency,
    minor: Math.ceil(over / 2_000) * limits.overagePer2000Credits.minor,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Prices (launch prices: decision 0106 rule 16, decision 0103 rule 6)
// ─────────────────────────────────────────────────────────────────────

export const PACK_SIZES = [5, 15, 40] as const;
export type PackSize = (typeof PACK_SIZES)[number];

export type Product = 'team_month' | 'team_year' | 'unlock' | `pack_${PackSize}`;
export const PRODUCTS: readonly Product[] = ['team_month', 'team_year', 'unlock', 'pack_5', 'pack_15', 'pack_40'];

export function isPackSize(n: number): n is PackSize {
  return (PACK_SIZES as readonly number[]).includes(n);
}

export function packProduct(size: PackSize): Product {
  return `pack_${size}`;
}

export type PriceBook = Readonly<Record<Product, Readonly<Record<Market, number>>>>;

/**
 * The launch prices, in minor units. Every price is a launch price, kept by a
 * company that buys at it (revenue.md's down-only rule). By Pix the price
 * includes the IOF; by card the issuer adds it (decision 0106 rule 17), so the
 * amount here is what the company pays us either way. `unlock` is the single
 * unlock's price, which no checkout sells: it prices packs and fee credit.
 */
export const LAUNCH_PRICES: PriceBook = {
  team_month: { us: 4_900, br: 19_990, mx: 74_900 },
  team_year: { us: 49_000, br: 199_900, mx: 749_000 },
  unlock: { us: 1_000, br: 2_500, mx: 15_000 },
  pack_5: { us: 5_000, br: 12_500, mx: 75_000 },
  pack_15: { us: 12_500, br: 31_900, mx: 189_900 },
  pack_40: { us: 29_900, br: 74_900, mx: 449_000 },
};

/** The current list price; the launch prices until a later book replaces them. */
export function listPrice(product: Product, market: Market, book: PriceBook = LAUNCH_PRICES): Money {
  return { currency: MARKET_CURRENCY[market], minor: book[product][market] };
}

/**
 * What a company pays for a product: the lower of the list price and the price it
 * has locked by buying before (down-only: a company's price never rises). A lock
 * in another currency than the market's is a bug and throws.
 */
export function priceForCompany(product: Product, market: Market, lock: Money | null, book: PriceBook = LAUNCH_PRICES): Money {
  const list = listPrice(product, market, book);
  if (!lock) return list;
  if (lock.currency !== list.currency) throw new Error(`price lock in ${lock.currency} for market ${market}`);
  return lock.minor < list.minor ? lock : list;
}
