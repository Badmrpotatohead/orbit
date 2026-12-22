// ============================================================
// Orbit Glossary — autoLink classification tests
// ============================================================
// Run via: node --test src/glossary/__tests__/autolink.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAutoLink, normalizeAutoLink, TECHNICAL_CONTEXT_ONLY_TERMS } from '../autolink.js';

test('classifyAutoLink: Orbit-specific terms default to "always"', () => {
  assert.equal(classifyAutoLink('Apollo'), 'always');
  assert.equal(classifyAutoLink('Memtrace'), 'always');
  assert.equal(classifyAutoLink('Sandbox Mode'), 'always');
  assert.equal(classifyAutoLink('MCP'), 'always');
  assert.equal(classifyAutoLink('Capacitor'), 'always');
  assert.equal(classifyAutoLink('Vercel'), 'always');
});

test('classifyAutoLink: collision-prone English terms default to "technical_context_only"', () => {
  assert.equal(classifyAutoLink('branch'), 'technical_context_only');
  assert.equal(classifyAutoLink('Branch'), 'technical_context_only');
  assert.equal(classifyAutoLink('BRANCH'), 'technical_context_only');
  assert.equal(classifyAutoLink('push'), 'technical_context_only');
  assert.equal(classifyAutoLink('pull'), 'technical_context_only');
  assert.equal(classifyAutoLink('fetch'), 'technical_context_only');
  assert.equal(classifyAutoLink('stash'), 'technical_context_only');
  assert.equal(classifyAutoLink('queue'), 'technical_context_only');
  assert.equal(classifyAutoLink('commit'), 'technical_context_only');
});

test('classifyAutoLink: every term in the canonical list returns "technical_context_only"', () => {
  for (const term of TECHNICAL_CONTEXT_ONLY_TERMS) {
    assert.equal(
      classifyAutoLink(term),
      'technical_context_only',
      `expected ${term} to be technical_context_only`
    );
  }
});

test('classifyAutoLink: unknown / empty / non-string defaults to "always"', () => {
  assert.equal(classifyAutoLink(''), 'always');
  assert.equal(classifyAutoLink(null), 'always');
  assert.equal(classifyAutoLink(undefined), 'always');
  assert.equal(classifyAutoLink(123), 'always');
});

test('normalizeAutoLink: passes valid values through, falls back otherwise', () => {
  assert.equal(normalizeAutoLink('always', 'Foo'), 'always');
  assert.equal(normalizeAutoLink('technical_context_only', 'Foo'), 'technical_context_only');
  assert.equal(normalizeAutoLink('manual_only', 'Foo'), 'manual_only');
  assert.equal(normalizeAutoLink('garbage', 'Foo'), 'always');
  assert.equal(normalizeAutoLink('garbage', 'branch'), 'technical_context_only');
  assert.equal(normalizeAutoLink(undefined, 'Apollo'), 'always');
});
