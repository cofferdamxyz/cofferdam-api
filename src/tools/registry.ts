// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Absorbed by `gateway.ts` (workspace decision 0134 rule 3): `TOOLS`, `callTool`, `listTools` and the rest are the
// gateway's; this path re-exports them for one release. New code imports `gateway.ts`.
export { callTool, defaultToolDeps, describe, listTools, toolLog, TOOLS } from './gateway.js';
