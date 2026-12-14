// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Split by workspace decision 0134 rule 3: the spec (types, schemas, text form) is `@cofferdam/tools`'
// `catalogue/mySchedule.ts`, the runner is `run/mySchedule.ts`. This path re-exports both, and the tool as the gateway holds it,
// for one release.

import type { MySchedule, ScheduleRange } from '@cofferdam/tools';

import { toolOf } from './gateway.js';
import type { ToolDef } from './types.js';

export * from '@cofferdam/tools/catalogue/mySchedule';
export * from './run/mySchedule.js';

export const mySchedule = toolOf('my_schedule') as unknown as ToolDef<{ range: ScheduleRange }, MySchedule>;
