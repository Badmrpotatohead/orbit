// ============================================================================
// Orbit #8482 — rows orphaned by a server crash become reapable
// ----------------------------------------------------------------------------
// 2026-11-09: Orbit crashed and restarted as a new server instance. hereforit
// q13175 (#1496) and cadenze-api q13179 (#74) stayed running/accepted: both
// rows' brokerProcessOwner named the dead broker generation 265583659056737 on
// the dead server instance 3c6fa8c7…, their runner PIDs were dead, their leases
// had expired, and no broker_exit_json was ever written. brokerOwnsAttempt
// shielded them from every reaper, silently, until an operator Cancel at
// 19:05:18–22Z wrote them terminal (prompt_state_transitions 113090–113092,
// source direct-status-write). That Cancel mislabelled q13175 `superseded`.
//
// The fixtures below are those rows' preserved metadata. The dead PIDs are real
// processes this test spawns and reaps, so PID + start-identity verification
// runs for real rather than through a stub.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/broker-orphan-reaper-8482.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const src = name => new URL(`../src/${name}`, import.meta.url).href;

// Preserved from the live rows (queue.db, read-only, 2026-11-09).
const FIXTURES = {
  q13116: {
    project: 'orbit', promptNumber: '8440', runnerType: 'grok', queueRowId: 13116,
    launchAttemptId: '8f79f20e-b312-4e61-873e-2c52deca9d1a',
    brokerSessionId: 'a35d8012-93ff-4543-b3ca-9b373518d897', brokerGeneration: 187150568698746,
    runToken: 'run-2c33a53e-bb65-4cc5-81da-299bbc21d8b8', intentToken: 'ffabab3a-e028-452f-95f7-035e8184ef0c',
    leaseDeadline: '2026-11-03T20:59:25.514Z', commit: 'd33409a5377c4725a8e05ce7e6d46157aa85b07f',
  },
  q13177: {
    project: 'hereforit', promptNumber: '1498', runnerType: 'claude', queueRowId: 13177,
    launchAttemptId: 'f8c353da-5b2c-4b52-810a-54241c1d6523',
    brokerSessionId: '70f3a5d9-7e69-466d-acc7-c0158ba01904', brokerGeneration: 265583659056737,
    runToken: 'run-30da2c5e-5ff8-4c8d-836d-d48893604d7e', intentToken: 'db1b11ee-f1b8-45d7-82bd-5774d37f32ab',
    leaseDeadline: '2026-11-09T16:30:55.893Z', commit: 'd52245a160b6077ff77ffee3629973d6c473a2b5',
  },
  q13175: {
    project: 'hereforit', promptNumber: '1496', runnerType: 'claude',
    launchAttemptId: 'b1ccb33b-18a2-40ae-aaf0-c9a53e2cef8a',
    brokerSessionId: 'e6076312-01ca-45fb-a0a4-31c3e1b7c5b3',
    runToken: 'run-0144fa98-8172-4e17-87c4-0d91443008f8',
    intentToken: '74de030d-95af-488b-a43c-40cdd2b0ce1a',
    leaseDeadline: '2026-11-09T16:31:26.607Z',
    cancelTransition: { id: 113090, to_status: 'superseded', source: 'direct-status-write', evidenceSource: 'queue-route-concurrent-commit' },
  },
  q13179: {
    project: 'cadenze-api', promptNumber: '74', runnerType: 'claude',
    launchAttemptId: '5fe67f3f-f327-4747-811a-4187dcc341d7',
    brokerSessionId: '894f6a66-7b4f-42f0-b162-d97a96414bd7',
    runToken: 'run-6ef17f15-c1bc-432d-ae9a-d247cf71a615',
    intentToken: '93130914-d43c-492f-b46c-94cdd5bd7eb3',
    leaseDeadline: '2026-11-09T16:30:05.755Z',
    cancelTransition: { id: 113091, to_status: 'cancelled', source: 'direct-status-write', evidenceSource: 'operator-cancel' },
  },
};
const DEAD_GENERATION = 265583659056737;
const DEAD_INSTANCE = '3c6fa8c7-3c33-4c76-b2c0-2bdb9b563a3c';
const CURRENT_INSTANCE = 'current-instance-8482';

async function runFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `broker-orphan-8482-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const configDir = ${JSON.stringify(configDir)};
      const FIXTURES = ${JSON.stringify(FIXTURES)};
      const DEAD_GENERATION = ${DEAD_GENERATION};
      const DEAD_INSTANCE = ${JSON.stringify(DEAD_INSTANCE)};
      const CURRENT_INSTANCE = ${JSON.stringify(CURRENT_INSTANCE)};
      const { spawn } = await import('node:child_process');
      const { mkdirSync, writeFileSync, existsSync, readdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      const queue = await import(${JSON.stringify(src('queue.js'))});
      const reaper = await import(${JSON.stringify(src('broker-orphan-reaper.js'))});
      const delivery = await import(${JSON.stringify(src('broker-exit-delivery.js'))});
      const identity = await import(${JSON.stringify(src('process-identity-authority.js'))});
      const ownershipModule = await import(${JSON.stringify(src('verified-process-ownership.js'))});
      const launch = await import(${JSON.stringify(src('launch-attempt-settlement.js'))});
      const isolation = await import(${JSON.stringify(src('worktree-run-isolation.js'))});
      const scratch = await import(${JSON.stringify(src('pool-scratch-cleanup.js'))});
      await queue.initQueue();
      const db = queue.getDb();
      ownershipModule.ensureProcessOwnershipSchema(db);
      launch.ensureLaunchAttemptSchema(db);
      delivery.ensureBrokerExitSchema(db);
      isolation.ensureRunLifecycleSchema(db);

      // A real process that has exited: its PID and OS start identity are both
      // genuine, so verification proves death instead of trusting a stub.
      async function deadProcess() {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', windowsHide: true });
        await new Promise(resolve => child.once('spawn', resolve));
        let start = null;
        for (let attempt = 0; attempt < 5 && !start; attempt += 1) {
          start = await identity.processStartIdentityAsync(child.pid, { forceRefresh: true });
        }
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill();
        await exited;
        identity._resetProcessIdentityCacheForTests();
        return { pid: child.pid, identity: start };
      }

      function seedRunningRow(key, { runner, generation = FIXTURES[key].brokerGeneration || DEAD_GENERATION, serverInstanceId = DEAD_INSTANCE,
          leaseDeadline = FIXTURES[key].leaseDeadline, exitJson = null, worktreePath = null, slotId = null,
          queueRowId = FIXTURES[key].queueRowId || null, integratedCommit = null } = {}) {
        const f = FIXTURES[key];
        const inserted = queueRowId
          ? db.prepare("INSERT INTO prompts (id, project, content, status, prompt_number, launch_state, launch_attempt_id, owner_pid, owner_session_id, started_at) VALUES (?, ?, ?, 'running', ?, 'accepted', ?, ?, ?, '2026-11-09 14:31:19')")
            .run(queueRowId, f.project, 'fixture ' + key, f.promptNumber, f.launchAttemptId, runner.pid, f.project + '--' + key)
          : db.prepare("INSERT INTO prompts (project, content, status, prompt_number, launch_state, launch_attempt_id, owner_pid, owner_session_id, started_at) VALUES (?, ?, 'running', ?, 'accepted', ?, ?, ?, '2026-11-09 14:31:19')")
            .run(f.project, 'fixture ' + key, f.promptNumber, f.launchAttemptId, runner.pid, f.project + '--' + key);
        const id = Number(queueRowId || inserted.lastInsertRowid);
        const sessionId = f.project + '--' + key;
        db.prepare(\`UPDATE prompts SET owner_session_id = ? WHERE id = ?\`).run(sessionId, id);
        const grant = { queueRowId: Number(id), project: f.project, runToken: f.runToken, intentToken: f.intentToken,
          launchAttemptId: f.launchAttemptId, sessionId, runnerType: f.runnerType, pid: runner.pid,
          processStartIdentity: '', serverInstanceId, leaseDeadline, maxAttemptDeadline: leaseDeadline };
        const metadata = { brokerProcessOwner: { processOwner: 'broker', contract: 'durable-exit-v1',
          brokerSessionId: f.brokerSessionId, brokerGeneration: generation, grant } };
        db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
        if (integratedCommit) db.prepare(\`UPDATE prompts SET run_commit_hash = ?, commit_verified_hash = ?, reported_commit_hash = ?,
          integrated_commit_hash = ?, integration_method = 'commits_already_reachable' WHERE id = ?\`)
          .run(integratedCommit, integratedCommit, key === 'q13177' ? null : integratedCommit, integratedCommit, id);
        db.prepare(\`INSERT INTO runner_process_ownership (queue_row_id, project, pid, run_token, intent_token, launch_attempt_id,
          session_id, runner_type, process_start_identity, server_instance_id, lease_deadline, max_attempt_deadline, ownership_state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified')\`)
          .run(id, f.project, runner.pid, f.runToken, f.intentToken, f.launchAttemptId, sessionId, f.runnerType,
            runner.identity, serverInstanceId, leaseDeadline, leaseDeadline);
        const now = new Date().toISOString();
        db.prepare(\`INSERT INTO prompt_launch_attempts (queue_row_id, launch_attempt_id, state, owner_boot_id, claimed_at,
          last_transition_at, authority_state, broker_session_id, broker_generation, runner_pid,
          exit_delivery_contract, broker_exit_json, owner_pid)
          VALUES (?, ?, 'claimed', 'boot-fixture', ?, ?, 'RUNNING_REGISTERED', ?, ?, ?, 'durable-exit-v1', ?, ?)\`)
          .run(id, f.launchAttemptId, now, now, f.brokerSessionId, generation, runner.pid, exitJson, runner.pid);
        db.prepare("UPDATE prompt_launch_attempts SET state = 'settling' WHERE queue_row_id = ?").run(id);
        db.prepare("UPDATE prompt_launch_attempts SET state = 'launch_succeeded', outcome_recorded_at = ?, row_application_state = 'applied' WHERE queue_row_id = ?").run(now, id);
        if (worktreePath) {
          const ownership = { slug: f.project, queueRowId: Number(id), runToken: f.runToken, launchAttemptId: f.launchAttemptId,
            worktreePath, slotId, baselineCommit: 'a'.repeat(40), runBranch: 'run/' + key };
          db.prepare(\`INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, owner_pid, created_at, updated_at)
            VALUES (?, ?, 'running', ?, ?, ?, ?)\`).run(id, f.project, JSON.stringify(ownership), runner.pid, now, now);
          if (slotId != null) {
            db.prepare(\`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, owner_queue_row_id,
              owner_run_token, owner_pid, created_at, updated_at) VALUES (?, ?, ?, 'owned', ?, ?, ?, ?, ?)\`)
              .run(f.project, slotId, worktreePath, id, f.runToken, runner.pid, now, now);
          }
        }
        return Number(id);
      }
      const logs = [];
      const log = line => logs.push(String(line));
      const baseOptions = (extra = {}) => ({
        currentServerInstanceId: CURRENT_INSTANCE,
        liveBrokerGenerations: [],
        readGenerations: () => extra.generationRecords || [],
        terminalize: (id, details) => queue.recoverStalledRunningPrompt(id, details),
        log,
        ...extra,
      });
      ${script}
      await new Promise(resolve => process.stdout.write('', resolve));
      process.exit(0);
    `], {
      cwd: process.cwd(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 180_000,
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } catch (error) {
    throw new Error(`fixture failed: ${String(error?.stderr || error?.message || error).slice(-3000)}`);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

test('startup sweep reaps a dead-generation row: synthesized exit, failed (never superseded), slot freed, work preserved, one log line', async () => {
  const result = await runFixture(`
    const runner = await deadProcess();
    const broker = await deadProcess();
    const worktreePath = join(configDir, 'pool', 'slot-2');
    mkdirSync(join(worktreePath, '.orbit', 'tmp'), { recursive: true });
    for (let i = 0; i < 5; i += 1) writeFileSync(join(worktreePath, '.orbit', 'tmp', 'partial-' + i + '.txt'), 'agent work ' + i);
    writeFileSync(join(worktreePath, 'uncommitted.js'), 'export const work = true;');
    const id = seedRunningRow('q13175', { runner, worktreePath, slotId: 2 });
    const before = db.prepare('SELECT status, launch_state FROM prompts WHERE id = ?').get(id);
    const shieldedBefore = delivery.brokerOwnsAttempt(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id));
    const outcome = await reaper.reapBrokerOrphans(db, baseOptions({
      source: 'startup-broker-orphan-reaper',
      generationRecords: [{ generation: DEAD_GENERATION, helperPid: broker.pid, kind: 'agent-pty-broker' }],
    }));
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ?').get(id);
    const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(id);
    const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ?').get(id);
    const transitions = db.prepare('SELECT to_status, reason, source FROM prompt_state_transitions WHERE queue_row_id = ? ORDER BY id').all(id);
    const obtainability = isolation.dependencyPoolSlotObtainability(db, 'hereforit', { slotLimit: 2 });
    // The normal terminal cleanup entry must not return or remove the preserved worktree.
    const cleanup = await isolation.cleanupRunWorktree({ db, projectRoot: configDir, queueRowId: id,
      runGit: async () => { throw new Error('cleanup must not run git on a preserved worktree'); } });
    process.stdout.write(JSON.stringify({
      before, shieldedBefore, runner, outcome: { reaped: outcome.reaped.length, shielded: outcome.shielded.length },
      row: { status: row.status, verdict: row.verdict, launch_state: row.launch_state, terminal_reason: row.terminal_reason },
      shieldedAfter: delivery.brokerOwnsAttempt(row),
      metadata: JSON.parse(row.metadata),
      attempt: { authority_state: attempt.authority_state, broker_exit_json: JSON.parse(attempt.broker_exit_json || 'null'),
        broker_exit_settled: attempt.broker_exit_settled, confirmed: attempt.broker_exit_settlement_confirmed },
      pendingExits: delivery.pendingBrokerExits(db).length,
      lifecycle: { state: lifecycle.state, cleanup_error: lifecycle.cleanup_error },
      slot: { state: slot.state, owner: slot.owner_queue_row_id },
      terminalOwned: obtainability.terminalOwned,
      transitions,
      cleanup,
      files: readdirSync(join(worktreePath, '.orbit', 'tmp')).length,
      uncommitted: existsSync(join(worktreePath, 'uncommitted.js')),
      logs,
    }));
  `);

  assert.equal(result.before.status, 'running');
  assert.equal(result.shieldedBefore, true, 'fixture must reproduce the shield');
  assert.ok(result.runner.identity, 'the dead runner must carry a real OS start identity');
  assert.equal(result.outcome.reaped, 1);
  // Terminal, and never shipped-looking: no commit exists for this row.
  assert.equal(result.row.status, 'failed');
  assert.equal(result.row.verdict, 'failed');
  assert.ok(!['superseded', 'completed', 'shipped', 'complete'].includes(result.row.status));
  assert.equal(JSON.parse(result.row.terminal_reason).state, 'ORPHANED_BY_SERVER_CRASH');
  assert.equal(result.shieldedAfter, false);
  assert.equal(result.metadata.failureReason, 'orphaned-by-server-crash');
  assert.equal(result.metadata.brokerOrphanReap.deadBrokerGeneration, DEAD_GENERATION);
  assert.equal(result.metadata.brokerOrphanReap.deadRunnerPid, result.runner.pid);
  assert.equal(result.metadata.brokerOrphanReap.preservedWorktreePath.endsWith('slot-2'), true);
  // The owed exit receipt, settled through the ordinary ledger path.
  assert.equal(result.attempt.authority_state, 'TERMINAL_FAILED');
  assert.equal(result.attempt.broker_exit_json.reason, 'broker-generation-dead');
  assert.equal(result.attempt.broker_exit_json.deadBrokerGeneration, DEAD_GENERATION);
  assert.equal(result.attempt.broker_exit_json.deadRunnerPid, result.runner.pid);
  assert.equal(result.attempt.broker_exit_json.observedInstance, CURRENT_INSTANCE);
  assert.ok(result.attempt.broker_exit_json.decidedAt);
  assert.equal(result.attempt.broker_exit_settled, 1);
  assert.equal(result.pendingExits, 0, 'no synthetic exit may be left for startup replay');
  // Preserved in place, never handed back to the pool.
  assert.equal(result.lifecycle.state, 'cleanup-pending');
  assert.match(result.lifecycle.cleanup_error, /^RECOVERY_REQUIRED: preserved-after-crash/);
  assert.equal(result.slot.state, 'preserved-after-crash');
  assert.deepEqual(result.terminalOwned, []);
  assert.equal(result.cleanup.ok, false);
  assert.equal(result.cleanup.reason, 'preserved-after-crash');
  assert.equal(result.files, 5);
  assert.equal(result.uncommitted, true);
  // The last recorded transition is the reaper's failed write, not a superseded label.
  // (The live Cancel wrote 113090 as `superseded`; this path never can.)
  const last = result.transitions.at(-1);
  assert.equal(last.to_status, 'failed');
  assert.equal(JSON.parse(last.reason).state, 'ORPHANED_BY_SERVER_CRASH');
  assert.ok(result.transitions.every(transition => transition.to_status !== 'superseded'));
  // Exactly one info line naming row, prompt, generation and PID.
  const reapedLines = result.logs.filter(line => line.startsWith('[broker-orphan] reaped '));
  assert.equal(reapedLines.length, 1);
  assert.match(reapedLines[0], new RegExp(`#1496 status=failed .*deadGeneration=${DEAD_GENERATION} deadPid=${result.runner.pid}`));
});

test('a row whose broker generation belongs to the current server instance stays shielded, with one info line because its runner is dead', async () => {
  const result = await runFixture(`
    const runner = await deadProcess();
    const id = seedRunningRow('q13179', { runner, serverInstanceId: CURRENT_INSTANCE });
    const outcome = await reaper.reapBrokerOrphans(db, baseOptions());
    const again = await reaper.reapBrokerOrphans(db, baseOptions());
    const row = db.prepare('SELECT status FROM prompts WHERE id = ?').get(id);
    process.stdout.write(JSON.stringify({ outcome: { reaped: outcome.reaped.length, failed: outcome.shielded[0]?.failed },
      again: again.reaped.length, row, logs }));
  `);
  assert.equal(result.outcome.reaped, 0);
  assert.equal(result.row.status, 'running');
  assert.deepEqual(result.outcome.failed, ['brokerGenerationDead']);
  const info = result.logs.filter(line => line.includes('level=info') && line.includes('shielded by broker exit authority'));
  assert.equal(info.length, 1, 'one info line per row and unchanged reason, not one per sweep');
  assert.match(info[0], /#74 .*brokerGenerationDead=owner-is-current-server-instance/);
});

test('a dead runner under a live broker generation is not reaped by this path', async () => {
  const result = await runFixture(`
    const runner = await deadProcess();
    const id = seedRunningRow('q13179', { runner });
    const outcome = await reaper.reapBrokerOrphans(db, baseOptions({ liveBrokerGenerations: [DEAD_GENERATION] }));
    // And a live helper PID in the registry is never inferred to be a dead broker.
    const live = await reaper.reapBrokerOrphans(db, baseOptions({
      generationRecords: [{ generation: DEAD_GENERATION, helperPid: process.pid }] }));
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const attempt = db.prepare('SELECT broker_exit_json, authority_state FROM prompt_launch_attempts WHERE queue_row_id = ?').get(id);
    process.stdout.write(JSON.stringify({ reaped: outcome.reaped.length + live.reaped.length,
      failed: outcome.shielded[0]?.failed, liveFailed: live.shielded[0]?.failed,
      liveDetail: live.shielded[0]?.conditions?.brokerGenerationDead?.detail,
      runnerDead: outcome.shielded[0]?.conditions?.runnerDead?.ok,
      status: row.status, shielded: delivery.brokerOwnsAttempt(row), attempt }));
  `);
  assert.equal(result.reaped, 0);
  assert.equal(result.runnerDead, true);
  assert.deepEqual(result.failed, ['brokerGenerationDead']);
  assert.deepEqual(result.liveFailed, ['brokerGenerationDead']);
  assert.match(result.liveDetail, /^broker-helper-/);
  assert.equal(result.status, 'running');
  assert.equal(result.shielded, true);
  assert.equal(result.attempt.broker_exit_json, null);
  assert.equal(result.attempt.authority_state, 'RUNNING_REGISTERED');
});

test('an unexpired lease or a delivered exit keeps the shield', async () => {
  const result = await runFixture(`
    const runner = await deadProcess();
    const future = new Date(Date.now() + 3600_000).toISOString();
    const leased = seedRunningRow('q13179', { runner, leaseDeadline: future });
    const leaseOutcome = await reaper.reapBrokerOrphans(db, baseOptions({ rowIds: [leased] }));
    const delivered = seedRunningRow('q13175', { runner, exitJson: JSON.stringify({ eventId: 'real-exit', contract: 'durable-exit-v1' }) });
    const exitOutcome = await reaper.reapBrokerOrphans(db, baseOptions({ rowIds: [delivered] }));
    process.stdout.write(JSON.stringify({ reaped: leaseOutcome.reaped.length + exitOutcome.reaped.length,
      failed: leaseOutcome.shielded[0]?.failed, exitFailed: exitOutcome.shielded[0]?.failed,
      status: db.prepare('SELECT status FROM prompts WHERE id = ?').get(leased).status,
      deliveredStatus: db.prepare('SELECT status FROM prompts WHERE id = ?').get(delivered).status }));
  `);
  assert.equal(result.reaped, 0);
  assert.deepEqual(result.failed, ['leaseExpired']);
  assert.deepEqual(result.exitFailed, ['exitRecoverable']);
  assert.equal(result.status, 'running');
  assert.equal(result.deliveredStatus, 'running');
});

test('#8493 replays q13116 and q13177: accepted exits settle and integrated commits win as shipped', async () => {
  const result = await runFixture(`
    const rows = [];
    for (const key of ['q13116', 'q13177']) {
      const runner = await deadProcess();
      const holder = await deadProcess();
      const f = FIXTURES[key];
      const id = seedRunningRow(key, { runner, queueRowId: f.queueRowId,
        generation: f.brokerGeneration, integratedCommit: f.commit });
      const grant = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id).metadata).brokerProcessOwner.grant;
      const event = {
        eventId: 'broker-exit:' + f.brokerGeneration + ':' + f.brokerSessionId,
        contract: 'durable-exit-v1', sessionId: f.brokerSessionId, brokerGeneration: f.brokerGeneration,
        grant, exitCode: 1, signal: null,
        description: { brokerPid: 999999, processTree: { holderPid: holder.pid, holderIdentity: holder.identity,
          queueRowId: id, sessionId: f.project + '--' + key, runKey: f.project + ':' + id + ':' + f.project + '--' + key,
          jobId: key, mode: 'ok', owned: true, platform: process.platform } },
      };
      const accepted = delivery.acceptBrokerExit(db, event);
      if (!accepted.accepted) throw new Error('fixture broker exit was not durably accepted: ' + accepted.reason);
      rows.push({ id, key, commit: f.commit });
    }
    let failureCalls = 0;
    const outcome = await reaper.reapBrokerOrphans(db, baseOptions({
      source: 'startup-broker-orphan-reaper',
      terminalize: () => { failureCalls += 1; throw new Error('integrated rows must not enter failure settlement'); },
      settleIntegrated: async (id, { landing }) => {
        db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped', commit_verified_hash = ?, integrated_commit_hash = ? WHERE id = ?")
          .run(landing.implementationCommit, landing.integrationCommit, id);
        return { rejected: false };
      },
    }));
    const replayed = rows.map(expected => {
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(expected.id);
      const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ?').get(expected.id);
      return { id: expected.id, expectedCommit: expected.commit, status: row.status, verdict: row.verdict,
        commit: row.commit_verified_hash, integrated: row.integrated_commit_hash,
        failureReason: JSON.parse(row.metadata).failureReason || null,
        exitSettled: attempt.broker_exit_settled, exitConfirmed: attempt.broker_exit_settlement_confirmed,
        death: JSON.parse(attempt.broker_exit_generation_death_json || 'null') };
    });
    process.stdout.write(JSON.stringify({ reaped: outcome.reaped.length, shielded: outcome.shielded.length,
      failureCalls, replayed, logs }));
  `);
  assert.equal(result.reaped, 2);
  assert.equal(result.shielded, 0);
  assert.equal(result.failureCalls, 0);
  assert.deepEqual(result.replayed.map(row => row.id), [13116, 13177]);
  for (const row of result.replayed) {
    assert.equal(row.status, 'completed');
    assert.equal(row.verdict, 'shipped');
    assert.equal(row.commit, row.expectedCommit);
    assert.equal(row.integrated, row.expectedCommit);
    assert.equal(row.failureReason, null);
    assert.equal(row.exitSettled, 1);
    assert.equal(row.exitConfirmed, 1);
    assert.equal(row.death.replayedDeliveredExit, true);
  }
  assert.equal(result.logs.some(line => /No work was integrated/i.test(line)), false);
});

test('pool-scratch refuses a slot bound to a running row and a slot marked preserved-after-crash, before any Git step', async () => {
  const result = await runFixture(`
    const runner = await deadProcess();
    const runningPath = join(configDir, 'pool', 'slot-1');
    const preservedPath = join(configDir, 'pool', 'slot-3');
    for (const path of [runningPath, preservedPath]) {
      mkdirSync(join(path, '.orbit', 'tmp'), { recursive: true });
      writeFileSync(join(path, '.orbit', 'tmp', 'scratch.txt'), 'keep me');
    }
    const id = seedRunningRow('q13175', { runner, worktreePath: runningPath, slotId: 1 });
    writeFileSync(join(runningPath, '.orbit-pool-owner.json'), JSON.stringify({ slotId: 1, queueRowId: id,
      runToken: FIXTURES.q13175.runToken, launchAttemptId: FIXTURES.q13175.launchAttemptId, ownerPid: runner.pid }));
    const now = new Date().toISOString();
    db.prepare(\`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
      VALUES ('hereforit', 3, ?, 'preserved-after-crash', ?, ?)\`).run(preservedPath, now, now);
    const attempts = [];
    for (const [slotId, worktreePath] of [[1, runningPath], [3, preservedPath]]) {
      let gitCalls = 0;
      let error = null;
      try {
        await scratch.cleanupPoolScratchAsync({ db, slotId, projectRoot: configDir, worktreePath, log,
          runGit: async () => { gitCalls += 1; return { ok: true, stdout: '' }; },
          runTask: async () => { throw new Error('scan must not run'); } });
      } catch (caught) { error = caught.message; }
      attempts.push({ slotId, gitCalls, error, kept: existsSync(join(worktreePath, '.orbit', 'tmp', 'scratch.txt')) });
    }
    // Once the row is terminal the same marker is no longer held by this guard.
    db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
    const terminalHold = scratch.scratchHoldReason(db, { slotId: 1, worktreePath: runningPath,
      marker: { queueRowId: id, launchAttemptId: FIXTURES.q13175.launchAttemptId },
      row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) });
    process.stdout.write(JSON.stringify({ attempts, terminalHold, logs }));
  `);
  for (const attempt of result.attempts) {
    assert.equal(attempt.gitCalls, 0, `slot ${attempt.slotId} must stop before Git`);
    assert.equal(attempt.kept, true);
    assert.match(attempt.error, /Keeping slot/);
  }
  assert.match(result.attempts[0].error, /still reads running/);
  assert.match(result.attempts[1].error, /preserved after a crash/);
  assert.equal(result.terminalHold, null);
  assert.equal(result.logs.filter(line => line.startsWith('[pool-scratch] skipped')).length, 2);
});

test('reset-stranded eligibility: an orphaned row is reaped, a healthy running broker row is refused', async () => {
  const result = await runFixture(`
    const deadRunner = await deadProcess();
    const orphan = seedRunningRow('q13175', { runner: deadRunner });
    // Healthy: a live runner (this very process) under the current instance.
    const healthy = seedRunningRow('q13179', { runner: { pid: process.pid, identity: await identity.processStartIdentityAsync(process.pid) },
      serverInstanceId: CURRENT_INSTANCE, leaseDeadline: new Date(Date.now() + 3600_000).toISOString() });
    const orphanReset = await reaper.reapBrokerOrphans(db, baseOptions({ rowIds: [orphan], source: 'operator-reset-stranded' }));
    const healthyReset = await reaper.reapBrokerOrphans(db, baseOptions({ rowIds: [healthy], source: 'operator-reset-stranded' }));
    const requeued = queue.retrySameRowNoWork(orphan, { reason: 'fixture reset-stranded',
      metadata: db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(orphan).metadata });
    process.stdout.write(JSON.stringify({
      orphan: orphanReset.reaped.length, orphanStatusAfterRequeue: db.prepare('SELECT status FROM prompts WHERE id = ?').get(orphan).status,
      requeued: requeued.ok, healthy: healthyReset.reaped.length,
      healthyFailed: healthyReset.shielded[0]?.failed, healthyStatus: db.prepare('SELECT status FROM prompts WHERE id = ?').get(healthy).status,
    }));
  `);
  assert.equal(result.orphan, 1);
  assert.equal(result.requeued, true);
  assert.equal(result.orphanStatusAfterRequeue, 'pending');
  assert.equal(result.healthy, 0);
  assert.equal(result.healthyStatus, 'running');
  assert.ok(result.healthyFailed.includes('brokerGenerationDead'));
  assert.ok(result.healthyFailed.includes('runnerDead'));
  assert.ok(result.healthyFailed.includes('leaseExpired'));
});

test('server wiring: startup reap before createApp, stall sweep reap, reset-stranded keeps its typed confirmation', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const startup = server.indexOf("source: 'startup-broker-orphan-reaper'");
  const createAppCall = server.indexOf('appConfig.startupRunnerReconciliation = _startupPidRegistryReconciliation;');
  assert.ok(startup > 0 && createAppCall > startup, 'startup reap must run before createApp starts the queue');
  assert.match(server, /released \+= await _reapBrokerOrphanRows\(`stall-sweep:\$\{source\}`\);/);
  assert.match(server, /_startupBrokerAdoption\.sessions \|\| \[\]\)\.filter\(session => !session\.exitResult\)/);
  const route = server.slice(server.indexOf("app.post('/api/queue/:id/reset-stranded'"));
  const confirmation = route.indexOf('_operatorConfirmation(req, expected)');
  const reap = route.indexOf('reapBrokerOrphans(getDb()');
  assert.ok(confirmation > 0 && reap > confirmation, 'orphan reset stays behind the typed confirmation');
  assert.match(route.slice(0, 4000), /code: 'broker-attempt-not-orphaned'/);
  for (const site of ["source: 'stall-sweep'", "source: 'zombie-sweep'", "source: 'ghost-detection'"]) {
    assert.ok(server.includes(`logBrokerShield({ row`) && server.includes(site), `shield skip at ${site} must log`);
  }
});
