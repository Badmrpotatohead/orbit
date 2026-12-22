import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { QUEUE_ROW_STATUSES } from '../src/queue-all-row-schema.js';
import { ensureIntegrationTransactionSchema, INTEGRATION_TRANSACTION_STATES } from '../src/worktree-run-integration.js';
import {
  auditNonDestructiveLifecycleExits,
  auditOperatorStateCoverage,
  ROW_LIFECYCLE_EXIT_TRANSITIONS,
} from '../src/operator-action-coverage.js';
import { discardSalvageRef, landRunBranch, reconcileRunBranches } from '../src/run-branch-reconciler.js';
import { runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(root, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    throw error;
  }
}

function commitFile(root, branch, path, content, message) {
  git(root, ['switch', '-C', branch]);
  writeFileSync(join(root, path), content);
  git(root, ['add', '--', path]);
  git(root, ['commit', '-qm', message]);
  return git(root, ['rev-parse', 'HEAD']).toLowerCase();
}

test('persisted row, slot, and integration vocabularies all have an action or named self-clearing authority', () => {
  const terminalHistoryOnly = new Set([
    'completed', 'failed', 'evidence_conflict', 'failed_setup', 'launch_failed', 'guard_dead',
    'cancelled', 'superseded', 'replaced', 'cleared_error', 'orphaned', 'canceled-by-parent',
  ]);
  const rowStates = QUEUE_ROW_STATUSES.filter(state => !terminalHistoryOnly.has(state));
  const slotStates = ['provisioning', 'preparing', 'native_verifying', 'native_verified', 'available', 'owned', 'cleanup-pending', 'rebuilding', 'unavailable'];
  const audit = auditOperatorStateCoverage({ rowStates, slotStates, transactionStates: INTEGRATION_TRANSACTION_STATES });
  assert.deepEqual(audit.gaps, [], JSON.stringify(audit.gaps));
  assert.equal(audit.ok, true);
});

test('every declared row lifecycle state has a reachable non-destructive terminal exit', () => {
  const audit = auditNonDestructiveLifecycleExits({ states: QUEUE_ROW_STATUSES });
  assert.equal(audit.ok, true, audit.message);
  assert.deepEqual(audit.gaps, []);
  const blocked = audit.entries.find(entry => entry.state === 'finalizing_blocked');
  assert.deepEqual(blocked.path, [
    { action: 'retry-integration', from: 'finalizing_blocked', to: 'partial' },
  ]);
  assert.equal(blocked.path.some(edge => edge.action === 'reset-stranded'), false);
  assert.equal(
    ROW_LIFECYCLE_EXIT_TRANSITIONS.finalizing_blocked.find(edge => edge.action === 'reset-stranded')?.destructive,
    true,
  );
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.ok(server.includes("app.post('/api/queue/:id/reset-stranded'"));
  assert.ok(server.includes('RESET q${id} TO PENDING'));
});

test('lifecycle exit gate fails loudly when a new state has no non-destructive exit', () => {
  const audit = auditNonDestructiveLifecycleExits({
    states: [...QUEUE_ROW_STATUSES, 'fixture_no_exit'],
  });
  assert.equal(audit.ok, false);
  assert.deepEqual(audit.gaps.map(gap => gap.state), ['fixture_no_exit']);
  assert.equal(audit.message, 'Lifecycle states without a non-destructive terminal exit: fixture_no_exit');
});

test('reset-stranded still resets a genuinely empty abandoned row', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL,
      error TEXT, stderr TEXT, terminal_reason TEXT, updated_at TEXT,
      started_at TEXT, created_at TEXT, owner_pid INTEGER, launch_state TEXT,
      commit_verified_hash TEXT, reported_commit_hash TEXT, run_commit_hash TEXT,
      integrated_commit_hash TEXT
    );
    INSERT INTO prompts
      (id, project, status, updated_at, started_at, created_at, launch_state)
    VALUES
      (4, 'orbit', 'running', '2000-01-01T00:00:00.000Z',
       '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 'running');
  `);
  ensureIntegrationTransactionSchema(db);
  try {
    const result = await runMechanicalStallOperatorAction({
      db,
      verifyOwner: async () => 'dead',
      operatorAction: {
        type: 'abandoned-no-work-row',
        project: 'orbit',
        queueRowId: 4,
        actor: 'fixture-operator',
        confirmedEntity: 'RESET q4 TO PENDING',
      },
    });
    assert.equal(result.repaired?.healType, 'abandoned-no-work-row');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 4').get().status, 'pending');
  } finally {
    db.close();
  }
});

test('salvage surface inventory reports paths/base/age, stale landing is guarded, fresh landing and confirmed discard preserve exact scope', (t) => {
  const root = mkdtempSync(join(scratchRoot, 'operator-salvage-6117-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-qm', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']).toLowerCase();

  const staleTip = commitFile(root, 'salvage-build', 'stale.txt', 'parked\n', 'stale salvage');
  git(root, ['update-ref', 'refs/salvage/stale-fixture', staleTip]);
  git(root, ['switch', 'master']);
  writeFileSync(join(root, 'canonical.txt'), 'new canonical\n');
  git(root, ['add', '--', 'canonical.txt']);
  git(root, ['commit', '-qm', 'advance canonical']);
  const canonical = git(root, ['rev-parse', 'HEAD']).toLowerCase();

  const project = { path: root, canonicalBranch: 'master', completion_log: 'COMPLETION_LOG.md' };
  const staleReport = reconcileRunBranches({ projectSlug: 'fixture', project });
  const stale = staleReport.salvageRefs.find(item => item.ref === 'refs/salvage/stale-fixture');
  assert.ok(stale);
  assert.equal(stale.baseCommit, base);
  assert.equal(stale.canonicalTip, canonical);
  assert.equal(stale.staleBase, true);
  assert.equal(stale.paths.includes('stale.txt'), true);
  assert.equal(Number.isFinite(stale.ageMs), true);
  assert.throws(() => landRunBranch({ projectSlug: 'fixture', project, branch: 'salvage/stale-fixture' }), error => error.code === 'STALE_BASE');

  const discarded = discardSalvageRef({ projectSlug: 'fixture', project, ref: stale.ref });
  assert.equal(discarded.discardedTip, staleTip);
  assert.equal(git(root, ['rev-parse', '--verify', stale.ref], { allowFailure: true }), null);

  const freshTip = commitFile(root, 'fresh-build', 'fresh.txt', 'land me\n', 'fresh salvage');
  git(root, ['update-ref', 'refs/salvage/fresh-fixture', freshTip]);
  git(root, ['switch', 'master']);
  const freshReport = reconcileRunBranches({ projectSlug: 'fixture', project });
  const fresh = freshReport.salvageRefs.find(item => item.ref === 'refs/salvage/fresh-fixture');
  assert.equal(fresh.baseCommit, canonical);
  assert.equal(fresh.staleBase, false);
  const landed = landRunBranch({ projectSlug: 'fixture', project, branch: 'salvage/fresh-fixture' });
  assert.equal(landed.landed, true);
  git(root, ['reset', '--hard', 'master']);
  assert.equal(readFileSync(join(root, 'fresh.txt'), 'utf8'), 'land me\n');
  assert.equal(git(root, ['rev-parse', '--verify', fresh.ref]), freshTip, 'landing preserves the source ref');
});

test('desktop operator surfaces wire every repair and require entity-naming confirmation', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const queueRoutes = readFileSync(resolve('src/routes/queue.js'), 'utf8');
  for (const route of [
    '/api/projects/:slug/pool-slots/:slotId/release',
    '/api/integration-transactions/:id/retire',
    '/api/queue/:id/reverify-settle',
    '/api/queue/:id/reset-stranded',
    '/api/queue/:id/resolve-superseded',
    '/api/projects/:slug/salvage-refs/discard',
  ]) assert.ok(server.includes(route), route);
  for (const phrase of ['RELEASE ${slug}/slot-${slotId} q${rowId}', 'RETIRE transaction-${id} q${rowId}', 'RESET q${id} TO PENDING', 'DISCARD ${ref}', 'LAND ${exactRef}']) {
    assert.ok(server.includes(phrase), phrase);
  }
  for (const control of ['Re-verify & settle', 'Reset stranded', 'Superseded by…', 'Repoint', 'Operator recovery', 'Parked salvage refs', 'Release slot', 'Retire transaction', 'Inspect', 'Land salvage ref', 'Discard salvage ref']) {
    assert.ok(dashboard.includes(control), control);
  }
  assert.match(server, /runMechanicalStallOperatorAction/);
  assert.match(server, /\[operator-repair\] action=/);
  assert.match(server, /\[salvage-ref\] DISCARDED/);
  assert.match(server, /\[run-reconcile\] LANDED/);
  assert.match(server, /\[outcome-resolution\]/);
  assert.match(queueRoutes, /\[operator-repair\] action=repoint-dependency/);
  assert.match(dashboard, /input\.value\.trim\(\) !== phrase/);
  assert.match(dashboard, /project setting skipLiveVisualVerification|skipLiveVisualVerification|pdQueueOpenOperatorResources/);
});
