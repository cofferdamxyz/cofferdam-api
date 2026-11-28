// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's prompt compiler takes user-audience skills only (workspace
 * decisions 0048 and 0106 rule 5): an enterprise skill, served only after
 * sign-in through the connector, never reaches the app's chat prompt, and
 * neither does an integrator or team skill. Checked on a made-up catalogue
 * holding every audience, and on the workspace's own when this checkout sits
 * inside it (directly, or as a worktree under the workspace's `.worktrees/`).
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { PRODUCT_FACTS } from '../src/services/chat/facts.generated.js';
// @ts-expect-error untyped script
import { compile, skillsDir } from '../scripts/compile-skills.mjs';

type Compiled = { block: string; sources: { name: string; hash: string }[] };
const compileSkills = compile as (dir: string) => Compiled;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The workspace catalogue: the compiler's own lookup, else two levels up for a worktree under `.worktrees/`. */
function workspaceSkills(): string | null {
  const own = (skillsDir as () => string | null)();
  if (own) return own;
  const worktree = resolve(repo, '..', '..', 'skills');
  return existsSync(join(worktree, 'cofferdam-basics', 'SKILL.md')) ? worktree : null;
}

const skill = (name: string, audience: string) =>
  `---\nname: ${name}\naudience: ${audience}\nlanguage: en\nupdated: 2026-11-28\n---\n\n# ${name}\n\n- [built] A built fact for the ${audience} audience.\n- [planned] A planned fact for the ${audience} audience.\n`;

const dir = mkdtempSync(join(tmpdir(), 'skills-audience-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('compile-skills (decision 0048) and the enterprise audience (decision 0106 rule 5)', () => {
  it('compiles user skills only from a catalogue holding every audience', () => {
    for (const audience of ['user', 'enterprise', 'integrator', 'team']) {
      mkdirSync(join(dir, `s-${audience}`));
      writeFileSync(join(dir, `s-${audience}`, 'SKILL.md'), skill(`s-${audience}`, audience));
    }
    const out = compileSkills(dir);
    expect(out.sources.map((s) => s.name)).toEqual(['s-user']);
    expect(out.block).toContain('A built fact for the user audience.');
    expect(out.block).toContain('Not yet: A planned fact for the user audience.');
    for (const audience of ['enterprise', 'integrator', 'team']) expect(out.block).not.toContain(`the ${audience} audience`);
  });

  it('leaves every enterprise skill of the workspace out of the compiled facts and of the committed prompt', () => {
    const ws = workspaceSkills();
    if (!ws) return; // outside a workspace clone there is no catalogue to read
    const enterprise = readdirSync(ws).filter((name) => {
      const path = join(ws, name, 'SKILL.md');
      return existsSync(path) && /^audience:\s*enterprise\s*$/m.test(readFileSync(path, 'utf8').split('\n---\n')[0]!);
    });
    expect(enterprise.length).toBeGreaterThan(0);
    const out = compileSkills(ws);
    for (const name of enterprise) {
      expect(out.sources.map((s) => s.name)).not.toContain(name);
      // No fact of the enterprise skill reaches the block or the committed prompt.
      const facts = readFileSync(join(ws, name, 'SKILL.md'), 'utf8')
        .split('\n')
        .map((l) => /^- \[(?:built|planned)\] (.+)$/.exec(l.trim())?.[1])
        .filter((f): f is string => !!f);
      expect(facts.length).toBeGreaterThan(0);
      for (const f of facts) {
        expect(out.block, `${name}: ${f}`).not.toContain(f);
        expect(PRODUCT_FACTS, `${name}: ${f}`).not.toContain(f);
      }
    }
  });
});
