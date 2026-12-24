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

  it.each([
    ['Pintor amanhã, pago 800 total, 200 reais adiantado', 'pt'],
    ['Pintor, 800 líquidos, R$ 200 de sinal', 'pt'],
    ['Pintor para o apartamento 302, pago em reais', 'pt'],
    ['Pintor em 2027, pago em reais', 'pt'],
    ['Pintor dia 15, pago em reais', 'pt'],
    ['Pintor das 9 às 17, pago em reais', 'pt'],
    ['Eletricista com NR 10, pago em reais', 'pt'],
  ] as const)('never takes another number as a pay in reais: %s', (text, language) => {
    expect(jobBudget(text, language, null)).toEqual({ amount: null, currency: 'BRS' });
  });

  it.each([
    ['Pintor dia 15 de janeiro às 9h, R$ 400', 'pt', 400],
    ['Pintor das 8 às 17, R$ 400', 'pt', 400],
    ['Dois pintores em março de 2027, 400 reais', 'pt', 400],
    ['Pintar 120 m² amanhã por R$ 1.500', 'pt', 1500],
    ['Pintor amanhã, 1.500 reais', 'en', 1500],
    ['A painter tomorrow, R$1,500', 'pt', 1500],
    ['Intérprete de Libras amanhã, R$ 400', 'pt', 400],
  ] as const)('reads the pay beside other numbers: %s', (text, language, amount) => {
    expect(jobBudget(text, language, null)).toEqual({ amount, currency: 'BRS' });
  });

  it.each([
    ['Shoot 3 real estate listings tomorrow, $300', 'en', 300],
    ['2 real painters, $300', 'en', 300],
    ['Move a 300 pound piano tomorrow, $200', 'en', 200],
    ['Movers who can lift 50 pounds, 400 USDC', 'en', 400],
    ['Draw 3 CAD plans, $400', 'en', 400],
    ['Intérprete de Libras amanhã, $400', 'pt', 400],
  ] as const)('keeps a pay in dollars beside a word that looks like another coin: %s', (text, language, amount) => {
    expect(jobBudget(text, language, amount)).toEqual({ amount, currency: 'USDC' });
  });

  it.each([
    ['plumber, 400 Canadian dollars', 'en'],
    ['encanador, 400 dólares canadenses', 'pt'],
    ['plumber, $400 CAD', 'en'],
    ['plumber, $400 canadian', 'en'],
    ['plumber, 400 CAD or $300', 'en'],
    ['move a 400 pound piano, $200', 'en'],
  ] as const)('drops a figure whose own coin is another: %s', (text, language) => {
    expect(jobBudget(text, language, 400)).toEqual({ amount: null, currency: null });
  });
});
