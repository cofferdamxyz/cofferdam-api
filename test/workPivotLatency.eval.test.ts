// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The registry's fallback (`work-pivot`, DeepSeek V4.1 Flash, reasoning off) timed as a listing publish calls it:
 * the request `pivotRequest` builds for a worker's occupation or skill with its locale and the nearest candidates,
 * over the Workers AI REST API from the Mac (no gateway, as the other evals). Synthetic strings only, never a CV.
 *
 *   PIVOT_LATENCY_EVAL=1 direnv exec .. yarn vitest run test/workPivotLatency.eval.test.ts
 *
 * One pass one call at a time (the first may meet a cold model), then one wave of `SNAP_CONCURRENCY` at once, as a
 * publish's snaps run. Prints each call's time, tokens and whether `readPivot` read the answer, and appends the same
 * lines to the file `PIVOT_LATENCY_OUT` names, when set (vitest hides a passing test's console).
 */

import { appendFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { OPS } from '../src/services/inference/index.js';
import type { BandEntry } from '../src/services/work/clef.js';
import { adjudicationState } from '../src/services/work/clef.js';
import { SNAP_CONCURRENCY } from '../src/services/work/listings.js';
import { pivotRequest, readPivot } from '../src/services/work/registry.js';

const RUN = process.env.PIVOT_LATENCY_EVAL === '1';
const MODEL = process.env.WORK_PIVOT_MODEL ?? OPS['work-pivot'].model;

const entry = (token: string, labelEn: string, matched = labelEn, matchedLang = 'en'): BandEntry => ({ token, labelEn, matched, matchedLang, matchedRegion: null });

/** Synthetic claims in the launch markets' languages, each with the kind of nearest candidates a band shows. */
const CASES: { kind: 'pos' | 'skill'; raw: string; lang: string; market: string; entries: BandEntry[] }[] = [
  { kind: 'pos', raw: 'Eletricista naval', lang: 'pt', market: 'br-rj', entries: [entry('pos:electrician', 'electrician', 'eletricista', 'pt'), entry('pos:ship-electrician', 'marine electrician'), entry('pos:electrical-engineer', 'electrical engineer')] },
  { kind: 'pos', raw: 'Frentista', lang: 'pt', market: 'br-sp', entries: [entry('pos:fuel-station-specialised-seller', 'fuel station specialised seller'), entry('pos:cashier', 'cashier')] },
  { kind: 'pos', raw: 'Albañil', lang: 'es', market: 'mx', entries: [entry('pos:bricklayer', 'bricklayer'), entry('pos:construction-worker', 'construction worker')] },
  { kind: 'skill', raw: 'Leitura de desenho técnico', lang: 'pt', market: 'br-sp', entries: [entry('skill:interpret-technical-drawings', 'interpret 2D plans'), entry('skill:read-engineering-drawings', 'read engineering drawings')] },
  { kind: 'skill', raw: 'Soldadura TIG', lang: 'es', market: 'mx', entries: [entry('skill:tig-welding', 'use TIG welding'), entry('skill:welding', 'weld')] },
  { kind: 'pos', raw: 'Service plumber', lang: 'en', market: 'us-tx', entries: [entry('pos:plumber', 'plumber'), entry('pos:pipefitter', 'pipefitter')] },
];

interface Timed {
  raw: string;
  ms: number;
  ok: boolean;
  read: boolean;
  tokensIn?: number;
  tokensOut?: number;
}

async function call(accountId: string, token: string, c: (typeof CASES)[number]): Promise<Timed> {
  const state = adjudicationState(c.kind, c.raw, { lang: c.lang, market: c.market });
  const req = pivotRequest(MODEL, c.kind, state, c.raw, c.entries);
  const t0 = performance.now();
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  const body = (await res.json().catch(() => null)) as { result?: { usage?: { prompt_tokens?: number; completion_tokens?: number } } } | null;
  const ms = Math.round(performance.now() - t0);
  const result = body?.result;
  return { raw: c.raw, ms, ok: res.ok, read: res.ok && readPivot(MODEL, result, c.entries) !== null, tokensIn: result?.usage?.prompt_tokens, tokensOut: result?.usage?.completion_tokens };
}

/** One line to the console and, when `PIVOT_LATENCY_OUT` names a file, to it. */
const say = (text: string) => {
  console.log(text);
  if (process.env.PIVOT_LATENCY_OUT) appendFileSync(process.env.PIVOT_LATENCY_OUT, `${text}\n`);
};

const line = (t: Timed) => `${t.raw.padEnd(28)} ${String(t.ms).padStart(6)} ms  ${t.ok ? 'ok ' : 'ERR'} read=${t.read ? 'yes' : 'no '} in=${t.tokensIn ?? '?'} out=${t.tokensOut ?? '?'}`;

describe.skipIf(!RUN)('the DeepSeek fallback, timed', () => {
  it(
    'one at a time, then a wave of SNAP_CONCURRENCY',
    async () => {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
      const token = process.env.CLOUDFLARE_API_TOKEN;
      if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed (direnv exec ..)');
      say(`model ${MODEL}`);
      say('-- one at a time');
      const serial: Timed[] = [];
      for (const c of CASES) {
        const t = await call(accountId, token, c);
        serial.push(t);
        say(line(t));
      }
      say(`-- ${SNAP_CONCURRENCY} at once`);
      const t0 = performance.now();
      const wave = await Promise.all(CASES.slice(0, SNAP_CONCURRENCY).map((c) => call(accountId, token, c)));
      for (const t of wave) say(line(t));
      say(`wave wall ${Math.round(performance.now() - t0)} ms`);
      expect(serial.length + wave.length).toBe(CASES.length + SNAP_CONCURRENCY);
    },
    180_000,
  );
});
