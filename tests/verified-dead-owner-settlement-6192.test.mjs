import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  applicableQueueRecoveryActions,
  queueRecoveryRefusal,
} from '../src/operator-action-coverage.js';
import {
  inspectVerifiedDeadOwnerRunBranch,
  landVerifiedDeadOwnerRunBranch,
} from '../src/run-branch-reconciler.js';
import {
  classifyStalledRunLiveness,
  planStalledRunDetectorOwnership,
} from '../src/stalled-run-detector-ownership.js';
import { TERMINALISH_SETTLEMENT_STATUSES } from '../src/worktree-isolation-contracts.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { ensureRunLifecycleSchema, getRunLifecycle } from '../src/worktree-run-isolation.js';
import {
  runSettlementJanitor,
  settleVerifiedDeadOwnerRows,
} from '../src/worktree-recovery-spine.js';
import { recordRunBranchReconcilerLanding } from '../src/worktree-run-integration.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=.disabled-hooks', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
      MEMTRACE_PRECOMMIT: 'off',
    },
  }).trim().toLowerCase();
}

function fixture(t, { queueRowId = 582, conflict = false, sharedClean = false } = {}) {
  const repo = mkdtempSync(join(scratchRoot, `verified-dead-owner-${queueRowId}-`));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'test@orbit.local']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'shared.txt'), sharedClean ? 'first\nsecond\nthird\nfourth\nfifth\n' : 'base\n');
  git(repo, ['add', '--', 'shared.txt']);
  git(repo, ['commit', '-qm', 'base']);
  const baseline = git(repo, ['rev-parse', 'head']);

  git(repo, ['switch', '-qc', `run/q${queueRowId}`]);
  if (conflict) writeFileSync(join(repo, 'shared.txt'), 'run version\n');
  else if (sharedClean) writeFileSync(join(repo, 'shared.txt'), 'run first\nsecond\nthird\nfourth\nfifth\n');
  else writeFileSync(join(repo, 'run-work.txt'), 'verified work\n');
  git(repo, ['add', '-A', '--']);
  git(repo, ['commit', '-qm', `[Orbit] Prompt #6192 — verified run work`]);
  const runCommit = git(repo, ['rev-parse', 'head']);

  git(repo, ['switch', '-q', 'master']);
  if (conflict) writeFileSync(join(repo, 'shared.txt'), 'canonical version\n');
  else if (sharedClean) writeFileSync(join(repo, 'shared.txt'), 'first\nsecond\nthird\nfourth\ncanonical fifth\n');
  else writeFileSync(join(repo, 'canonical.txt'), 'newer canonical work\n');
  git(repo, ['add', '-A', '--']);
  git(repo, ['commit', '-qm', 'advance canonical']);
  const canonicalBefore = git(repo, ['rev-parse', 'head']);

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, content TEXT, metadata TEXT,
    status TEXT, verdict TEXT, terminal_reason TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, run_commit_hash TEXT,
    integrated_commit_hash TEXT, owner_pid INTEGER, owner_process_started_at TEXT
  )`);
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, content, metadata, status, reported_commit_hash, commit_verified_hash,
     run_commit_hash, owner_pid, owner_process_started_at)
    VALUES (?, 'fixture', '6192', 'verified dead owner fixture', '{}', 'running', ?, ?, ?, 35220, '35220:1234')`)
    .run(queueRowId, runCommit, runCommit, runCommit);
  ensureRunLifecycleSchema(db);
  const ownership = {
    queueRowId,
    runToken: `run-token-${queueRowId}`,
    canonicalRef: 'refs/heads/master',
    baselineCommit: baseline,
    runBranch: `run/q${queueRowId}`,
    worktreePath: join(repo, '.orbit', 'tmp', `run-q${queueRowId}`),
  };
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (?, 'fixture', 'running', ?, 35220, '35220:1234', 'fixture', 'fixture')`)
    .run(queueRowId, JSON.stringify(ownership));
  return {
    repo,
    db,
    queueRowId,
    runCommit,
    baseline,
    canonicalBefore,
    project: { path: repo, canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' },
    row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(queueRowId),
  };
}

function deadTerminalOwnership(row) {
  const pid = 35220;
  const sessionId = `fixture--q${row.id}`;
  const entry = {
    queueRowId: row.id,
    project: row.project,
    sessionId,
    launchAttemptId: 'attempt-row-582',
    pid,
    startTime: 20_000,
    exitCode: null,
    _normalExitCoordinatorStarted: true,
    _child: { pid },
  };
  const ownedRow = {
    ...row,
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: pid,
    owner_session_id: sessionId,
    launch_attempt_id: 'attempt-row-582',
    state_entered_at: 20_100,
    metadata: JSON.stringify({ launchAcceptedAt: new Date(20_100).toISOString() }),
  };
  const ownership = planStalledRunDetectorOwnership({
    row: ownedRow,
    entry,
    activeEntry: entry,
    processRows: [{
      id: 17,
      queue_row_id: row.id,
      project: row.project,
      session_id: sessionId,
      pid,
      os_start_identity: `${pid}:1234`,
      started_at_ms: 20_000,
      exited_at: null,
      exit_code: null,
      exit_signal: null,
    }],
    sessionId,
  });
  return { ownership, liveness: classifyStalledRunLiveness({ ownership, processComparison: { verdict: 'ended', reason: 'pid-absent' } }) };
}

test('row 582 replay: a dead terminal owner with matching verified Git evidence lands through the reconciler', (t) => {
  const f = fixture(t);
  const { ownership, liveness } = deadTerminalOwnership(f.row);
  assert.equal(ownership.ok, true);
  assert.equal(ownership.terminalOwnerPrecedence, true);
  assert.equal(liveness.verdict, 'dead');

  const result = landVerifiedDeadOwnerRunBranch({
    projectSlug: 'fixture', project: f.project, db: f.db, row: f.row, ownerProcessGone: true,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.landed, true);
  assert.equal(result.implementationCommit, f.runCommit);
  assert.notEqual(result.integrationCommit, f.canonicalBefore);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.runCommit, 'master']), '');
  assert.equal(git(f.repo, ['rev-list', '--parents', '-n', '1', 'master']).split(/\s+/).length, 3, 'landing is a no-ff merge');
  assert.equal(existsSync(join(f.repo, 'COMPLETION_LOG.md')), false, 'automatic landing leaves projection to Orbit');

  f.db.prepare(`UPDATE prompts
    SET status = 'completed', verdict = 'shipped',
        reported_commit_hash = substr(reported_commit_hash, 1, 10),
        commit_verified_hash = substr(commit_verified_hash, 1, 10)
    WHERE id = ?`).run(f.queueRowId);
  f.db.prepare("UPDATE worktree_run_lifecycle SET state = 'cleaned' WHERE queue_row_id = ?").run(f.queueRowId);
  const recorded = recordRunBranchReconcilerLanding({
    db: f.db,
    projectRoot: f.repo,
    queueRowId: f.queueRowId,
    implementationCommit: result.implementationCommit,
    integrationCommit: result.integrationCommit,
    canonicalTipBeforeIntegration: result.canonicalTipBeforeIntegration,
  });
  assert.equal(recorded.ok, true, recorded.reason);
  const persisted = f.db.prepare(`SELECT status, reported_commit_hash, commit_verified_hash,
    run_commit_hash, integrated_commit_hash, integration_method FROM prompts WHERE id = ?`).get(f.queueRowId);
  assert.equal(persisted.status, 'completed');
  assert.equal(persisted.reported_commit_hash, f.runCommit.slice(0, 10), 'original reported identity is preserved');
  assert.equal(persisted.commit_verified_hash, f.runCommit.slice(0, 10), 'original verified identity is preserved');
  assert.equal(persisted.run_commit_hash, f.runCommit);
  assert.equal(persisted.integrated_commit_hash, result.integrationCommit);
  assert.equal(persisted.integration_method, 'merge');
  assert.equal(getRunLifecycle(f.db, f.queueRowId).state, 'cleaned', 'recovery never regresses proven cleanup state');
});

test('settlement janitor automatically exits an already-stranded EVIDENCE_INCOMPLETE row', async (t) => {
  const f = fixture(t, { queueRowId: 585 });
  f.db.prepare("UPDATE prompts SET status = 'evidence_incomplete', verdict = 'evidence_incomplete' WHERE id = ?")
    .run(f.queueRowId);

  const result = await runSettlementJanitor({
    db: f.db,
    projectRootsBySlug: { fixture: f.repo },
    projectsBySlug: { fixture: f.project },
    worktreeConfigsBySlug: { fixture: {} },
    checkCompletedIntegrationReachability: false,
    verifyOwner: async ({ pid }) => {
      assert.equal(pid, 35220);
      return PROCESS_IDENTITY_RESULTS.DEAD;
    },
    completeEndedRun: (id, request) => {
      assert.equal(request.landing.implementationCommit, f.runCommit);
      f.db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped', terminal_reason = ? WHERE id = ?")
        .run(JSON.stringify({ state: 'SHIPPED', evidence: { source: request.source } }), Number(id));
      return { changed: true };
    },
  });

  assert.deepEqual(result.verifiedDeadOwnerSettlements.map(item => item.queueRowId), [f.queueRowId]);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.runCommit, 'master']), '');
  const row = f.db.prepare(`SELECT status, verdict, run_commit_hash, integrated_commit_hash, integration_method
    FROM prompts WHERE id = ?`).get(f.queueRowId);
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
  assert.equal(row.run_commit_hash, f.runCommit);
  assert.match(row.integrated_commit_hash, /^[0-9a-f]{40}$/);
  assert.equal(row.integration_method, 'merge');
});

test('missing verification, hash disagreement, unknown owner death, and conflicts all preserve canonical', async (t) => {
  const clean = fixture(t, { queueRowId: 583 });
  for (const [name, row, ownerProcessGone, reason] of [
    ['no verified commit', { ...clean.row, commit_verified_hash: null }, true, 'verified-commit-missing'],
    ['hash mismatch', { ...clean.row, reported_commit_hash: 'f'.repeat(40) }, true, 'reported-verified-hash-mismatch'],
    ['owner uncertainty', clean.row, false, 'owner-process-death-unproven'],
  ]) {
    const result = inspectVerifiedDeadOwnerRunBranch({ projectSlug: 'fixture', project: clean.project, db: clean.db, row, ownerProcessGone });
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, reason, name);
    assert.equal(git(clean.repo, ['rev-parse', 'master']), clean.canonicalBefore, name);
  }
  const preserveOptions = {
    db: clean.db,
    projectRootsBySlug: { fixture: clean.repo },
    projectsBySlug: { fixture: clean.project },
    onlyQueueRowId: clean.queueRowId,
    completeEndedRun: () => assert.fail('a conservative case must not settle a verdict'),
  };
  clean.db.prepare("UPDATE prompts SET status = 'evidence_incomplete', commit_verified_hash = NULL WHERE id = ?").run(clean.queueRowId);
  assert.equal((await settleVerifiedDeadOwnerRows({
    ...preserveOptions,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
  })).settled.length, 0, 'missing verified commit');
  clean.db.prepare('UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ? WHERE id = ?')
    .run('f'.repeat(40), clean.runCommit, clean.queueRowId);
  assert.equal((await settleVerifiedDeadOwnerRows({
    ...preserveOptions,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
  })).settled.length, 0, 'hash mismatch');
  clean.db.prepare('UPDATE prompts SET reported_commit_hash = ? WHERE id = ?').run(clean.runCommit, clean.queueRowId);
  assert.equal((await settleVerifiedDeadOwnerRows({
    ...preserveOptions,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.UNKNOWN,
  })).settled.length, 0, 'owner uncertainty');
  assert.equal(git(clean.repo, ['rev-parse', 'master']), clean.canonicalBefore);

  const conflicted = fixture(t, { queueRowId: 584, conflict: true });
  const conflict = landVerifiedDeadOwnerRunBranch({
    projectSlug: 'fixture', project: conflicted.project, db: conflicted.db, row: conflicted.row, ownerProcessGone: true,
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.reason, /conflict|overlap/);
  assert.equal(git(conflicted.repo, ['rev-parse', 'master']), conflicted.canonicalBefore);
  conflicted.db.prepare("UPDATE prompts SET status = 'evidence_incomplete' WHERE id = ?").run(conflicted.queueRowId);
  const automaticConflict = await settleVerifiedDeadOwnerRows({
    db: conflicted.db,
    projectRootsBySlug: { fixture: conflicted.repo },
    projectsBySlug: { fixture: conflicted.project },
    onlyQueueRowId: conflicted.queueRowId,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    completeEndedRun: () => assert.fail('a conflicted branch must not settle a verdict'),
    log: () => {},
  });
  assert.equal(automaticConflict.settled.length, 0);
  assert.match(automaticConflict.preserved[0]?.reason || '', /conflict|overlap/);
  assert.equal(git(conflicted.repo, ['rev-parse', 'master']), conflicted.canonicalBefore);
});

test('every terminal-ish row with a verified commit has an accepted recovery action', () => {
  const commit = 'a'.repeat(40);
  for (const status of TERMINALISH_SETTLEMENT_STATUSES) {
    const actions = applicableQueueRecoveryActions({
      id: 582,
      status,
      reported_commit_hash: commit,
      commit_verified_hash: commit,
      run_commit_hash: commit,
      integrated_commit_hash: null,
    }, {
      blockedIntegration: status === 'finalizing_blocked',
      hasVerifiedOwnership: true,
      hasRunBranch: true,
    });
    assert.ok(actions.length > 0, `${status} must have a recovery action`);
  }
  assert.ok(applicableQueueRecoveryActions({
    id: 582,
    status: 'evidence_incomplete',
    commit_verified_hash: commit,
  }).includes('reverify-settle'));
});

test('every recovery-route refusal points to another action or explicit escalation', () => {
  const commit = 'b'.repeat(40);
  const row = {
    id: 582,
    status: 'evidence_incomplete',
    reported_commit_hash: commit,
    commit_verified_hash: commit,
    run_commit_hash: commit,
  };
  for (const route of ['integrate', 'retry-integration', 'reverify-settle', 'reset-stranded']) {
    const refusal = queueRecoveryRefusal({
      route,
      row,
      context: { hasVerifiedOwnership: true, hasRunBranch: true },
      reason: 'Fixture refusal.',
    });
    assert.equal(Boolean(refusal.nextAction) || refusal.operatorEscalation === true, true, route);
    assert.match(refusal.error, /Use \/api\/|operator escalation is required/i, route);
  }

  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const autoStart = server.indexOf('async function _settleDeadOwnerFromVerifiedRunBranch');
  const autoEnd = server.indexOf('async function _releaseStalledRunningRow', autoStart);
  const autoPath = server.slice(autoStart, autoEnd);
  // #7185 moved this landing into the Git executor worker; the route now names
  // the reviewed worker task instead of calling the reconciler directly. The
  // invariant this pins is unchanged: settlement lands through the reconciler,
  // never through _isoIntegrateRun.
  assert.match(autoPath, /landVerifiedDeadOwnerRunBranch|'land-verified-dead-owner-run-branch'/);
  assert.match(autoPath, /_isoRecordRunBranchReconcilerLanding/);
  assert.doesNotMatch(autoPath, /_isoIntegrateRun/);
  const reverifyStart = server.indexOf("app.post('/api/queue/:id/reverify-settle'");
  const reverifyEnd = server.indexOf("app.post('/api/queue/:id/reset-stranded'", reverifyStart);
  const reverifyPath = server.slice(reverifyStart, reverifyEnd);
  assert.match(reverifyPath, /_settleVerifiedDeadOwnerRows/);
  assert.doesNotMatch(reverifyPath, /_isoIntegrateRun/);
});

// #7012 — q1497/#613 was rejected for shared context filenames although Git
// could merge both exact commits without a conflict. Retain owner/hash guards.
test('verified dead-owner recovery merges disjoint edits in the same file', t => {
  const f = fixture(t, { queueRowId: 7012, sharedClean: true });
  const inspection = inspectVerifiedDeadOwnerRunBranch({ projectSlug: 'fixture', project: f.project, db: f.db, row: f.row, ownerProcessGone: true });
  assert.equal(inspection.ok, true, inspection.reason);
  assert.deepEqual(inspection.item.overlapFiles, ['shared.txt']);
  const landed = landVerifiedDeadOwnerRunBranch({ projectSlug: 'fixture', project: f.project, db: f.db, row: f.row, inspection });
  assert.equal(landed.ok, true, landed.error);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.runCommit, 'master']), '');
  assert.match(git(f.repo, ['show', 'master:shared.txt']), /run first[\s\S]*canonical fifth/);
});
