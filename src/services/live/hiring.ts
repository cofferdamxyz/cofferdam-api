// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { HiringReader } from '../work/hiringSession.js';

// This read has no draft, evidence, identifiers or action arguments.
export const hiringRead = {
  name: 'read_hiring_question',
  description: 'For this call’s hiring draft, read one question after the person finishes each relevant answer. Wait for their answer before reading again. If no question is available, ask them to repeat. If the result includes a guide range, say it is non-binding. Ask the one returned question. Never promise availability, issue a quote, or take an action.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export function liveHiringQuestion(reader: HiringReader | undefined, args: Record<string, unknown>): string {
  if (!reader || Object.keys(args).length) return 'Unavailable.';
  return reader.take('live')?.question ?? 'No pending question.';
}
