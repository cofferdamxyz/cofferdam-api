// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * x402 on the plane: the policy of workspace decision 0136 rule 2.2, ported from cofferdam-app's
 * `src/lib/x402/requirements.ts` (the phone's signer, which runs the same policy again before it signs), and the
 * check that a payment the phone signed matches the quote it was shown (C6.5). Pure: viem's address helpers only,
 * no network. The plane never signs and never holds a key: it decodes the merchant's `PAYMENT-REQUIRED` to decide
 * whether a card may be shown, and decodes the phone's `PAYMENT-SIGNATURE` only to check it against the quote before
 * it forwards that header value unchanged.
 *
 * Refused, before anything is shown (rule 2.2, rule 4):
 * - a scheme other than `exact`, and an `exact` requirement whose `extra.assetTransferMethod` is not EIP-3009
 *   (Permit2 is never signed for a bot);
 * - a network other than `X402_NETWORK` (Base Sepolia until mainnet is ruled), and a pinned network not enabled;
 * - an asset other than that network's pinned USDC;
 * - an amount that is not a positive integer of base units, or over what is left of the limits;
 * - a `payTo` that is not an address, or the zero address;
 * - a `maxTimeoutSeconds` that is not a positive integer (a valid one is clamped to `TIMEOUT_CEILING_S`);
 * - an EIP-712 domain (`extra.name`, `extra.version`) other than the token's pinned one.
 *
 * Nothing decoded here reaches a model: the model sees at most the host and the price (rule 6).
 */

import { getAddress, isAddress, zeroAddress } from 'viem';

export const X402_VERSION = 2;

/** The longest an authorization may stay valid, whatever the merchant says (rule 2.2; the phone's ceiling too). */
export const TIMEOUT_CEILING_S = 120;
/** How far behind the phone's clock its `validAfter` sits (cofferdam-app `authorization.ts` `VALID_AFTER_SLACK_S`). */
export const VALID_AFTER_SLACK_S = 600;
/** Clock skew allowed between the phone and the plane when the signed `validBefore` is checked against the ceiling. */
export const CLOCK_SKEW_S = 120;

export const BASE_SEPOLIA = 'eip155:84532';
export const BASE_MAINNET = 'eip155:8453';

/** The one network bots pay on (rule 4, C8): Base Sepolia until mainnet is ruled. A single constant to change. */
export const X402_NETWORK = BASE_SEPOLIA;

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource?: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface PinnedToken {
  network: string;
  chainId: number;
  asset: `0x${string}`;
  name: string;
  version: string;
  decimals: number;
  enabled: boolean;
}

/** Circle's USDC per network, pinned in code exactly as the phone pins it (`requirements.ts` `PINNED_USDC`). */
export const PINNED_USDC: Readonly<Record<string, PinnedToken>> = {
  [BASE_SEPOLIA]: {
    network: BASE_SEPOLIA,
    chainId: 84532,
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    name: 'USDC',
    version: '2',
    decimals: 6,
    enabled: true,
  },
  [BASE_MAINNET]: {
    network: BASE_MAINNET,
    chainId: 8453,
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    name: 'USD Coin',
    version: '2',
    decimals: 6,
    enabled: false,
  },
};

export type DecodeRefusal = 'missing' | 'malformed' | 'version';

/** The largest header or body this decodes (a 402 answer is small; anything larger is refused as malformed). */
export const PAYMENT_HEADER_MAX_CHARS = 16_384;

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** Base64 (standard or URL-safe) to UTF-8 text, or null. */
export function decodeBase64Text(s: string): string | null {
  const t = s.trim();
  if (!t || t.length > PAYMENT_HEADER_MAX_CHARS || !BASE64.test(t)) return null;
  try {
    const bin = atob(t.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

/** UTF-8 text to standard base64. */
export function encodeBase64Text(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function isRequirementShape(v: unknown): v is PaymentRequirements {
  if (!isObj(v)) return false;
  return (
    typeof v.scheme === 'string' &&
    typeof v.network === 'string' &&
    typeof v.amount === 'string' &&
    typeof v.asset === 'string' &&
    typeof v.payTo === 'string' &&
    typeof v.maxTimeoutSeconds === 'number' &&
    (v.extra === undefined || isObj(v.extra))
  );
}

/** Decodes a 402's `PaymentRequired` from the `PAYMENT-REQUIRED` header (base64 of the JSON), as the phone does. */
export function decodePaymentRequired(header: string | null | undefined): { ok: true; value: PaymentRequired } | { ok: false; reason: DecodeRefusal } {
  if (!header || !header.trim()) return { ok: false, reason: 'missing' };
  const text = decodeBase64Text(header);
  if (text == null) return { ok: false, reason: 'malformed' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isObj(raw)) return { ok: false, reason: 'malformed' };
  if (raw.x402Version !== X402_VERSION) return { ok: false, reason: 'version' };
  if (!Array.isArray(raw.accepts)) return { ok: false, reason: 'malformed' };
  const resource = isObj(raw.resource) && typeof raw.resource.url === 'string' ? (raw.resource as unknown as ResourceInfo) : undefined;
  return {
    ok: true,
    value: {
      x402Version: X402_VERSION,
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
      ...(resource ? { resource } : {}),
      accepts: raw.accepts.filter(isRequirementShape),
    },
  };
}

export type RequirementRefusal =
  | 'scheme'
  | 'transfer_method'
  | 'network'
  | 'network_not_ruled'
  | 'asset'
  | 'amount_invalid'
  | 'amount_over_limit'
  | 'pay_to'
  | 'timeout_invalid'
  | 'domain';

export interface PaymentPolicy {
  network: string;
  /** What is left of the limits, in base units. */
  maxAmount: bigint;
}

export interface PaymentChoice {
  requirement: PaymentRequirements;
  token: PinnedToken;
  amount: bigint;
  payTo: `0x${string}`;
  timeoutS: number;
}

const sameAddress = (a: string, b: string) => isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && getAddress(a) === getAddress(b);

export function checkRequirement(r: PaymentRequirements, policy: PaymentPolicy): { ok: true; choice: PaymentChoice } | { ok: false; reason: RequirementRefusal } {
  if (r.scheme !== 'exact') return { ok: false, reason: 'scheme' };
  const method = r.extra?.assetTransferMethod;
  if (method !== undefined && method !== 'eip3009') return { ok: false, reason: 'transfer_method' };
  if (r.network !== policy.network) return { ok: false, reason: 'network' };
  const token = Object.prototype.hasOwnProperty.call(PINNED_USDC, r.network) ? PINNED_USDC[r.network] : undefined;
  if (!token) return { ok: false, reason: 'network' };
  if (!token.enabled) return { ok: false, reason: 'network_not_ruled' };
  if (!sameAddress(r.asset, token.asset)) return { ok: false, reason: 'asset' };
  if (!/^[0-9]{1,30}$/.test(r.amount)) return { ok: false, reason: 'amount_invalid' };
  const amount = BigInt(r.amount);
  if (amount <= 0n) return { ok: false, reason: 'amount_invalid' };
  if (amount > policy.maxAmount) return { ok: false, reason: 'amount_over_limit' };
  if (!isAddress(r.payTo, { strict: false }) || getAddress(r.payTo) === zeroAddress) return { ok: false, reason: 'pay_to' };
  if (!Number.isSafeInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds <= 0) return { ok: false, reason: 'timeout_invalid' };
  if (r.extra?.name !== token.name || r.extra?.version !== token.version) return { ok: false, reason: 'domain' };
  return { ok: true, choice: { requirement: r, token, amount, payTo: getAddress(r.payTo), timeoutS: Math.min(r.maxTimeoutSeconds, TIMEOUT_CEILING_S) } };
}

/** The first requirement the policy accepts; else the first `exact` entry's refusal (or the first entry's). */
export function choosePayment(
  required: PaymentRequired,
  policy: PaymentPolicy,
): { ok: true; choice: PaymentChoice } | { ok: false; reason: RequirementRefusal | 'none' } {
  const refused: { index: number; reason: RequirementRefusal }[] = [];
  for (const [index, r] of required.accepts.entries()) {
    const checked = checkRequirement(r, policy);
    if (checked.ok) return checked;
    refused.push({ index, reason: checked.reason });
  }
  if (refused.length === 0) return { ok: false, reason: 'none' };
  const firstExact = refused.find((x) => required.accepts[x.index]?.scheme === 'exact');
  return { ok: false, reason: (firstExact ?? refused[0]!).reason };
}

/** What the plane keeps of a quote to check the signed payment against (never shown to a model or a card). */
export interface QuotedRequirement {
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  /** The merchant's requirement as quoted, JSON: the payload's `accepted` must equal it field by field. */
  requirementJson: string;
  timeoutS: number;
}

export function quotedOf(choice: PaymentChoice): QuotedRequirement {
  return {
    network: choice.requirement.network,
    asset: choice.token.asset,
    amount: choice.amount.toString(10),
    payTo: choice.payTo,
    requirementJson: canonicalJson(choice.requirement),
    timeoutS: choice.timeoutS,
  };
}

/** JSON with object keys sorted, so two equal requirements compare equal whatever their key order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The signed payment as far as the plane checks it: what moves, to whom, from whom, for how long, and its nonce. */
export interface SignedPayment {
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  validAfter: number;
  validBefore: number;
  /** 32 bytes, 0x-hex, lower-case. */
  nonce: string;
}

export type SignedRefusal =
  | 'malformed'
  | 'version'
  | 'accepted_mismatch'
  | 'pay_to_mismatch'
  | 'amount_mismatch'
  | 'from_mismatch'
  | 'window'
  | 'nonce'
  | 'signature';

const UINT = /^[0-9]{1,30}$/;
const NONCE = /^0x[0-9a-fA-F]{64}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})+$/;
/** An ERC-1271 signature from the account is about 480 to 512 bytes (decision 0136's change log); the cap is generous. */
const SIGNATURE_MAX_HEX = 2 + 2 * 4096;

/**
 * Checks the phone's `PAYMENT-SIGNATURE` value against the quote it signed (C6.5): the payload's `accepted` equals the
 * quoted requirement, the authorization pays exactly the quoted amount to the quoted `payTo` from the person's
 * `account`, its window is no longer than the ceiling allows, and it carries a 32-byte nonce and a signature. The
 * header value is forwarded unchanged; nothing here is put in a model's context.
 */
export function checkSignedPayment(
  header: string,
  quote: QuotedRequirement,
  account: string,
  nowS: number,
): { ok: true; payment: SignedPayment } | { ok: false; reason: SignedRefusal } {
  const text = decodeBase64Text(header);
  if (text == null) return { ok: false, reason: 'malformed' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isObj(raw) || !isObj(raw.accepted) || !isObj(raw.payload) || !isObj(raw.payload.authorization)) return { ok: false, reason: 'malformed' };
  if (raw.x402Version !== X402_VERSION) return { ok: false, reason: 'version' };
  if (canonicalJson(raw.accepted) !== quote.requirementJson) return { ok: false, reason: 'accepted_mismatch' };
  const a = raw.payload.authorization;
  const sig = raw.payload.signature;
  if (
    typeof a.from !== 'string' ||
    typeof a.to !== 'string' ||
    typeof a.value !== 'string' ||
    typeof a.validAfter !== 'string' ||
    typeof a.validBefore !== 'string' ||
    typeof a.nonce !== 'string'
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (!isAddress(a.to, { strict: false }) || !sameAddress(a.to, quote.payTo)) return { ok: false, reason: 'pay_to_mismatch' };
  if (!UINT.test(a.value) || BigInt(a.value) !== BigInt(quote.amount)) return { ok: false, reason: 'amount_mismatch' };
  if (!isAddress(a.from, { strict: false }) || !sameAddress(a.from, account)) return { ok: false, reason: 'from_mismatch' };
  if (!UINT.test(a.validAfter) || !UINT.test(a.validBefore)) return { ok: false, reason: 'window' };
  const validAfter = Number(a.validAfter);
  const validBefore = Number(a.validBefore);
  if (!Number.isSafeInteger(validAfter) || !Number.isSafeInteger(validBefore) || validBefore <= nowS - CLOCK_SKEW_S) return { ok: false, reason: 'window' };
  if (validBefore > nowS + quote.timeoutS + CLOCK_SKEW_S || validAfter > nowS + CLOCK_SKEW_S || validBefore - validAfter > quote.timeoutS + VALID_AFTER_SLACK_S + CLOCK_SKEW_S) {
    return { ok: false, reason: 'window' };
  }
  if (!NONCE.test(a.nonce)) return { ok: false, reason: 'nonce' };
  if (typeof sig !== 'string' || !HEX.test(sig) || sig.length > SIGNATURE_MAX_HEX) return { ok: false, reason: 'signature' };
  return {
    ok: true,
    payment: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter, validBefore, nonce: a.nonce.toLowerCase() },
  };
}

/** Base units of USDC (6 decimals) as the cards' decimal string: 1500000 → "1.5". */
export function usdcText(baseUnits: bigint | number): string {
  const v = BigInt(baseUnits);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** A decimal USDC string (at most six places) as base units, or null. */
export function usdcBaseUnits(v: unknown): bigint | null {
  if (typeof v !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(v)) return null;
  const [whole, frac = ''] = v.split('.') as [string, string?];
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}
