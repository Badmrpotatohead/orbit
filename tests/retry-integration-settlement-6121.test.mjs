import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { COMPLETION_VERDICT_SOURCES } from '../src/completion-verdict-authority.js';
import {
  ensureIntegrationTransactionSchema,
  recordIntegrationPushAndSettle,
} from '../src/worktree-run-integration.js';
import { VERDICT_SOURCE_PRECEDENCE } from '../src/queue.js';
import {
  integratedRecoverySettlement,
  queueRecoveryRefusal,
} from '../src/operator-action-coverage.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function retryIntegrationBody() {
  const start = serverSource.indexOf("app.post('/api/queue/:id/retry-integration'");
  const end = serverSource.indexOf("app.post('/api/queue/:id/abandon-integration'", start);
  assert.ok(start >= 0 && end > start, 'retry-integration route must exist');
  return serverSource.slice(start, end);
}

function integrationFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    integration_push_state TEXT, push_confirmed_at TEXT
  )`);
  ensureIntegrationTransactionSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (6121, 'imagestudio', 'finalizing_blocked', '{}')").run();
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip, integrated_commit_hash, state, created_at, updated_at)
    VALUES (6121, 'imagestudio', 'refs/heads/main', 'run/q6121', 'aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'row_recorded', 'fixture', 'fixture')`).run();
  return db;
}

test('retry-integration uses declared integration evidence to settle a completed already-reachable transaction', () => {
  const body = retryIntegrationBody();
  assert.match(body, /\['integrated', 'already-done'\]\.includes\(outcome\.state\)/);
  assert.match(body, /COMPLETION_VERDICT_SOURCES\.INTEGRATION_EVIDENCE/);
  assert.match(body, /_isoRecordIntegrationPushAndSettle\(/);
  assert.match(body, /integratedRecoverySettlement\(/);
  assert.match(body, /status: queueGetById\(id\)\?\.status \|\| verdict/);
  assert.doesNotMatch(body, /nextAction:\s*'retry-integration'/);
  assert.doesNotMatch(body, /operator-retry-integration/);
  assert.equal(COMPLETION_VERDICT_SOURCES.INTEGRATION_EVIDENCE, 'integration_evidence');
});

test('q694 loop terminates as Partial when retry proves the work already integrated', () => {
  const row694 = {
    id: 694,
    status: 'finalizing_blocked',
    report_status: 'Partial',
    commit_verified_hash: '3c4b0984'.padEnd(40, '0'),
    run_commit_hash: '3c4b0984'.padEnd(40, '0'),
  };
  const firstRefusal = queueRecoveryRefusal({
    route: 'reverify-settle',
    row: row694,
    context: { blockedIntegration: true, hasRunBranch: true, hasVerifiedOwnership: true },
    reason: 'The entity no longer matches the safe repair conditions.',
  });
  assert.equal(firstRefusal.nextAction, 'retry-integration');
  const retryRefusal = queueRecoveryRefusal({
    route: 'retry-integration',
    row: row694,
    context: { blockedIntegration: true, hasRunBranch: true, hasVerifiedOwnership: true },
    reason: 'Integration did not land.',
  });
  assert.equal(retryRefusal.nextAction, null);
  assert.equal(retryRefusal.operatorEscalation, true);

  const settlement = integratedRecoverySettlement(
    row694,
    { state: 'already-done', citedCommit: '1b543b4'.padEnd(40, '0') },
  );
  assert.equal(settlement.verdict, 'partial');
  assert.equal(settlement.terminalReason.state, 'COMMITTED_NEEDS_REPAIR');
  assert.equal(settlement.terminalReason.evidence.integrationState, 'already-done');
  assert.equal(settlement.terminalReason.evidence.integratedCanonical, true);
});

test('integrated work terminates without an integration retry loop when publication is pending', () => {
  const settlement = integratedRecoverySettlement(
    { report_status: 'Shipped' },
    { state: 'already-done', citedCommit: 'a'.repeat(40) },
    null,
    { publicationConfirmed: false },
  );
  assert.equal(settlement.verdict, 'integrated_not_published');
  assert.equal(settlement.terminalReason.state, 'INTEGRATED_NOT_PUBLISHED');
});

test('integration settlement preserves a persisted Partial verdict without legacy report_status', () => {
  const settlement = integratedRecoverySettlement(
    { status: 'finalizing_blocked', verdict: 'partial' },
    { state: 'already-done', citedCommit: 'c'.repeat(40) },
  );
  assert.equal(settlement.verdict, 'partial');
  assert.equal(settlement.terminalReason.state, 'COMMITTED_NEEDS_REPAIR');
});

test('recovery refusal redirects cannot cycle back to an attempted action', () => {
  const commit = 'b'.repeat(40);
  const row = {
    id: 694,
    status: 'finalizing_blocked',
    reported_commit_hash: commit,
    commit_verified_hash: commit,
    run_commit_hash: commit,
  };
  for (const start of ['reverify-settle', 'integrate', 'retry-integration', 'reset-stranded']) {
    const seen = new Set();
    let route = start;
    while (route) {
      assert.equal(seen.has(route), false, `recovery redirect cycle at ${route}`);
      seen.add(route);
      route = queueRecoveryRefusal({
        route,
        row,
        context: { blockedIntegration: true, hasRunBranch: true, hasVerifiedOwnership: true },
        reason: 'fixture refusal',
      }).nextAction;
    }
  }
});

test('a failed verdict settlement rolls back retry push state atomically', () => {
  const db = integrationFixture();
  try {
    assert.throws(() => recordIntegrationPushAndSettle({
      db, projectRoot: 'fixture-root', queueRowId: 6121, pushed: true, pushRequired: true,
      runGit: (_projectRoot, args) => {
        if (args[0] === 'rev-parse') return { ok: true, stdout: 'c'.repeat(40), stderr: '' };
        if (args[0] === 'merge-base') return { ok: true, stdout: '', stderr: '' };
        throw new Error(`unexpected git command: ${args.join(' ')}`);
      },
      settle: () => { throw new Error('Invalid completion verdict source: fixture'); },
    }), /Invalid completion verdict source/);
    const row = db.prepare('SELECT integration_push_state, push_confirmed_at FROM prompts WHERE id = 6121').get();
    const tx = db.prepare('SELECT state, completed_at FROM run_integration_transactions WHERE queue_row_id = 6121').get();
    assert.equal(row.integration_push_state, null);
    assert.equal(row.push_confirmed_at, null);
    assert.equal(tx.state, 'row_recorded');
    assert.equal(tx.completed_at, null);
  } finally {
    db.close();
  }
});

test('queueSetVerdict source literals are all declared queue authority members', () => {
  const literalSources = [...serverSource.matchAll(/queueSetVerdict\([\s\S]{0,160}?\bsource:\s*'([^']+)'/g)]
    .map(([, source]) => source);
  assert.deepEqual(
    literalSources.filter(source => !VERDICT_SOURCE_PRECEDENCE.includes(source)),
    [],
    `undeclared queueSetVerdict sources: ${literalSources.join(', ')}`,
  );
  assert.doesNotMatch(serverSource, /operator-(?:retry|abandon)-integration|isolated-integration-retry/);
});
