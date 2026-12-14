// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Hoisted to `tools/policy.ts` (workspace decision 0134 rule 3), its pure half `@cofferdam/tools` `decide`; this path
// re-exports it for one release.
export { decide, type Policy, type PolicyInput } from '../../tools/policy.js';
