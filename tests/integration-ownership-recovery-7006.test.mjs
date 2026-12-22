import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { git } from './helpers/git.mjs';
import { scanCommitAttribution } from '../src/commit-attribution-reverification.js';
import { integrationOwnershipRecoveryCandidate } from '../src/reported-commit-verification.js';

test('ended-run ownership recovery requires an actual scoped implementation commit on its preserved branch', t => {
  mkdirSync(resolve('.orbit/tmp'), { recursive: true });
  const root = mkdtempSync(resolve('.orbit/tmp/integration-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(root, 'implementation.txt'), 'baseline\n');
  git(root, ['add', 'implementation.txt']);
  git(root, ['commit', '-qm', 'baseline']);
  const baseline = git(root, ['rev-parse', 'HEAD']).trim();
  git(root, ['checkout', '-qb', 'run/q1489']);
  writeFileSync(join(root, 'implementation.txt'), 'implemented\n');
  git(root, ['commit', '-qam', '[Book] Prompt #77a — scoped dependency work']);
  const commit = git(root, ['rev-parse', 'HEAD']).trim();
  const row = { id: 1489, project: 'book', prompt_number: '77a', status: 'failed',
    initial_head: baseline, run_commit_hash: commit, commit_verified_hash: commit,
    started_at: '2026-01-01T00:00:00Z',
    metadata: JSON.stringify({ worktreeRunOwnership: { queueRowId: 1489, runBranch: 'run/q1489', baselineCommit: baseline } }) };
  const scan = scanCommitAttribution({ projectRoot: root, row });
  assert.equal(integrationOwnershipRecoveryCandidate(row, scan)?.hash, commit);
  assert.equal(scan.candidates[0].published, false, 'recovery does not claim unpublished work has shipped');
  for (const status of ['running', 'pending_approval', 'cancelled']) {
    assert.equal(integrationOwnershipRecoveryCandidate({ ...row, status }, scan), null);
  }
  assert.equal(integrationOwnershipRecoveryCandidate({ ...row, commit_verified_hash: baseline }, scan), null);
  assert.equal(integrationOwnershipRecoveryCandidate(row, { ...scan, baseline: commit }), null);
  assert.equal(integrationOwnershipRecoveryCandidate(row, { ...scan, candidates: scan.candidates.map(c => ({ ...c, preservedRunBranch: 'run/q999' })) }), null);
  assert.equal(integrationOwnershipRecoveryCandidate(row, { ...scan, candidates: scan.candidates.map(c => ({ ...c, createdAfterLaunch: false })) }), null);
  assert.equal(integrationOwnershipRecoveryCandidate(row, { ...scan, candidates: scan.candidates.map(c => ({ ...c, changedFiles: ['COMPLETION_LOG.md'] })) }), null);
  git(root, ['branch', '-D', 'master']);
  git(root, ['branch', 'master', baseline]);
  git(root, ['checkout', '-q', 'master']);
  git(root, ['branch', '-D', 'run/q1489']);
  assert.equal(integrationOwnershipRecoveryCandidate(row, scanCommitAttribution({ projectRoot: root, row })), null);
});
