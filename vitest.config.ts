// Vitest's defaults, plus the Claude Code session worktrees under `.claude/`:
// on the Mac they are full checkouts inside this one, so `yarn test` from the
// main checkout would run every worktree's suite too.
//
// `@cofferdam/tools` (workspace decision 0134 rule 2 and question 15) is the
// pinned git dependency in `node_modules`; its sources are TypeScript, so the
// alias maps a subpath to its `.ts` file, as `tsconfig.json`'s `paths` does.
import { fileURLToPath } from 'node:url';

import { configDefaults, defineConfig } from 'vitest/config';

const tools = fileURLToPath(new URL('./node_modules/@cofferdam/tools/packages/tools/src/', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@cofferdam\/tools$/, replacement: `${tools}index.ts` },
      { find: /^@cofferdam\/tools\/(.+)$/, replacement: `${tools}$1.ts` },
    ],
  },
  test: {
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
});
