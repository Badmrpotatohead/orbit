import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { evaluateCompletionLifecycleRow } from '../src/completion-lifecycle-policy.js';

const execFileAsync = promisify(execFile);
const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');

async function runQueueScript(configDir, source) {
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('lifecycle migration persists owner identity, deadlines, rechecks, and verdict trigger', async () => {
  const configDir = join(process.cwd(), '.tmp', `lifecycle-spine-5800-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('orbit', 'fixture', 'launching', '5800')").run().lastInsertRowid);
      const owner = queue.recordLifecycleOwnerWriteAhead(id, { pid: 4242, sessionId: 'orbit--qfixture', deadlineMs: 60_000, now: new Date('2026-07-23T12:00:00.000Z') });
      const scheduled = queue.scheduleLifecycleRecheck(id, { nextRecheckAt: '2026-07-23T12:01:00.000Z' });
      let triggerError = null;
      try { db.prepare("UPDATE prompts SET verdict = 'rogue' WHERE id = ?").run(id); } catch (err) { triggerError = err.message; }
      const row = db.prepare('SELECT owner_pid, owner_session_id, state_entered_at, state_deadline_at, next_recheck_at, lifecycle_reap_count, verdict FROM prompts WHERE id = ?').get(id);
      db.close();
      process.stdout.write(JSON.stringify({ owner, scheduled: scheduled.changed, triggerError, row }));
    `);
    assert.equal(result.owner.changed, true);
    assert.equal(result.scheduled, true);
    assert.equal(result.row.owner_pid, 4242);
    assert.equal(result.row.owner_session_id, 'orbit--qfixture');
    assert.equal(result.row.state_entered_at, '2026-07-23T12:00:00.000Z');
    assert.equal(result.row.state_deadline_at, '2026-07-23T12:01:00.000Z');
    assert.equal(result.row.next_recheck_at, '2026-07-23T12:01:00.000Z');
    assert.equal(result.row.verdict, null);
    assert.match(result.triggerError, /invalid prompts\.verdict vocabulary/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('two-day zombie shape recovers on boot via arm-then-run, and null recheck is NOT read as due', () => {
  const zombie = {
    id: 9984,
    status: 'evidence_incomplete',
    owner_pid: 999999,
    owner_session_id: 'dead-session',
    next_recheck_at: null,
    state_deadline_at: '2026-07-21T12:00:00.000Z',
    report_seen_at: null,
    commit_verified_hash: null,
  };
  // null next_recheck_at means NOTHING scheduled — reading it as "due" made the
  // tick re-run capped rows forever (imagestudio #633 hit "check 60 of 3" with
  // an OS notification per lap). The boot tick recovers the q9984 shape by
  // ARMING a recheck (a no-op for terminal/exhausted rows), which then runs on
  // the following tick.
  const unscheduled = evaluateCompletionLifecycleRow(zombie, { ownerAlive: false, nowMs: Date.parse('2026-07-23T12:00:00.000Z') });
  assert.equal(unscheduled.action, 'wait');
  assert.equal(unscheduled.recheckDue, false);
  assert.match(serverSource, /else if \(!row\.next_recheck_at\)[\s\S]{0,400}_armEvidenceIncompleteRecheck\(row\)/);

  const due = evaluateCompletionLifecycleRow({ ...zombie, next_recheck_at: '2026-07-22T12:00:00.000Z' }, { ownerAlive: false, nowMs: Date.parse('2026-07-23T12:00:00.000Z') });
  assert.equal(due.action, 'run-evidence-recheck');
  const future = evaluateCompletionLifecycleRow({ ...zombie, next_recheck_at: '2026-07-24T12:00:00.000Z' }, { ownerAlive: false, nowMs: Date.parse('2026-07-23T12:00:00.000Z') });
  assert.equal(future.action, 'wait');

  // Defense in depth: the recheck runner refuses terminal/exhausted rows.
  assert.match(serverSource, /recheck-attempts-exhausted/);
  assert.match(serverSource, /app\._runCompletionLifecycleReconcilerTick = _runCompletionLifecycleReconcilerTick/);
  assert.match(serverSource, /app\._runCompletionLifecycleReconcilerTick\?\.\('boot'\)/);
  assert.doesNotMatch(serverSource, /_evidenceIncompleteRecheckTimers/);
});

test('finalizing_blocked is settled, never left waiting on a dead deadline', () => {
  const decision = evaluateCompletionLifecycleRow({
    status: 'finalizing_blocked',
    state_deadline_at: '2026-07-21T12:00:00.000Z',
    finalizing_deadline_at: '2026-07-21T12:00:00.000Z',
    report_seen_at: null,
    commit_verified_hash: null,
  }, { ownerAlive: false, nowMs: Date.parse('2026-07-23T12:00:00.000Z') });
  assert.equal(decision.action, 'settle-finalizing');
  assert.equal(decision.deadlinePassed, true);
  assert.match(serverSource, /status IN \('launching', 'running', 'finalizing', 'finalizing_blocked'\)/);
});

test('fresh live owner wins over a passed deadline and is never reaped', () => {
  const decision = evaluateCompletionLifecycleRow({
    status: 'running',
    state_deadline_at: '2026-07-21T12:00:00.000Z',
    report_seen_at: '2026-07-23T11:59:00.000Z',
    commit_verified_hash: 'a'.repeat(40),
  }, { ownerAlive: true, nowMs: Date.parse('2026-07-23T12:00:00.000Z') });
  assert.equal(decision.action, 'hold-live-owner');
  assert.equal(decision.deadlinePassed, false);
});

test('reconciler is bounded, yields, shares boot/interval code, and emits loud pipeline events', () => {
  assert.match(serverSource, /LIFECYCLE_RECONCILER_MAX_ROWS_PER_TICK = 25/);
  assert.match(serverSource, /LIMIT \?\s*`\)\.all\(LIFECYCLE_RECONCILER_MAX_ROWS_PER_TICK\)/);
  assert.match(serverSource, /const yieldWhenDue = createMainThreadBudget\(\)/);
  assert.match(serverSource, /app\._runCompletionLifecycleReconcilerTick\?\.\('boot'\)/);
  assert.match(serverSource, /app\._runCompletionLifecycleReconcilerTick\?\.\('interval'\)/);
  assert.match(serverSource, /type: escalated \? 'lifecycle-reap-escalated' : 'lifecycle-recovery'/);
  assert.match(serverSource, /type: 'prompt-failed'[\s\S]{0,500}lifecycleRecovery: true/);
  assert.match(serverSource, /sweepWaitingDependencyRows\([\s\S]{0,300}afterId: _waitingDependencySweepAfterId[\s\S]{0,200}limit: pageLimit/);
  assert.match(serverSource, /LIFECYCLE_RECONCILER_MAX_WAITING_DEPENDENCY_ROWS_PER_TICK = 25/);
  assert.match(serverSource, /_sweepWaitingDependenciesForLifecycleTick\([\s\S]{0,200}LIFECYCLE_RECONCILER_MAX_WAITING_DEPENDENCY_ROWS_PER_TICK/);
  assert.match(serverSource, /function _waitingDependencyReleaseCallbacks\(/);
});

test('runner teardown grants git descendants a grace window and poisoned index repair preserves a backup', () => {
  assert.match(serverSource, /_killWindowsProcessTreeAfterGitGrace/);
  assert.match(serverSource, /Name -match '\^git/);
  assert.match(serverSource, /git', \['fsck', '--no-progress'\]/);
  assert.match(serverSource, /index\.orbit-corrupt-\$\{suffix\}/);
  assert.match(serverSource, /git', \['read-tree', 'HEAD'\]/);
});
