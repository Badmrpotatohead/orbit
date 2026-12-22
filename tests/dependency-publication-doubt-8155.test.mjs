import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { decideDependencyLaunch, resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { sweepWaitingDependencyRows } from '../src/waiting-dependency-sweep.js';

function publicationDoubtRow({ confirmedAt = null } = {}) {
  const commit = 'a'.repeat(40);
  return {
    id: 5621,
    project: 'orbit',
    prompt_number: '5621',
    status: 'failed',
    verdict: 'failed',
    report_status: 'Failed',
    integrated_commit_hash: commit,
    push_confirmed_at: confirmedAt,
    terminal_reason: JSON.stringify({
      state: 'INTEGRATED_NOT_PUBLISHED',
      evidence: {
        integrationCommit: commit,
        verificationFailed: true,
        canonicalVerdict: {
          terminalState: 'INTEGRATED_NOT_PUBLISHED',
          commitEvidence: { hash: commit },
        },
      },
    }),
  };
}

test('derived publication doubt stays re-checkable until the recorded remote proof releases its dependent', () => {
  const pending = resolveDependencySatisfaction({ dependency: '5621', queueRows: [publicationDoubtRow()] });
  assert.equal(pending.satisfied, false);
  assert.equal(pending.resolvedState, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(pending.reason, 'publication-doubt-awaiting-remote-confirmation');

  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT,
    pre_approved INTEGER, depends_on TEXT, metadata TEXT, error TEXT,
    created_at TEXT, next_recheck_at TEXT
  )`);
  db.prepare(`INSERT INTO prompts VALUES (1, 'orbit', '8155', 'waiting', 1, '5621', '{}', NULL, 'fixture', NULL)`).run();
  const swept = sweepWaitingDependencyRows({
    db,
    project: 'orbit',
    resolveApproval: () => ({ approved: true, authority: 'approved' }),
    resolveDependencies: (_entry, options) => ({
      ...decideDependencyLaunch([pending], options), deps: ['5621'], evaluations: [pending],
    }),
    refreshWaiting: () => true,
    blockFailedDependency: () => assert.fail('derived publication doubt must not become a manual-review block'),
    release: () => assert.fail('unconfirmed publication must not release'),
    requireApproval: () => assert.fail('unconfirmed publication must not request approval'),
    markStuck: () => assert.fail('unconfirmed publication must not be marked stuck'),
  });
  assert.deepEqual(swept.refreshed, [1]);
  assert.deepEqual(swept.blocked, []);

  const published = resolveDependencySatisfaction({
    dependency: '5621',
    queueRows: [publicationDoubtRow({ confirmedAt: '2026-10-10T00:00:00.000Z' })],
  });
  assert.deepEqual(published, {
    dependency: '5621', satisfied: true, resolvedState: 'PUBLISHED',
    reason: 'remote-publication-confirmed', commit: 'a'.repeat(40), queueRowId: 5621,
  });
  db.close();
});
