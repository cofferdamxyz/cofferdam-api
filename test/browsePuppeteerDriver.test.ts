// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { attributesOf, axNodesFrom, type CdpAxNode } from '../src/services/browse/puppeteerDriver.js';
import { browserFor, REAL_DRIVER } from '../src/services/browse/browserEnv.js';
import type { BrowserRunBinding } from '../src/services/browse/remote.js';

describe('the real driver over Browser Run (0136 step 9)', () => {
  it('reads CDP accessibility nodes into refs, never values, and drops ignored and nameless structure', () => {
    const raw: CdpAxNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shop' }, backendDOMNodeId: 1 },
      { nodeId: '2', parentId: '1', role: { value: 'generic' }, backendDOMNodeId: 2 },
      { nodeId: '3', parentId: '2', role: { value: 'link' }, name: { value: ' Prices  and plans ' }, backendDOMNodeId: 3 },
      { nodeId: '4', parentId: '1', role: { value: 'textbox' }, name: { value: 'Password' }, backendDOMNodeId: 4,
        properties: [{ name: 'required', value: { value: true } }, { name: 'focusable', value: { value: true } }] },
      { nodeId: '5', parentId: '1', role: { value: 'button' }, ignored: true, backendDOMNodeId: 5 },
      { nodeId: '6', parentId: '3', role: { value: 'heading' }, name: { value: 'Plans' }, backendDOMNodeId: 6 },
      { nodeId: '7', parentId: '1', role: { value: 'paragraph' }, backendDOMNodeId: 7 },
    ];
    const attrs = new Map([[4, attributesOf(['type', 'PASSWORD', 'name', 'pw', 'value', 'hunter2', 'autocomplete', 'Current-Password'])]]);
    const nodes = axNodesFrom(raw, attrs);
    expect(nodes.map((n) => n.ref)).toEqual(['3', '4', '6']);
    expect(nodes[0]).toMatchObject({ role: 'link', name: 'Prices and plans', depth: 0 });
    expect(nodes[1]).toMatchObject({ role: 'textbox', inputType: 'password', autocomplete: 'current-password', fieldName: 'pw', states: ['required'] });
    expect(nodes[2]).toMatchObject({ role: 'heading', depth: 1 });
    expect(JSON.stringify(nodes)).not.toContain('hunter2');
  });

  it('caps the nodes it hands the model', () => {
    const raw: CdpAxNode[] = Array.from({ length: 50 }, (_, i) => ({ nodeId: String(i + 1), role: { value: 'link' }, name: { value: `L${i}` }, backendDOMNodeId: i + 1 }));
    expect(axNodesFrom(raw, new Map(), 10)).toHaveLength(10);
  });

  it('is the env shim’s factory, still read only with the flag on and the binding bound', () => {
    expect(REAL_DRIVER).not.toBeNull();
    expect(browserFor({ COMPUTER_USE: 'off', BROWSER_RUN: {} as BrowserRunBinding })).toEqual({ ok: false, reason: 'flag_off' });
    expect(browserFor({ COMPUTER_USE: 'on' })).toEqual({ ok: false, reason: 'unbound' });
    expect(browserFor({ COMPUTER_USE: 'on', BROWSER_RUN: {} as BrowserRunBinding }).ok).toBe(true);
  });
});
