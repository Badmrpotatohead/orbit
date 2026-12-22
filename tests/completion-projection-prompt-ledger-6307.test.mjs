import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjection } from '../src/completion-projection.js';

test('#6307 flags git prompt numbers that lack a ledger claim', () => {
  const [entry] = buildProjection({
    slug: 'orbit', ledgerClaims: [{ canonical_number: 6307 }],
    commits: [{ hash: 'a'.repeat(40), message: '[Orbit] Prompt #6308 — outside ledger', committedAt: '2026-08-13T00:00:00.000Z' }],
  });
  assert.ok(entry.flags.includes('unclaimed-git-prompt-number'));
});
