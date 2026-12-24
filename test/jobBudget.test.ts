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

  it.each([
    // A deposit or an extra is not the pay, however the total beside it is written.
    ['Pintor amanhã, R$ 300-400, R$ 100 de sinal', 'pt'],
    ['Pintor, 800 euros total, 200 reais adiantado', 'pt'],
    ['Pintor, total de 2000, 200 reais de sinal', 'pt'],
    ['Pintor, pagamento de 2050, sendo 500 reais adiantados', 'pt'],
    ['Diarista, 40 por hora, 200 reais de material', 'pt'],
    ['Diarista, 12 por hora, 200 reais de material', 'pt'],
    ['Diarista, 10/hora, 200 reais de material', 'pt'],
    ['Pedreiro, 200 dia, 50 reais de transporte', 'pt'],
    ['Painter, 40/hour, 200 reais for paint', 'en'],
    ['Pintor, oitocentos total, 200 reais adiantado', 'pt'],
    ['Pintor, até 800 total, 200 reais adiantado', 'pt'],
    ['Pintor, 3k total, 200 reais adiantado', 'pt'],
    ['Pintor, 3 mil total, 200 reais adiantado', 'pt'],
    ['Painter, eight hundred total, 200 reais upfront', 'en'],
    ['Pintor, 45 agora e 300 reais depois', 'pt'],
    // The number words of another language than the one the caller gave.
    ['Pintor, oitocentos no total, 200 reais adiantado', 'en'],
    // A range in words, whatever its size.
    ['Ajudante, entre 40 e 60 reais', 'pt'],
    ['Ajudante, 40 ou 60 reais', 'pt'],
    ['Ajudante, pago de 30 a 120 reais', 'pt'],
    ['Ajudante, entre 10 e R$ 60', 'pt'],
    ['Ajudante, dez ou 60 reais', 'pt'],
    // A total in thousands, whatever the space before its word.
    ['Painter, 2 grand total, 200 reais upfront', 'en'],
    ['Painter, two grand total, 200 reais upfront', 'en'],
    ['Pintor, 3 k total, 200 reais adiantado', 'pt'],
    // A rate after its day, which is no date, and a number no month has.
    ['Pedreiro, por dia 80, 50 reais de transporte', 'pt'],
    ['Pedreiro, por dia 20, 50 reais de transporte', 'pt'],
    ['Pedreiro, por dia: 10, 50 reais de transporte', 'pt'],
    ['Painter, per day 80, 50 reais for lunch', 'en'],
    ['Albañil, al día 80, 50 reales de transporte', 'es'],
    ['Pedreiro, dia 80, 50 reais de transporte', 'pt'],
    ['Pedreiro em março 80 por dia, 50 reais de transporte', 'pt'],
    ['Diarista, 40/50 a hora, 20 reais de passagem', 'pt'],
  ] as const)('leaves the pay in reais empty when another number could be it: %s', (text, language) => {
    expect(jobBudget(text, language, null)).toEqual({ amount: null, currency: 'BRS' });
  });

  it.each([
    ['Dois pintores no dia 20, das 9 às 17h, 400 reais', 'pt', 400],
    ['Pintor em 15/01/2027, 14h30, R$ 400', 'pt', 400],
    ['Pintor em 2027 por 400 reais', 'pt', 400],
    ['A painter on January 15th at 9:30 am for 400 reais', 'en', 400],
    ['Eletricista com NR-35, R$ 400', 'pt', 400],
    ['Garçom, 18:30 às 23:30 R$250', 'pt', 250],
    ['Pintor dia 15 R$ 400', 'pt', 400],
    ['Pintor, 400 reais, 50% adiantado', 'pt', 400],
    ['Garçom por 6 horas, R$ 300', 'pt', 300],
    ['Pintor, R$ 400. Repito: 400 reais', 'pt', 400],
    ['Pintor, mil reais', 'pt', 1000],
    ['Pintor no dia 31, 400 reais', 'pt', 400],
    ['Pintor dia 05, 400 reais', 'pt', 400],
    ['Pintor em 31 de março, 400 reais', 'pt', 400],
    ['A painter on 12/31, 400 reais', 'en', 400],
    ['Move a grand piano for 400 reais', 'en', 400],
    ['Every day 2 painters, 400 reais', 'en', 400],
    ['Garçom todo dia 10 horas, 400 reais', 'pt', 400],
  ] as const)('reads the pay beside a date, a time, a size or a small count: %s', (text, language, amount) => {
    expect(jobBudget(text, language, null)).toEqual({ amount, currency: 'BRS' });
  });

  it.each([
    ['plumber, $400 MAD', 'en'],
    ['plumber, 400 MAD', 'en'],
    ['plomero, 400 PEN', 'es'],
    ['PLUMBER, 400 TRY', 'en'],
  ] as const)('is empty for a currency whose code is also a word: %s', (text, language) => {
    expect(jobBudget(text, language, 400)).toEqual({ amount: null, currency: null });
  });
  it('keeps the pay beside a word that is no code', () => {
    expect(jobBudget('plumber, $400 all in', 'en', 400)).toEqual({ amount: 400, currency: 'USDC' });
    expect(jobBudget('plumber, 400 try tomorrow', 'en', 400)).toEqual({ amount: 400, currency: null });
  });
});
