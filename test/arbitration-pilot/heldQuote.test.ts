// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { simulateRecurringQuote, type HeldRoute } from './heldQuote.ts';

const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const terms = {
  funderId: 'f', workerId: 'w', witnessId: 't', arbiterId: 'a', feePayeeId: 'p', refundToId: 'r',
  windowPay: 950n, held: 50n, closeout: 900n, feeBps: 200,
  window0StartMs: start, windowEndsMs: [start + day, start + 29 * day],
  releaseDelayMs: 5000, contestWindowMs: 3000, disputeWindowMs: 10000,
};
const route: HeldRoute = {
  independentContractor: true, routeApproved: true, marketApproved: true, sectorApproved: true,
  scheduleVersion: 'term-1', workerApprovedVersion: 'term-1', hirerApprovedVersion: 'term-1',
  timeZone: 'UTC', latestReleaseMs: start + 32 * day - 1,
  installments: terms.windowEndsMs.map(end => ({ ordinaryPaydayMs: end + 6000 })),
};

it('0152 defaults to zero and requires fresh matching approvals for a renewed hold', () => {
  const { held, ...fresh } = terms;
  expect(simulateRecurringQuote(fresh).config.held).toBe(0n);
  expect(() => simulateRecurringQuote({ ...fresh, held }, { ...route, scheduleVersion: 'term-2' })).toThrow('held_approval');
});
it('0152 floors each installment independently and excludes conditional termination money', () => {
  expect(simulateRecurringQuote(terms, route).config.held).toBe(50n);
  expect(() => simulateRecurringQuote({ ...terms, windowPay: 949n }, route)).toThrow('held_limit');
  expect(() => simulateRecurringQuote({ ...terms, held: 51n }, route)).toThrow('held_limit');
});
it('0152 refuses employee, uncertain and unapproved routes', () => {
  expect(() => simulateRecurringQuote({ ...terms, employee: true }, route)).toThrow('held_route');
  for (const key of ['independentContractor', 'marketApproved', 'sectorApproved', 'routeApproved']) {
    expect(() => simulateRecurringQuote(terms, { ...route, [key]: false })).toThrow('held_route');
  }
});
it('0152 rejects the first instant of day 31 and an earlier binding deadline missed by 1ms', () => {
  expect(() => simulateRecurringQuote(terms, { ...route, latestReleaseMs: route.latestReleaseMs + 1 })).toThrow('held_deadline');
  const installments = [{ ...route.installments[0]!, earlierDeadlineMs: route.latestReleaseMs - 1 }, route.installments[1]!];
  expect(() => simulateRecurringQuote(terms, { ...route, installments })).toThrow('held_deadline');
  expect(() => simulateRecurringQuote(terms, { ...route, installments, latestReleaseMs: route.latestReleaseMs - 1 })).not.toThrow();
});
it('0152 blocks omitted paydays and release promises before the last window can settle', () => {
  expect(() => simulateRecurringQuote(terms, { ...route, installments: [] })).toThrow('held_schedule');
  expect(() => simulateRecurringQuote(terms, { ...route, latestReleaseMs: start + 29 * day })).toThrow('held_schedule');
});
