// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Split by workspace decision 0134 rule 3: the spec (types, schemas, text form) is `@cofferdam/tools`'
// `catalogue/handOff.ts`, the runner is `run/handOff.ts`. This path re-exports both, and the tool as the gateway holds it,
// for one release.

import type { HandOff, HandOffIntent } from '@cofferdam/tools';

import { toolOf } from './gateway.js';
import type { ToolDef } from './types.js';

export { HAND_OFF_INTENTS, type HandOffIntent } from '@cofferdam/tools/actions';
export * from '@cofferdam/tools/catalogue/handOff';
export * from './run/handOff.js';

export const handOff = toolOf('hand_off') as unknown as ToolDef<{ intent: HandOffIntent }, HandOff>;
