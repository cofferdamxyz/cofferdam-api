// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Split by workspace decision 0134 rule 3: the spec (types, schemas, text form) is `@cofferdam/tools`'
// `catalogue/myPayments.ts`, the runner is `run/myPayments.ts`. This path re-exports both, and the tool as the gateway holds it,
// for one release.

import type { MyPayments, PaymentDirection, PaymentPeriod } from '@cofferdam/tools';

import { toolOf } from './gateway.js';
import type { ToolDef } from './types.js';

export * from '@cofferdam/tools/catalogue/myPayments';
export * from './run/myPayments.js';

export const myPayments = toolOf('my_payments') as unknown as ToolDef<{ period: PaymentPeriod; direction?: PaymentDirection }, MyPayments>;
