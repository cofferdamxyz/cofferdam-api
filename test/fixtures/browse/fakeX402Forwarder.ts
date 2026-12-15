// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** An `X402Forwarder` over fixture answers (workspace decision 0136 C10 step 3): records every call, sends nothing. */

import type { QuoteResult, RetryResult, X402Forwarder } from '../../../src/services/browse/forwarder.js';

export class FakeX402Forwarder implements X402Forwarder {
  readonly quotes: string[] = [];
  readonly retries: { url: string; paymentSignature: string }[] = [];

  constructor(private readonly answers: Record<string, { quote: QuoteResult; retry?: RetryResult }>) {}

  async quote(url: string): Promise<QuoteResult> {
    this.quotes.push(url);
    return this.answers[url]?.quote ?? { ok: false, reason: 'unavailable' };
  }

  async retry(url: string, paymentSignature: string): Promise<RetryResult> {
    this.retries.push({ url, paymentSignature });
    return this.answers[url]?.retry ?? { ok: false, reason: 'unavailable' };
  }
}
