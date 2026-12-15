// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The seam for x402 on the plane (workspace decision 0136 C6.4, C6.5 and C10 step 3): re-quote a resource when the
 * person taps Pay, and retry it with the payment the phone signed. The plane never signs: the phone builds and signs
 * the payload (cofferdam-app `src/lib/x402/authorization.ts`, `payload.ts`, `sign.ts`) and the plane only carries the
 * `PAYMENT-SIGNATURE` header value it receives, opaque, to the merchant.
 *
 * The implementation over the network is `x402/http.ts` `httpForwarder` (https only, the C3.9 host checks,
 * `redirect: 'manual'`, a 10 s timeout, a size cap on the answer, the rule 6 identifier check on the URL), used only by
 * `x402/payments.ts` behind `X402_PAYMENTS`; `test/fixtures/browse/fakeX402Forwarder.ts` is the tests'.
 */

/** x402 v2's headers, as cofferdam-app's `requirements.ts` and `payload.ts` name them. */
export const PAYMENT_REQUIRED_HEADER = 'payment-required';
export const PAYMENT_SIGNATURE_HEADER = 'payment-signature';
export const PAYMENT_RESPONSE_HEADER = 'payment-response';

/** A fresh 402 as the merchant answered it: the header undecoded, for the policy port to read (step 7). */
export type QuoteResult =
  | { ok: true; host: string; paymentRequired: string }
  /** `not_402`: the resource answered something else (free now, gone); `refused`: a check refused the host or URL. */
  | { ok: false; reason: 'not_402' | 'refused' | 'unavailable' };

/** The paid answer: untrusted content, redacted and sealed by the caller before any run reads it (C6.5). */
export type RetryResult =
  | { ok: true; status: number; contentType: string; body: string; paymentResponse?: string }
  | { ok: false; reason: 'payment_refused' | 'refused' | 'unavailable' };

export interface X402Forwarder {
  quote(url: string): Promise<QuoteResult>;
  /** The same GET as the quote, with `PAYMENT-SIGNATURE: <paymentSignature>`. */
  retry(url: string, paymentSignature: string): Promise<RetryResult>;
}
