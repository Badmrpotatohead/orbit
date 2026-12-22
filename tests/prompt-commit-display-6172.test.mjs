import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { resolvePromptCommitDisplay } from '../src/prompt-commit-display.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';

const REWRITTEN_ROWS = [
  [548, '6164', 'd45cd3512', 'a6c7b77a92'],
  [547, '6163', '9cfecae8fa', '7f9156378e'],
  [545, '6161', 'b7c0546b5', '929e9e8004'],
  [538, '6147', '07c968503', '852f4855ea'],
  [537, '6146', 'c14c25b82', 'd523cae2b4'],
];

test('rewritten run commits always display their integrated verified identity', () => {
  for (const [id, , reported, verified] of REWRITTEN_ROWS) {
    const display = resolvePromptCommitDisplay({
      id,
      reported_commit_hash: reported,
      commit_verified_hash: verified,
    });
    assert.equal(display.hash, verified);
    assert.equal(display.linkHash, verified);
    assert.equal(display.provenance.hash, reported);
    assert.equal(display.provenance.differsFromVerified, true);
  }
});

test('matching identities render without duplicate provenance detail', () => {
  const display = resolvePromptCommitDisplay({
    reported_commit_hash: 'a6c7b77a92',
    commit_verified_hash: 'a6c7b77a92',
  });
  assert.equal(display.label, 'a6c7b77a92');
  assert.equal(display.provenance.differsFromVerified, false);
});

test('an unverified prompt has honest copy, no headline hash, and retained provenance', () => {
  const display = resolvePromptCommitDisplay({ reported_commit_hash: 'd45cd3512' });
  assert.equal(display.state, 'unverified');
  assert.equal(display.hash, null);
  assert.equal(display.linkHash, null);
  assert.equal(display.label, 'Commit not yet verified');
  assert.equal(display.provenance.hash, 'd45cd3512');
});

test('completion projection joins a rewritten row by verified hash and exposes provenance', () => {
  const [, number, reported, verified] = REWRITTEN_ROWS[0];
  const [entry] = buildProjection({
    slug: 'orbit',
    commits: [{
      hash: verified,
      shortHash: verified.slice(0, 8),
      message: `[Orbit] Prompt #${number} — integrated`,
      committedAt: '2026-08-09T12:00:00Z',
      author: 'tester',
    }],
    promptRows: [{
      id: 548,
      project: 'orbit',
      prompt_number: number,
      status: 'completed',
      report_status: 'Shipped',
      reported_commit_hash: reported,
      commit_verified_hash: verified,
      has_verified_owned_task_commit: 1,
      content: `[Orbit] Prompt #${number} — integrated`,
    }],
  });
  const view = toViewEntry(entry);
  assert.equal(view.queueRowId, 548);
  assert.equal(view.commit, verified);
  assert.equal(view.commitDisplay.linkHash, verified);
  assert.equal(view.commitDisplay.provenance.hash, reported);
});

test('Needs You consumes the same display contract', () => {
  const [item] = buildNeedsYouEntries({
    rows: [{
      id: 548,
      project: 'orbit',
      prompt_number: '6164',
      status: 'pending_approval',
      content: 'test',
      reported_commit_hash: 'd45cd3512',
      commit_verified_hash: 'a6c7b77a92',
    }],
  });
  assert.equal(item.commitDisplay.hash, 'a6c7b77a92');
  assert.equal(item.commitDisplay.provenance.hash, 'd45cd3512');
});

test('hash choice exists in one module and both clients consume commitDisplay', async () => {
  const [resolver, desktop, mobile] = await Promise.all([
    readFile(new URL('../src/prompt-commit-display.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFile(new URL('../orbit-mobile/src/components/mobile/PromptCommitDisplay.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(resolver, /Single source of truth/);
  assert.doesNotMatch(desktop, /commitVerifiedHash\s*\|\|\s*[^\n]*reportedCommitHash/);
  assert.match(desktop, /entry\?\.commitDisplay/);
  assert.match(mobile, /display\.label/);
});
