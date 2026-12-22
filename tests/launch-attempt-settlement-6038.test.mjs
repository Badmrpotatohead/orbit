import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-attempt-6038-'));
mkdirSync(join(stateRoot, 'projects'), { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot: join(stateRoot, 'projects'),
  projects: {},
  settings: {},
}));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = stateRoot;

const queue = await import(`../src/queue.js?launch-attempt-6038=${randomUUID()}`);
const settlement = await import(`../src/launch-attempt-settlement.js?launch-attempt-6038=${randomUUID()}`);
await queue.initQueue();

function enqueueAndClaim(label) {
  const project = `launch-attempt-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] Prompt #6038 — ${label}\ncomplexity: high`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source: `test-${label}` });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  return { project, id, claim, attemptId: claim.row.launch_attempt_id };
}

class Barrier {
  constructor(parties) {
    this.parties = parties;
    this.arrived = 0;
    this.promise = new Promise(resolve => { this.release = resolve; });
  }

  async wait() {
    this.arrived += 1;
    if (this.arrived === this.parties) this.release();
    await this.promise;
  }
}

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('claim row and claimed attempt record commit and roll back together', () => {
  const project = `claim-atomic-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #6038 — atomic claim', null, 'pending');
  const rolledBack = queue.claimPromptForRunner(id, {
    source: 'claim-rollback',
    isolationClaimHook: () => { throw new Error('injected claim crash'); },
  });
  assert.equal(rolledBack.ok, false);
  assert.equal(rolledBack.reason, 'isolation-claim-hook-failed');
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompt_launch_attempts WHERE queue_row_id = ?').get(id).n, 0);

  const claimed = queue.claimPromptForRunner(id, { source: 'claim-commit' });
  assert.equal(claimed.ok, true);
  const record = queue.getLaunchAttemptRecord(id, claimed.row.launch_attempt_id);
  assert.equal(record.state, 'claimed');
  assert.equal(record.owner_pid, process.pid);
  assert.ok(record.owner_boot_id);
  assert.throws(() => queue.getDb().prepare(`
    UPDATE prompt_launch_attempts SET state = 'launch_succeeded'
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).run(id, claimed.row.launch_attempt_id), /illegal prompt launch attempt transition/);
});

test('manual pause hold settles the claimed attempt atomically and permits the next claim', () => {
  const { id, attemptId } = enqueueAndClaim('manual-pause-hold');
  const held = queue.holdClaimedPromptForManualPause(id, { source: 'stale-stash-system-pause' });
  assert.equal(held.held, true, JSON.stringify(held));
  const row = queue.getById(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.launch_attempt_id, null);
  const attempt = queue.getLaunchAttemptRecord(id, attemptId);
  assert.equal(attempt.state, 'launch_abandoned');
  assert.equal(attempt.failure_stage, 'pre-spawn');
  assert.match(attempt.failure_reason, /stale-stash-system-pause/);
  const reclaimed = queue.claimPromptForRunner(id, { source: 'manual-pause-resume' });
  assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
  assert.notEqual(reclaimed.row.launch_attempt_id, attemptId);
});

test('two-owner barrier race records the old outcome and marks its row application superseded', async () => {
  const { id, attemptId } = enqueueAndClaim('two-owner-race');
  const db = queue.getDb();
  const atSettlement = new Barrier(2);
  let releaseOldOwner;
  const oldOwnerMayFinish = new Promise(resolve => { releaseOldOwner = resolve; });

  const oldOwner = (async () => {
    const begun = settlement.beginLaunchAttemptSettlement(db, {
      queueRowId: id,
      launchAttemptId: attemptId,
      outcome: 'launch_released',
      failureReason: 'q10297 ordering fixture',
      failureStage: 'process_spawn',
      applicationPayload: { maxAttempts: 3, baseBackoffMs: 1, maxBackoffMs: 1 },
    });
    assert.equal(begun.ok, true);
    await atSettlement.wait();
    await oldOwnerMayFinish;
    return queue.recordLaunchAttemptFailure(id, 'q10297 ordering fixture', {
      launchAttemptId: attemptId,
      maxAttempts: 3,
      baseBackoffMs: 1,
      maxBackoffMs: 1,
    });
  })();

  await atSettlement.wait();
  const replacementAttemptId = randomUUID();
  db.transaction(() => {
    db.prepare(`
      UPDATE prompts SET status = 'launching', launch_state = 'claimed',
        claimed_by = ?, launch_attempt_id = ? WHERE id = ?
    `).run('replacement-owner', replacementAttemptId, id);
    settlement.insertClaimedLaunchAttempt(db, {
      queueRowId: id,
      launchAttemptId: replacementAttemptId,
      ownerPid: process.pid,
      ownerBootId: settlement.currentLaunchAttemptBootId(),
    });
  }).immediate();
  releaseOldOwner();

  const result = await oldOwner;
  assert.equal(result.superseded, true, JSON.stringify(result));
  assert.equal(result.rejected, false);
  const oldAttempt = queue.getLaunchAttemptRecord(id, attemptId);
  assert.equal(oldAttempt.state, 'launch_released');
  assert.equal(oldAttempt.row_application_state, 'superseded');
  assert.equal(oldAttempt.failure_counter_applied, 0);
  assert.equal(queue.getById(id).launch_attempt_id, replacementAttemptId);
  assert.equal(queue.getById(id).launch_failure_count, 0);
});

test('settling attempts require bounded age plus changed boot or verified-dead pid', () => {
  assert.ok(settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS > 0);
  const { id, attemptId } = enqueueAndClaim('abandonment-proof');
  const db = queue.getDb();
  settlement.beginLaunchAttemptSettlement(db, {
    queueRowId: id,
    launchAttemptId: attemptId,
    outcome: 'launch_released',
    failureReason: 'worker settling',
  });
  const oldIso = '2020-01-01T00:00:00.000Z';
  db.prepare(`
    UPDATE prompt_launch_attempts
       SET owner_pid = 4242, owner_boot_id = ?, last_transition_at = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).run(settlement.currentLaunchAttemptBootId(), oldIso, id, attemptId);

  const live = queue.recoverAbandonedLaunchAttempts({
    currentBootId: settlement.currentLaunchAttemptBootId(),
    timeoutMs: 1,
    now: Date.parse('2026-08-06T00:00:00.000Z'),
    isProcessLive: pid => pid === 4242,
  });
  assert.ok(live.ignored.includes(id));
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'settling');

  const dead = queue.recoverAbandonedLaunchAttempts({
    currentBootId: settlement.currentLaunchAttemptBootId(),
    timeoutMs: 1,
    now: Date.parse('2026-08-06T00:00:00.000Z'),
    isProcessLive: () => false,
  });
  assert.ok(dead.recovered.includes(id));
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'launch_abandoned');
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).launch_failure_count, 0);
});

test('changed boot alone does not abandon before the bounded timeout', () => {
  const { id, attemptId } = enqueueAndClaim('abandonment-age');
  const record = queue.getLaunchAttemptRecord(id, attemptId);
  const recovered = queue.recoverAbandonedLaunchAttempts({
    currentBootId: `${record.owner_boot_id}-new`,
    timeoutMs: settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS,
    now: Date.parse(record.last_transition_at) + settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS - 1,
    isProcessLive: () => false,
  });
  assert.ok(recovered.ignored.includes(id));
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'claimed');
  const afterTimeout = queue.recoverAbandonedLaunchAttempts({
    currentBootId: `${record.owner_boot_id}-new`,
    timeoutMs: settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS,
    now: Date.parse(record.last_transition_at) + settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS + 1,
    isProcessLive: () => true,
  });
  assert.ok(afterTimeout.recovered.includes(id));
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'launch_abandoned');
});

test('reaper abandons ownerless pre-spawn debris immediately without touching running rows', () => {
  const { id, attemptId } = enqueueAndClaim('ownerless-pre-spawn-orphan');
  const db = queue.getDb();
  db.prepare("UPDATE prompts SET status = 'pending', launch_state = NULL, claimed_by = NULL, launch_attempt_id = NULL WHERE id = ?").run(id);
  db.prepare('UPDATE prompt_launch_attempts SET owner_pid = 0 WHERE queue_row_id = ? AND launch_attempt_id = ?').run(id, attemptId);
  const result = queue.recoverAbandonedLaunchAttempts({
    currentBootId: settlement.currentLaunchAttemptBootId(),
    timeoutMs: settlement.LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS,
    now: Date.now(),
    isProcessLive: () => true,
  });
  assert.ok(result.superseded.includes(id), JSON.stringify(result));
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'launch_abandoned');
  assert.equal(queue.getById(id).status, 'pending');
});

test('same outcome replay is successful and increments the failure counter once', () => {
  const { id, attemptId } = enqueueAndClaim('idempotent-replay');
  const options = {
    launchAttemptId: attemptId,
    maxAttempts: 5,
    baseBackoffMs: 10,
    maxBackoffMs: 10,
    now: new Date('2026-08-06T01:00:00.000Z'),
  };
  const results = Array.from({ length: 20 }, () => queue.recordLaunchAttemptFailure(id, 'spawn ENOENT', options));
  assert.equal(results[0].changed, true);
  for (const replay of results.slice(1)) {
    assert.equal(replay.rejected, false);
    assert.equal(replay.replayed, true);
  }
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?').get(id, attemptId).n, 1);
  assert.equal(queue.getById(id).launch_failure_count, 1);
  const record = queue.getLaunchAttemptRecord(id, attemptId);
  assert.equal(record.failure_counter_applied, 1);
  assert.equal(record.row_application_state, 'applied');
});

test('duplicate successful registration replays the same immutable launch outcome', () => {
  const { id, attemptId } = enqueueAndClaim('successful-replay');
  const registration = {
    pid: 6038,
    sessionId: `successful-replay-q${id}`,
    launchAttemptId: attemptId,
  };
  assert.equal(queue.markLaunchRunning(id, registration), true);
  assert.equal(queue.markLaunchRunning(id, registration), true);
  const records = queue.getDb().prepare(`
    SELECT * FROM prompt_launch_attempts
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).all(id, attemptId);
  assert.equal(records.length, 1);
  assert.equal(records[0].state, 'launch_succeeded');
  assert.equal(records[0].row_application_state, 'applied');
  assert.equal(queue.getById(id).launch_failure_count, 0);
});

test('conflicting final outcome is rejected and audited', () => {
  const { id, attemptId } = enqueueAndClaim('conflicting-outcome');
  queue.recordLaunchAttemptFailure(id, 'spawn failed', { launchAttemptId: attemptId, maxAttempts: 5 });
  const conflict = settlement.recordLaunchAttemptOutcome(queue.getDb(), {
    queueRowId: id,
    launchAttemptId: attemptId,
    outcome: 'launch_succeeded',
  });
  assert.equal(conflict.rejected, true);
  assert.equal(conflict.conflict, true);
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).state, 'launch_released');
  const audit = queue.getDb().prepare(`
    SELECT * FROM prompt_launch_attempt_conflicts
     WHERE queue_row_id = ? AND launch_attempt_id = ?
     ORDER BY id DESC LIMIT 1
  `).get(id, attemptId);
  assert.equal(audit.existing_outcome, 'launch_released');
  assert.equal(audit.conflicting_outcome, 'launch_succeeded');
});

test('recovery closes the crash gap between final outcome and row application atomically', () => {
  const { id, attemptId } = enqueueAndClaim('application-crash');
  assert.throws(() => queue.recordLaunchAttemptFailure(id, 'injected crash before application marker', {
    launchAttemptId: attemptId,
    failureStage: 'process_spawn',
    maxAttempts: 5,
    baseBackoffMs: 25,
    maxBackoffMs: 25,
    now: new Date('2026-08-06T02:00:00.000Z'),
    applicationFaultInjector: point => { throw new Error(`crash:${point}`); },
  }), /crash:after-row-update/);
  assert.equal(queue.getById(id).launch_failure_count, 0);
  assert.equal(queue.getById(id).status, 'launching');
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).row_application_state, 'pending');

  const firstRecovery = queue.recoverPendingLaunchAttemptApplications();
  assert.ok(firstRecovery.applied.includes(id));
  const row = queue.getById(id);
  const record = queue.getLaunchAttemptRecord(id, attemptId);
  assert.equal(row.launch_failure_count, 1);
  assert.equal(record.row_application_state, 'applied');
  assert.equal(record.failure_counter_applied, 1);

  queue.recoverPendingLaunchAttemptApplications();
  assert.equal(queue.getById(id).launch_failure_count, 1);
  assert.equal(queue.getLaunchAttemptRecord(id, attemptId).failure_counter_applied, 1);
});

test('active claimed or settling attempt is not watchdog eligible', () => {
  const { project, id, attemptId } = enqueueAndClaim('watchdog-gate');
  const db = queue.getDb();
  db.prepare("UPDATE prompts SET status = 'pending', created_at = '2020-01-01 00:00:00' WHERE id = ?").run(id);
  assert.equal(queue.hasActiveLaunchAttempt(id), true);
  assert.deepEqual(queue.getPending(project), []);
  settlement.beginLaunchAttemptSettlement(db, {
    queueRowId: id,
    launchAttemptId: attemptId,
    outcome: 'launch_released',
  });
  assert.equal(queue.hasActiveLaunchAttempt(id), true);
  assert.deepEqual(queue.getPending(project), []);
});

test('property matrix leaves every generated attempt in exactly one final state', () => {
  const db = queue.getDb();
  const finals = new Set(settlement.LAUNCH_ATTEMPT_FINAL_STATES);
  const identities = [];
  for (let index = 0; index < 18; index += 1) {
    const claimed = enqueueAndClaim(`property-${index}`);
    identities.push(claimed);
    if (index % 3 === 0) {
      assert.equal(queue.markLaunchRunning(claimed.id, {
        pid: 10_000 + index,
        sessionId: `property-${index}`,
        launchAttemptId: claimed.attemptId,
      }), true);
    } else if (index % 3 === 1) {
      queue.recordLaunchAttemptFailure(claimed.id, `failure-${index}`, {
        launchAttemptId: claimed.attemptId,
        maxAttempts: 50,
      });
    } else {
      settlement.recordLaunchAttemptOutcome(db, {
        queueRowId: claimed.id,
        launchAttemptId: claimed.attemptId,
        outcome: 'launch_abandoned',
        failureReason: 'property recovery',
      });
      queue.recoverPendingLaunchAttemptApplications();
    }
  }
  for (const identity of identities) {
    const rows = db.prepare(`
      SELECT * FROM prompt_launch_attempts
       WHERE queue_row_id = ? AND launch_attempt_id = ?
    `).all(identity.id, identity.attemptId);
    assert.equal(rows.length, 1);
    assert.equal(finals.has(rows[0].state), true, JSON.stringify(rows[0]));
    assert.notEqual(rows[0].row_application_state, 'pending');
  }
});
