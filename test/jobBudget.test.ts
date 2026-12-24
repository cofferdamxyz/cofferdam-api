// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { jobBudget } from '../src/services/work/budget.js';

describe('jobBudget: the pay and the coin the words name', () => {
  it('names no coin for a bare number, so the phone gives it its region\u2019s', () => {
    expect(jobBudget('Jardineiro semanal, 60 por visita.', 'pt', 60)).toEqual({ amount: 60, currency: null });
    expect(jobBudget('electrician tomorrow, budget 400', 'en', 400)).toEqual({ amount: 400, currency: null });
    expect(jobBudget('an electrician tomorrow at 9', 'en', null)).toEqual({ amount: null, currency: null });
  });

  it('keeps dollars dollars in every language', () => {
    expect(jobBudget('eletricista amanhã, pago $400', 'pt', 400)).toEqual({ amount: 400, currency: 'USDC' });
    expect(jobBudget('eletricista amanhã por 400 dólares', 'pt', 400)).toEqual({ amount: 400, currency: 'USDC' });
    expect(jobBudget('PHP developer for a day, 400 USDC', 'en', 400)).toEqual({ amount: 400, currency: 'USDC' });
  });

  it.each([
    ['Preciso de um encanador amanhã cedo para trocar uma torneira, pago R$ 300.', 'pt', 300],
    ['pintor para 3 quartos amanhã às 9, 1.500 reais', 'pt', 1500],
    ['pintor amanhã às 14h, 2 mil reais', 'pt', 2000],
    ['a painter tomorrow at 9am for 400 reais', 'en', 400],
    ['un pintor mañana por 400 reales', 'es', 400],
  ] as const)('reads reais in code: %s', (text, language, amount) => {
    expect(jobBudget(text, language, null)).toEqual({ amount, currency: 'BRS' });
  });

  it('leaves the pay to the hirer when the reais do not read for sure', () => {
    for (const text of ['pintor, 300 a 400 reais', 'pintor, 300-400 reais', 'pintor, até 400 reais', 'pintor, 2 mil e 500 reais', 'pintor, 99,50 reais']) {
      expect(jobBudget(text, 'pt', null), text).toEqual({ amount: null, currency: 'BRS' });
    }
  });

  it('is empty for another currency or for both coins, whatever the model read', () => {
    for (const text of ['plomero, pago 1500 pesos', 'plumber, 400 MXN', 'plumber, CA$400', 'plumber, 400 euros', 'plumber, $80 or 400 reais']) {
      expect(jobBudget(text, 'en', 400), text).toEqual({ amount: null, currency: null });
    }
  });
});
