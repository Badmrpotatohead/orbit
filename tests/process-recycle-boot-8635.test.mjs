// ============================================================================
// Orbit #8635 — after a reboot a reused process number is not a live agent
// ----------------------------------------------------------------------------
// 2026-11-30: StudioAnchor Marketing q13350 (#74) lost its agent in a computer
// restart. Its recorded PID 47840 was later handed to chrome.exe (created after
// the reboot) and every liveness path and the broker-orphan lease shield kept
// treating the number as the run. These tests use a REAL live unrelated process
// as the stand-in for chrome.exe.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/process-recycle-boot-8635.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  RECORD_VS_CREATION_SLACK_MS,
  processCreatedAfterRecord,
  recordPredatesBoot,
  systemBootTimeMs,
} from '../src/process-recycle-evidence.js';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from '../src/process-identity-authority.js';

const execFileAsync = promisify(execFile);
const src = name => new URL(`../src/${name}`, import.meta.url).href;

test('a process created after the record naming its pid is a reused number', () => {
  const recorded = Date.parse('2026-11-30T11:24:00Z');
  assert.equal(processCreatedAfterRecord('2026-11-30T11:45:00Z', recorded), true);
  assert.equal(processCreatedAfterRecord(recorded + 5_000, recorded), false, 'spawn jitter is not reuse');
  assert.equal(processCreatedAfterRecord(recorded + RECORD_VS_CREATION_SLACK_MS + 1, recorded), true);
  assert.equal(processCreatedAfterRecord(null, recorded), false, 'no creation time proves nothing');
  assert.equal(processCreatedAfterRecord('2026-11-30T11:45:00Z', null), false, 'no record proves nothing');
});

test('a record written before the current boot predates it; a later one does not', () => {
  const bootMs = Date.parse('2026-11-30T11:28:00Z');
  assert.equal(recordPredatesBoot('2026-11-30 11:24:00', { bootMs }), true);
  assert.equal(recordPredatesBoot('2026-11-30 11:30:00', { bootMs }), false);
  assert.equal(recordPredatesBoot('2026-11-30 11:24:00', { bootMs: null }), false, 'unknown boot proves nothing');
  const boot = systemBootTimeMs({ nowMs: 1_000_000, uptimeSeconds: 100 });
  assert.equal(boot, 900_000);
});

test('verifyProcessIdentity reads a pid created after the run record as reused, and only probes with signal 0', async () => {
  const signals = [];
  const killImpl = (pid, signal) => { signals.push([pid, signal]); };
  const inspectImpl = async () => ({ ok: true, startedAt: '2026-11-30T11:45:00.000Z' });
  const reused = await verifyProcessIdentity({
    pid: 47840, recordedAt: Date.parse('2026-11-30T11:24:00Z'), killImpl, inspectImpl,
  });
  assert.equal(reused, PROCESS_IDENTITY_RESULTS.PID_REUSED);
  // Without a record time nothing proves the number is foreign.
  const unproven = await verifyProcessIdentity({ pid: 47840, killImpl, inspectImpl });
  assert.equal(unproven, PROCESS_IDENTITY_RESULTS.UNKNOWN);
  assert.ok(signals.length >= 2 && signals.every(([, signal]) => signal === 0),
    'identity verification must never send a real signal');
});

async function runFixture(script) {
  const configDir = join(process.cwd(), '.orbit', 'tmp', `recycle-8635-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(configDir, { recursive: true });
  try {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const configDir = ${JSON.stringify(configDir)};
      const { spawn } = await import('node:child_process');
      const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
      const { join } = await import('node:path');
      const queue = await import(${JSON.stringify(src('queue.js'))});
      const reaper = await import(${JSON.stringify(src('broker-orphan-reaper.js'))});
      const delivery = await import(${JSON.stringify(src('broker-exit-delivery.js'))});
      const identity = await import(${JSON.stringify(src('process-identity-authority.js'))});
      const ownershipModule = await import(${JSON.stringify(src('verified-process-ownership.js'))});
      const launch = await import(${JSON.stringify(src('launch-attempt-settlement.js'))});
      const isolation = await import(${JSON.stringify(src('worktree-run-isolation.js'))});
      await queue.initQueue();
      const db = queue.getDb();
      ownershipModule.ensureProcessOwnershipSchema(db);
      launch.ensureLaunchAttemptSchema(db);
      delivery.ensureBrokerExitSchema(db);
      isolation.ensureRunLifecycleSchema(db);

      const GENERATION = 265583659056737;
      const DEAD_INSTANCE = 'dead-instance-8635';
      const CURRENT_INSTANCE = 'current-instance-8635';
      const FAR_FUTURE = '2099-01-01T00:00:00.000Z';

      // The stand-in for chrome.exe: a live process unrelated to the run.
      const stranger = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', windowsHide: true });
      await new Promise(resolve => stranger.once('spawn', resolve));
      const alive = () => { try { process.kill(stranger.pid, 0); return true; } catch { return false; } };

      function seedRow({ createdAt, worktreePath }) {
        const project = 'studioanchor-marketing';
        const launchAttemptId = 'attempt-8635-' + createdAt.replace(/\\W/g, '');
        const sessionId = project + '--q13350';
        const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, launch_state, launch_attempt_id, owner_pid, owner_session_id, started_at) VALUES (?, 'fixture', 'running', '74', 'accepted', ?, ?, ?, '2026-11-30 11:20:00')")
          .run(project, launchAttemptId, stranger.pid, sessionId).lastInsertRowid);
        const grant = { queueRowId: id, project, runToken: 'run-8635', intentToken: 'intent-8635', launchAttemptId, sessionId,
          runnerType: 'claude', pid: stranger.pid, processStartIdentity: '', serverInstanceId: DEAD_INSTANCE,
          leaseDeadline: FAR_FUTURE, maxAttemptDeadline: FAR_FUTURE };
        db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({ brokerProcessOwner: {
          processOwner: 'broker', contract: 'durable-exit-v1', brokerSessionId: 'broker-session-8635',
          brokerGeneration: GENERATION, grant } }), id);
        db.prepare(\`INSERT INTO runner_process_ownership (queue_row_id, project, pid, run_token, intent_token, launch_attempt_id,
          session_id, runner_type, process_start_identity, server_instance_id, lease_deadline, max_attempt_deadline, ownership_state, created_at)
          VALUES (?, ?, ?, 'run-8635', 'intent-8635', ?, ?, 'claude', '', ?, ?, ?, 'verified', ?)\`)
          .run(id, project, stranger.pid, launchAttemptId, sessionId, DEAD_INSTANCE, FAR_FUTURE, FAR_FUTURE, createdAt);
        const now = new Date().toISOString();
        db.prepare(\`INSERT INTO prompt_launch_attempts (queue_row_id, launch_attempt_id, state, owner_boot_id, claimed_at,
          last_transition_at, authority_state, broker_session_id, broker_generation, runner_pid, exit_delivery_contract, owner_pid)
          VALUES (?, ?, 'claimed', 'boot-fixture', ?, ?, 'RUNNING_REGISTERED', 'broker-session-8635', ?, ?, 'durable-exit-v1', ?)\`)
          .run(id, launchAttemptId, now, now, GENERATION, stranger.pid, stranger.pid);
        db.prepare("UPDATE prompt_launch_attempts SET state = 'settling' WHERE queue_row_id = ?").run(id);
        db.prepare("UPDATE prompt_launch_attempts SET state = 'launch_succeeded', outcome_recorded_at = ?, row_application_state = 'applied' WHERE queue_row_id = ?").run(now, id);
        if (worktreePath) {
          const ownership = { slug: project, queueRowId: id, runToken: 'run-8635', launchAttemptId, worktreePath,
            slotId: null, baselineCommit: 'a'.repeat(40), runBranch: 'run/q13350' };
          db.prepare(\`INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, owner_pid, created_at, updated_at)
            VALUES (?, ?, 'running', ?, ?, ?, ?)\`).run(id, project, JSON.stringify(ownership), stranger.pid, now, now);
        }
        return id;
      }

      const signals = [];
      const spyVerify = args => identity.verifyProcessIdentity({ ...args,
        killImpl: (pid, signal) => { signals.push([pid, signal]); return process.kill(pid, signal); } });
      const options = bootMs => ({
        currentServerInstanceId: CURRENT_INSTANCE, liveBrokerGenerations: [], readGenerations: () => [],
        terminalize: (rowId, details) => queue.recoverStalledRunningPrompt(rowId, details),
        verify: spyVerify, bootMs, log: () => {},
      });
      try {
        ${script}
      } finally {
        stranger.kill();
      }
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

test('a pre-boot run whose pid now belongs to another program is interrupted by restart, keeps its worktree and files, and the stranger is untouched', async () => {
  const result = await runFixture(`
    const worktreePath = join(configDir, 'pool', 'slot-1');
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, 'uncommitted.js'), 'export const work = true;');
    // Written long before the (simulated) boot; the lease deadline is still far in the future.
    const id = seedRow({ createdAt: '2020-01-01 00:00:00', worktreePath });
    const shieldedBefore = delivery.brokerOwnsAttempt(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id));
    const outcome = await reaper.reapBrokerOrphans(db, options(Date.parse('2020-01-02T00:00:00Z')));
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const lifecycle = db.prepare('SELECT state, cleanup_error FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(id);
    process.stdout.write(JSON.stringify({
      shieldedBefore, reaped: outcome.reaped.length, status: row.status,
      terminal: JSON.parse(row.terminal_reason || '{}'), metadata: JSON.parse(row.metadata),
      lifecycle, strangerAlive: alive(), signals,
      uncommitted: existsSync(join(worktreePath, 'uncommitted.js')),
    }));
  `);
  assert.equal(result.shieldedBefore, true, 'fixture must reproduce the broker shield');
  // (2) the lease from before the boot no longer shields the row.
  assert.equal(result.reaped, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.metadata.brokerOrphanReap.conditions.leaseExpired.predatesBoot, true);
  assert.equal(result.metadata.brokerOrphanReap.interruptedByRestart, true);
  // (1) the recycled number reads as gone: the run's record predates the process.
  assert.equal(result.metadata.brokerOrphanReap.conditions.runnerDead.status, 'pid_reused');
  assert.match(result.terminal.note || result.terminal.reason || JSON.stringify(result.terminal), /./);
  // (3) worktree and uncommitted files are kept, never cleaned.
  assert.equal(result.lifecycle.state, 'cleanup-pending');
  assert.match(result.lifecycle.cleanup_error, /^RECOVERY_REQUIRED: preserved-after-crash/);
  assert.equal(result.uncommitted, true);
  // (4) no kill or input reached the unrelated process: only signal 0 probes.
  assert.equal(result.strangerAlive, true, 'the unrelated process must still be running');
  assert.ok(result.signals.length > 0);
  assert.ok(result.signals.every(([, signal]) => signal === 0), `only existence probes allowed: ${JSON.stringify(result.signals)}`);
});

test('a run recorded after the current boot with a live pid keeps its shield', async () => {
  const result = await runFixture(`
    const id = seedRow({ createdAt: new Date().toISOString().slice(0, 19).replace('T', ' '), worktreePath: null });
    const outcome = await reaper.reapBrokerOrphans(db, options(Date.parse('2020-01-02T00:00:00Z')));
    const row = db.prepare('SELECT status FROM prompts WHERE id = ?').get(id);
    process.stdout.write(JSON.stringify({
      reaped: outcome.reaped.length, shielded: outcome.shielded.length, status: row.status,
      failed: outcome.shielded[0]?.failed || [], strangerAlive: alive(), signals,
    }));
  `);
  assert.equal(result.reaped, 0);
  assert.equal(result.status, 'running');
  assert.ok(result.failed.includes('leaseExpired'));
  assert.ok(result.failed.includes('runnerDead'));
  assert.equal(result.strangerAlive, true);
  assert.ok(result.signals.every(([, signal]) => signal === 0));
});
