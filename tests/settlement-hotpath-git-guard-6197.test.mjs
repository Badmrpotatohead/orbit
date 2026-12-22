import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { ensureRunLifecycleSchema } from '../src/worktree-run-isolation.js';
import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import { runSettlementJanitor } from '../src/worktree-recovery-spine.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('startup and queue polling never run synchronous verified-owner branch landing', () => {
  const pollStart = serverSource.indexOf('async function _pollOutsideBootContext()');
  const pollEnd = serverSource.indexOf('const queueRunnerWatchdogInterval', pollStart);
  const maintenanceStart = serverSource.indexOf('const _runSettlementMaintenance = async');
  const maintenanceEnd = serverSource.indexOf('// Phase 2 startup repair', maintenanceStart);

  assert.ok(pollStart >= 0 && pollEnd > pollStart, 'queue-poll block must exist');
  assert.ok(maintenanceStart >= 0 && maintenanceEnd > maintenanceStart, 'deferred maintenance block must exist');
  assert.doesNotMatch(serverSource.slice(pollStart, pollEnd), /_runSettlementJanitor\(/);
  assert.match(serverSource.slice(maintenanceStart, maintenanceEnd), /settleVerifiedDeadOwners:\s*false/);

  const operatorRoute = serverSource.indexOf("app.post('/api/queue/:id/reverify-settle'");
  const operatorCall = serverSource.indexOf('await _settleVerifiedDeadOwnerRows({', operatorRoute);
  assert.ok(operatorRoute >= 0 && operatorCall > operatorRoute, 'row-scoped operator repair must remain available');
});

test('latency-sensitive settlement defers terminal filesystem cleanup without Git', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      prompt_number TEXT, content TEXT, terminal_reason TEXT, owner_pid INTEGER
    )`);
    ensureRunLifecycleSchema(db);
    ensureIntegrationTransactionSchema(db);
    db.prepare(`INSERT INTO prompts (id, project, status, metadata)
      VALUES (6198, 'orbit', 'completed', '{}')`).run();
    db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
      VALUES (6198, 'orbit', 'running', ?, NULL, NULL, 'fixture', 'fixture')`)
      .run(JSON.stringify({ queueRowId: 6198, runBranch: 'run/q6198', worktreePath: 'C:/repos/orbit/.worktrees/run-q6198' }));
    let gitCalls = 0;

    const result = await runSettlementJanitor({
      db,
      projectRootsBySlug: { orbit: 'C:/repos/orbit' },
      worktreeConfigsBySlug: { orbit: {} },
      checkCompletedIntegrationReachability: false,
      cleanupTerminalLifecycles: false,
      settleVerifiedDeadOwners: false,
      runGit: async () => {
        gitCalls += 1;
        throw new Error('terminal cleanup escaped the post-ready sweeper');
      },
    });

    assert.equal(gitCalls, 0);
    assert.deepEqual(result.deferred, [6198]);
    assert.equal(db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 6198').get().state, 'cleanup-pending');
  } finally {
    db.close();
  }
});

test('repeated latency-sensitive settlement never probes a terminal Git candidate', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
      prompt_number TEXT, content TEXT, terminal_reason TEXT, owner_pid INTEGER,
      reported_commit_hash TEXT, commit_verified_hash TEXT, integrated_commit_hash TEXT
    )`);
    ensureRunLifecycleSchema(db);
    ensureIntegrationTransactionSchema(db);
    const commit = 'a'.repeat(40);
    db.prepare(`INSERT INTO prompts
      (id, project, status, verdict, metadata, prompt_number, content, terminal_reason,
       owner_pid, reported_commit_hash, commit_verified_hash, integrated_commit_hash)
      VALUES (6197, 'orbit', 'evidence_incomplete', 'evidence_incomplete', '{}', '6197',
              'terminal candidate', '{}', 999999, ?, ?, NULL)`)
      .run(commit, commit);
    db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
      VALUES (6197, 'orbit', 'running', ?, 999999, 'dead-owner', 'fixture', 'fixture')`)
      .run(JSON.stringify({ queueRowId: 6197, runBranch: 'run/q6197' }));

    let ownerChecks = 0;
    for (let attempt = 0; attempt < 64; attempt += 1) {
      await runSettlementJanitor({
        db,
        projectRootsBySlug: { orbit: 'C:/repos/orbit' },
        projectsBySlug: { orbit: { path: 'C:/repos/orbit' } },
        worktreeConfigsBySlug: { orbit: {} },
        checkCompletedIntegrationReachability: false,
        settleVerifiedDeadOwners: false,
        verifyOwner: async () => { ownerChecks += 1; return 'dead'; },
        setVerdict: () => assert.fail('latency-sensitive settlement must not land or settle the candidate'),
      });
    }

    assert.equal(ownerChecks, 0);
    const row = db.prepare('SELECT status, verdict, integrated_commit_hash FROM prompts WHERE id = 6197').get();
    assert.deepEqual({ ...row }, {
      status: 'evidence_incomplete',
      verdict: 'evidence_incomplete',
      integrated_commit_hash: null,
    });
  } finally {
    db.close();
  }
});
