import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-launch-retry-5902-'));
const projectsRoot = join(stateRoot, 'projects');
mkdirSync(projectsRoot, { recursive: true });
writeFileSync(join(stateRoot, 'config.json'), JSON.stringify({
  projectsRoot,
  projects: {},
  settings: {},
}, null, 2));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = stateRoot;

const queue = await import(`../src/queue.js?launch-retry-5902=${randomUUID()}`);
await queue.initQueue();

function enqueueAndClaim(label, { source = 'launch-retry-test' } = {}) {
  const project = `launch-retry-${label}-${randomUUID()}`;
  const id = queue.enqueue(project, `[Orbit] PROMPT #5902 — ${label}\ncomplexity: high`, null, 'pending');
  const claim = queue.claimPromptForRunner(id, { source });
  assert.equal(claim.ok, true);
  return { project, id, row: queue.getById(id), claim };
}

function parseMetadata(row) {
  return typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : (row?.metadata || {});
}

test('held-baseline redispatch records a durable fresh-baseline marker and manual retries preserve it', () => {
  const project = `held-baseline-marker-${randomUUID()}`;
  const rootId = queue.enqueue(project, '[Orbit] PROMPT #5951 — held baseline marker\ncomplexity: medium', null, 'partial');
  const db = queue.getDb();
  db.prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ?').run(JSON.stringify({ state: 'COMMIT_HELD' }), rootId);
  const parkedWork = {
    ref: `refs/orbit/held/q${rootId}/attempt-0`,
    manifestPath: `C:\\repo\\.orbit\\salvage\\commit-held\\q${rootId}\\attempt-0.json`,
    paths: ['src/queue.js'],
  };

  const redispatched = queue.redispatchHeldCommit(rootId, { parkedWork });
  assert.equal(redispatched.redispatched, true);
  const freshChild = queue.getById(redispatched.newId);
  assert.equal(freshChild.initial_head, null);
  assert.equal(freshChild.initial_snapshot_id, null);
  assert.equal(freshChild.fresh_baseline_redispatch, 1);

  db.prepare("UPDATE prompts SET status = 'failed', verdict = 'failed' WHERE id = ?").run(freshChild.id);
  const retry = queue.requeue(freshChild.id);
  assert.equal(retry.ok, true);
  const unlaunchedRetry = queue.getById(retry.newId);
  assert.equal(unlaunchedRetry.initial_snapshot_id, null);
  assert.equal(unlaunchedRetry.fresh_baseline_redispatch, 1);

  const capturedParentId = queue.enqueue(project, '[Orbit] PROMPT #5951 — captured baseline retry\ncomplexity: medium', null, 'failed');
  db.prepare(`
    UPDATE prompts
       SET verdict = 'failed', parent_queue_row_id = ?, initial_snapshot_id = ?, fresh_baseline_redispatch = 1
     WHERE id = ?
  `).run(rootId, 'existing-snapshot-id', capturedParentId);
  const capturedRetry = queue.requeue(capturedParentId);
  assert.equal(capturedRetry.ok, true);
  const capturedChild = queue.getById(capturedRetry.newId);
  assert.equal(capturedChild.initial_snapshot_id, 'existing-snapshot-id');
  assert.equal(capturedChild.fresh_baseline_redispatch, 1);
});

test('parked recovery closes the original held row while preserving its parking evidence', () => {
  const project = `held-recovery-close-loop-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] PROMPT #5957 — recovered held work\ncomplexity: medium', null, 'partial');
  const db = queue.getDb();
  const parkedWork = {
    ref: `refs/orbit/held/q${id}/attempt-0`,
    manifestPath: `.orbit/salvage/commit-held/q${id}/attempt-0.json`,
    paths: ['src/server.js'],
    recoverable: true,
  };
  db.prepare(`
    UPDATE prompts
       SET verdict = 'partial', report_status = 'Partial', started_at = CURRENT_TIMESTAMP,
           terminal_reason = ?, metadata = ?
     WHERE id = ?
  `).run(JSON.stringify({
    state: 'COMMIT_HELD',
    headline: 'Holding — work is parked outside the shared tree.',
    evidence: { parkedWork, parkingLocation: parkedWork.manifestPath },
  }), JSON.stringify({ heldCommitParking: parkedWork, heldCommitParkingHistory: [parkedWork] }), id);

  const commit = 'a'.repeat(40);
  const resolved = queue.resolveHeldCommitRecovery(id, { commit, parkedWork, resolvedAt: '2026-08-02T00:00:00.000Z' });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  const row = queue.getById(id);
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
  assert.equal(row.report_status, 'Shipped');
  assert.equal(row.commit_verified_hash, commit);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.state, 'SHIPPED');
  assert.equal(reason.evidence.resolvedCommit, commit);
  assert.equal(reason.evidence.parkedWork.manifestPath, parkedWork.manifestPath);
  assert.equal(queue.isQueueTerminalStatus(row.status), true);
  assert.equal(queue.isQueueTerminalStatus('waiting'), false);
  assert.ok(queue.getVerdictHistoryForRow(id).some(event => event.newVerdict === 'shipped'));
});

async function corruptedExecutableError() {
  const path = join(stateRoot, `corrupted-${randomUUID()}.exe`);
  writeFileSync(path, Buffer.alloc(0));
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(path, [], { windowsHide: true });
    } catch (error) {
      resolve(error);
      return;
    }
    child.once('error', resolve);
    child.once('exit', (code, signal) => resolve(new Error(`corrupted executable exited code=${code} signal=${signal}`)));
  });
}

test.after(() => {
  try { queue.getDb().close(); } catch {}
  if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

test('corrupted executable persists one exact retry and idempotently accepts a duplicate outcome', async () => {
  const { id, row } = enqueueAndClaim('corrupted executable');
  const error = await corruptedExecutableError();
  const now = new Date('2026-07-29T12:00:00.000Z');
  const first = queue.recordLaunchAttemptFailure(id, error.message, {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    failureStage: 'process_spawn',
    maxAttempts: 3,
    baseBackoffMs: 1_000,
    maxBackoffMs: 4_000,
    now,
  });
  const duplicate = queue.recordLaunchAttemptFailure(id, error.message, {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    maxAttempts: 3,
    now,
  });

  assert.equal(first.changed, true);
  assert.equal(first.exhausted, false);
  assert.equal(first.attempt, 1);
  assert.equal(first.backoffMs, 1_000);
  assert.equal(first.nextRecheckAt, '2026-07-29T12:00:01.000Z');
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.rejected, false);
  assert.equal(duplicate.replayed, true);
  const persisted = queue.getById(id);
  assert.equal(persisted.status, 'retrying');
  assert.equal(persisted.launch_failure_count, 1);
  assert.equal(persisted.next_recheck_at, first.nextRecheckAt);
  assert.equal(persisted.claimed_by, null);
  assert.equal(persisted.launch_attempt_id, null);
  assert.equal(parseMetadata(persisted).launchRetry.failedAttemptId, row.launch_attempt_id);
});

test('synchronous spawn rejection uses the same durable retry authority', () => {
  const { id, row } = enqueueAndClaim('synchronous spawn rejection');
  let rejection;
  try {
    const spawnImpl = () => { throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }); };
    spawnImpl();
  } catch (error) {
    rejection = error;
  }
  const settled = queue.recordLaunchAttemptFailure(id, rejection.message, {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    maxAttempts: 3,
    baseBackoffMs: 500,
    now: new Date('2026-07-29T12:10:00.000Z'),
  });
  assert.equal(settled.reason, 'retry-scheduled');
  assert.match(queue.getById(id).error, /EACCES/);
});

test('delayed fault removal becomes eligible once and a restored executable reaches running', async () => {
  const { project, id, row } = enqueueAndClaim('fault removal');
  const failedAt = new Date('2026-07-29T12:20:00.000Z');
  const scheduled = queue.recordLaunchAttemptFailure(id, 'spawn ENOENT', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    maxAttempts: 3,
    baseBackoffMs: 2_000,
    now: failedAt,
  });
  assert.equal(queue.hasPending(project, { now: new Date('2026-07-29T12:20:01.999Z') }), false);
  assert.deepEqual(queue.getPending(project, { now: new Date('2026-07-29T12:20:01.999Z') }), []);
  assert.equal(queue.claimPromptForRunner(id, {
    source: 'too-early',
    now: new Date('2026-07-29T12:20:01.999Z'),
  }).ok, false);

  const restored = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 100)'], {
    windowsHide: true,
  });
  const retryClaim = queue.claimPromptForRunner(id, {
    source: 'queue-runner-restored',
    now: new Date(scheduled.nextRecheckAt),
  });
  assert.equal(retryClaim.ok, true);
  assert.notEqual(retryClaim.row.launch_attempt_id, row.launch_attempt_id);
  assert.equal(queue.markLaunchRunning(id, {
    pid: restored.pid,
    sessionId: `retry-restored-q${id}`,
    runner: 'test',
    launchAttemptId: retryClaim.row.launch_attempt_id,
  }), true);
  const running = queue.getById(id);
  assert.equal(running.status, 'running');
  assert.equal(running.launch_failure_count, 0, 'successful provisioning resets hard policy, not adaptive history');
  assert.equal(running.hard_provisioning_failure_streak, 0);
  assert.equal(running.next_recheck_at, null);
  await new Promise((resolve) => restored.once('exit', resolve));
});

test('two queue-runner ticks can produce only one new launch attempt', async () => {
  const { id, row } = enqueueAndClaim('concurrent ticks');
  const scheduled = queue.recordLaunchAttemptFailure(id, 'spawn rejected', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:30:00.000Z'),
  });
  const { default: Database } = await import('better-sqlite3');
  const left = new Database(join(stateRoot, 'queue.db'));
  const right = new Database(join(stateRoot, 'queue.db'));
  try {
    const opts = { source: 'concurrent-tick', now: new Date(scheduled.nextRecheckAt) };
    const [first, second] = await Promise.all([
      Promise.resolve().then(() => queue.claimPromptForRunnerWithDb(left, id, opts)),
      Promise.resolve().then(() => queue.claimPromptForRunnerWithDb(right, id, opts)),
    ]);
    assert.equal([first.ok, second.ok].filter(Boolean).length, 1);
    assert.equal(queue.getById(id).status, 'launching');
  } finally {
    left.close();
    right.close();
  }
});

test('a live launch attempt stays invisible to fresh eligibility scans even if the row falls back to pending', () => {
  const { project, id, row } = enqueueAndClaim('pending-row-active-attempt');
  const db = queue.getDb();
  db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ?").run(id);

  assert.equal(queue.hasActiveLaunchAttempt(id), true);
  assert.deepEqual(queue.getPending(project).map(entry => entry.id), []);
  const duplicate = queue.claimPromptForRunner(id, { source: 'fresh-poll-duplicate' });
  assert.equal(duplicate.ok, false);
  assert.equal(queue.getById(id).launch_attempt_id, row.launch_attempt_id);
});

test('restart during backoff preserves the attempt count and original eligibility', async () => {
  const { id, row } = enqueueAndClaim('restart backoff');
  const scheduled = queue.recordLaunchAttemptFailure(id, 'spawn unavailable', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    baseBackoffMs: 5_000,
    now: new Date('2026-07-29T12:40:00.000Z'),
  });
  const { default: Database } = await import('better-sqlite3');
  const restartedDb = new Database(join(stateRoot, 'queue.db'));
  try {
    const before = queue.claimPromptForRunnerWithDb(restartedDb, id, {
      source: 'restarted-too-early',
      now: new Date('2026-07-29T12:40:04.999Z'),
    });
    assert.equal(before.ok, false);
    const persisted = restartedDb.prepare('SELECT launch_failure_count, next_recheck_at FROM prompts WHERE id = ?').get(id);
    assert.equal(persisted.launch_failure_count, 1);
    assert.equal(persisted.next_recheck_at, scheduled.nextRecheckAt);
    const eligible = queue.claimPromptForRunnerWithDb(restartedDb, id, {
      source: 'restarted-eligible',
      now: new Date(scheduled.nextRecheckAt),
    });
    assert.equal(eligible.ok, true);
  } finally {
    restartedDb.close();
  }
});

test('startup migration releases retired capacity and manual-retry waits back to pending', () => {
  const { id, row } = enqueueAndClaim('legacy-capacity-wait-migration');
  const db = queue.getDb();
  db.prepare(`
    UPDATE prompts
       SET status = 'retrying', launch_state = 'capacity_wait', launch_stage = 'capacity_wait',
           launch_stage_reason = 'retired capacity gate', metadata = ?, next_recheck_at = ?
     WHERE id = ?
  `).run(JSON.stringify({
    launchCapacityWait: { count: 3 },
    launchAdmissionDeferral: { reason: 'retired gate' },
    preserved: true,
  }), '2099-01-01T00:00:00.000Z', id);
  const manualRetryId = queue.enqueue('orbit', '[Orbit] Prompt #6785 — legacy manual retry wait', null, 'pending');
  db.prepare(`
    UPDATE prompts
       SET status = 'queued', launch_state = 'retry_scheduled', metadata = ?, next_recheck_at = ?
     WHERE id = ?
  `).run(JSON.stringify({
    launchRetry: { state: 'scheduled', waitingForProjectIdle: true },
    manualLaunchRetry: { state: 'scheduled' },
    preserved: true,
  }), '2099-01-02T00:00:00.000Z', manualRetryId);

  const now = new Date('2026-08-27T12:00:00.000Z');
  const migrated = queue.migrateLegacyLaunchCapacityWaitRows(db, { now });
  assert.deepEqual(migrated, { migrated: 2, scanned: 2 });
  const pending = queue.getById(id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.launch_state, null);
  assert.equal(pending.launch_stage, null);
  assert.equal(pending.launch_stage_reason, null);
  assert.equal(pending.claimed_by, null);
  assert.equal(pending.launch_attempt_id, null);
  assert.equal(pending.next_recheck_at, null);
  assert.equal(pending.launch_failure_count, 0);
  assert.equal(pending.hard_provisioning_failure_streak, 0);
  assert.deepEqual(pending.metadata, { preserved: true });
  const manualRetry = queue.getById(manualRetryId);
  assert.deepEqual(
    { status: manualRetry.status, launchState: manualRetry.launch_state, nextRecheckAt: manualRetry.next_recheck_at, metadata: manualRetry.metadata },
    { status: 'pending', launchState: null, nextRecheckAt: null, metadata: { preserved: true } },
  );
  const attempt = queue.getLaunchAttemptRecord(id, row.launch_attempt_id);
  assert.equal(attempt.state, 'launch_released');
  assert.equal(attempt.row_application_state, 'applied');
});

test('maximum identical attempt settles exactly once into a recoverable launch pause', () => {
  const { id, row } = enqueueAndClaim('retry cap');
  const first = queue.recordLaunchAttemptFailure(id, 'spawn failed identically', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    failureClass: 'pre_registration_failure',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:50:00.000Z'),
  });
  const secondClaim = queue.claimPromptForRunner(id, {
    source: 'retry-cap-second',
    now: new Date(first.nextRecheckAt),
  });
  const second = queue.recordLaunchAttemptFailure(id, 'spawn failed identically', {
    launchAttemptId: secondClaim.row.launch_attempt_id,
    claimedBy: secondClaim.row.claimed_by,
    failureClass: 'pre_registration_failure',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:50:01.000Z'),
  });
  assert.equal(second.exhausted, true);
  assert.equal(second.terminalized, true, JSON.stringify(second));
  const terminal = queue.getById(id);
  assert.equal(terminal.status, 'launch_failed');
  assert.equal(terminal.verdict, null);
  assert.equal(terminal.launch_state, 'paused_launch_failed');
  assert.equal(terminal.launch_failure_count, 2);
  assert.equal(terminal.claimed_by, null);
  assert.equal(terminal.launch_attempt_id, null);
  assert.equal(terminal.owner_pid, null);
  assert.equal(terminal.owner_session_id, null);
  assert.equal(terminal.launch_stage_deadline_at, null);
  assert.notEqual(terminal.status, 'launching');
  const reason = typeof terminal.terminal_reason === 'string'
    ? JSON.parse(terminal.terminal_reason)
    : terminal.terminal_reason;
  assert.equal(reason.evidence.source, 'launch-retry-coordinator');
  assert.equal(reason.retryable, true);
  assert.equal(reason.evidence.attempt, 2);
  const terminalMetadata = parseMetadata(terminal);
  assert.equal(terminalMetadata.launchRetry.state, 'paused_launch_failed');
  assert.equal(terminalMetadata.needsYou.kind, 'paused_launch_failed');
  assert.match(terminalMetadata.needsYou.headline, /2 automatic attempts/);
  assert.equal(terminalMetadata.launchRetry.identicalFailureCount, 2);
  assert.equal(terminalMetadata.launchRetry.repeatedIdenticalFailure, true);
  assert.match(terminalMetadata.launchRetry.failureSignature, /^[a-f0-9]{64}$/);
  const writeSequence = terminal.verdict_write_seq;
  const duplicate = queue.recordLaunchAttemptFailure(id, 'late duplicate', {
    launchAttemptId: secondClaim.row.launch_attempt_id,
    claimedBy: secondClaim.row.claimed_by,
    maxAttempts: 2,
  });
  assert.equal(duplicate.changed, false);
  assert.equal(queue.getById(id).verdict_write_seq, writeSequence);
});

test('different launch failures reset the signature streak and preserve legitimate retries', () => {
  const { id, row } = enqueueAndClaim('signature-scoped retry cap');
  const first = queue.recordLaunchAttemptFailure(id, 'spawn ENOENT', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    failureClass: 'pre_registration_failure',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:52:00.000Z'),
  });
  const secondClaim = queue.claimPromptForRunner(id, {
    source: 'signature-scoped-second',
    now: new Date(first.nextRecheckAt),
  });
  const second = queue.recordLaunchAttemptFailure(id, 'spawn EACCES', {
    launchAttemptId: secondClaim.row.launch_attempt_id,
    claimedBy: secondClaim.row.claimed_by,
    failureClass: 'pre_registration_failure',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:52:01.000Z'),
  });

  assert.equal(second.exhausted, false);
  assert.equal(second.attempt, 1, 'a different failure signature starts a new streak');
  assert.equal(second.repeatedIdenticalFailure, false);
  assert.equal(queue.getById(id).status, 'retrying');
  const metadata = parseMetadata(queue.getById(id));
  assert.equal(metadata.launchRetry.identicalFailureCount, 1);
  assert.equal(metadata.launchRetry.repeatedIdenticalFailure, false);
  assert.notEqual(first.failureSignature, second.failureSignature);
});

test('retry cap preserves a safely parked held commit instead of reporting launch failure', () => {
  const { id, row } = enqueueAndClaim('held recovery retry cap');
  const db = queue.getDb();
  const parkedWork = {
    ref: `refs/orbit/held/q${id}/attempt-0`,
    manifestPath: `C:\\repo\\.orbit\\salvage\\commit-held\\q${id}\\attempt-0.json`,
    paths: ['src/server.js'],
    recoverable: true,
  };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
    heldCommitRetry: {
      kind: 'baseline-moved',
      attempt: 1,
      cap: 3,
      parkedWork,
    },
  }), id);

  const first = queue.recordLaunchAttemptFailure(id, 'snapshot missing', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    failureStage: 'repository_snapshot',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:51:00.000Z'),
  });
  const secondClaim = queue.claimPromptForRunner(id, {
    source: 'held-retry-cap-second',
    now: new Date(first.nextRecheckAt),
  });
  const second = queue.recordLaunchAttemptFailure(id, 'snapshot missing', {
    launchAttemptId: secondClaim.row.launch_attempt_id,
    claimedBy: secondClaim.row.claimed_by,
    failureStage: 'repository_snapshot',
    maxAttempts: 2,
    baseBackoffMs: 100,
    now: new Date('2026-07-29T12:51:01.000Z'),
  });

  assert.equal(second.terminalized, true, JSON.stringify(second));
  const terminal = queue.getById(id);
  assert.equal(terminal.status, 'partial');
  assert.equal(terminal.verdict, 'partial');
  const reason = typeof terminal.terminal_reason === 'string'
    ? JSON.parse(terminal.terminal_reason)
    : terminal.terminal_reason;
  assert.equal(reason.state, 'COMMIT_HELD');
  assert.equal(reason.evidence.parkedWork.ref, parkedWork.ref);
  assert.equal(reason.evidence.recoverable, true);
});

test('startup repairs legacy held relaunch failures and generic exit copy', () => {
  const db = queue.getDb();
  const legacyProject = `launch-retry-legacy-${randomUUID()}`;
  const held = db.prepare(`
    INSERT INTO prompts (project, content, status, verdict, terminal_reason, metadata)
    VALUES (?, 'legacy held failure', 'failed', 'failed', ?, ?)
  `).run(
    legacyProject,
    JSON.stringify({
      state: 'LAUNCH_FAILED',
      headline: 'Launch failed after 3 automatic attempts.',
      evidence: {
        launchAttemptId: 'legacy-attempt',
        failureStage: 'repository_snapshot',
        failureReason: 'snapshot missing',
        attempt: 3,
        maxAttempts: 3,
      },
    }),
    JSON.stringify({
      heldCommitRetry: {
        parkedWork: {
          ref: 'refs/orbit/held/q999/attempt-0',
          manifestPath: 'C:\\repo\\.orbit\\salvage\\commit-held\\q999\\attempt-0.json',
          paths: ['src/server.js'],
        },
      },
    }),
  );
  const generic = db.prepare(`
    INSERT INTO prompts (project, content, status, verdict, terminal_reason)
    VALUES (?, 'legacy generic failure', 'failed', 'failed', ?)
  `).run(
    legacyProject,
    JSON.stringify({ state: 'FAILED', headline: 'Failed', evidence: { exitCode: 1 } }),
  );

  const reconciled = queue.reconcileLegacyTerminalOutcomes(db);
  assert.equal(reconciled.repaired.length, 2);

  const heldRow = queue.getById(Number(held.lastInsertRowid));
  assert.equal(heldRow.status, 'partial');
  assert.equal(heldRow.verdict, 'partial');
  assert.equal(
    (typeof heldRow.terminal_reason === 'string' ? JSON.parse(heldRow.terminal_reason) : heldRow.terminal_reason).state,
    'COMMIT_HELD',
  );
  assert.ok(queue.getVerdictHistoryForRow(Number(held.lastInsertRowid)).some(event => (
    event.oldVerdict === 'failed'
      && event.newVerdict === 'partial'
      && event.correctionReason === 'out_of_order_log_write'
  )));

  const genericRow = queue.getById(Number(generic.lastInsertRowid));
  const genericReason = typeof genericRow.terminal_reason === 'string'
    ? JSON.parse(genericRow.terminal_reason)
    : genericRow.terminal_reason;
  assert.equal(genericRow.verdict, 'failed');
  assert.equal(genericReason.headline, 'Failed: exited 1');
});

test('restart at the retry cap repairs the recoverable pause without incrementing again', () => {
  const { id, row } = enqueueAndClaim('retry cap restart');
  const db = queue.getDb();
  db.prepare(`
    UPDATE prompts
       SET launch_state = 'paused_launch_failed',
           launch_stage = 'spawn_retry_exhausted',
           launch_stage_started_at = ?,
           launch_failure_count = 3,
           metadata = ?
     WHERE id = ?
  `).run(
    '2026-07-29T12:55:00.000Z',
    JSON.stringify({
      launchRetry: {
        attempt: 3,
        maxAttempts: 3,
        failedAt: '2026-07-29T12:55:00.000Z',
        state: 'paused_launch_failed',
      },
    }),
    id,
  );

  const resumed = queue.recordLaunchAttemptFailure(id, 'spawn failed at cap', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    maxAttempts: 3,
    now: new Date('2026-07-29T12:56:00.000Z'),
  });
  assert.equal(resumed.resumeTerminalization, true);
  assert.equal(resumed.terminalized, true);
  const terminal = queue.getById(id);
  assert.equal(terminal.status, 'launch_failed');
  assert.equal(terminal.verdict, null);
  assert.equal(terminal.launch_failure_count, 3);
  assert.equal(terminal.verdict_write_seq, 0);

  const duplicate = queue.recordLaunchAttemptFailure(id, 'late cap duplicate', {
    launchAttemptId: row.launch_attempt_id,
    claimedBy: row.claimed_by,
    maxAttempts: 3,
  });
  assert.equal(duplicate.changed, false);
  assert.equal(queue.getById(id).launch_failure_count, 3);
  assert.equal(queue.getById(id).verdict_write_seq, 0);
});

test('startup reconciliation repairs ownerless paused launching rows and their attempt fence', () => {
  const { id, row } = enqueueAndClaim('legacy-paused-launching-reconcile');
  const db = queue.getDb();
  db.prepare(`
    UPDATE prompts
       SET launch_state = 'paused_launch_failed',
           launch_stage = 'spawn_retry_exhausted',
           launch_stage_deadline_at = '2026-08-27T12:10:00.000Z',
           owner_pid = 0,
           owner_session_id = NULL,
           launch_failure_count = 3,
           hard_provisioning_failure_streak = 3,
           metadata = ?
     WHERE id = ?
  `).run(JSON.stringify({
    launchRetry: { attempt: 3, maxAttempts: 3, state: 'paused_launch_failed' },
    needsYou: { kind: 'paused_launch_failed' },
  }), id);

  const result = queue.reconcilePausedLaunchFailures({
    isProcessLive: () => false,
    now: new Date('2026-08-27T12:11:00.000Z'),
  });
  assert.equal(result.repaired.includes(id), true, JSON.stringify(result));
  const repaired = queue.getById(id);
  assert.equal(repaired.status, 'launch_failed');
  assert.equal(repaired.launch_state, 'paused_launch_failed');
  assert.equal(repaired.launch_stage, 'spawn_retry_exhausted');
  assert.equal(repaired.launch_stage_deadline_at, null);
  assert.equal(repaired.owner_pid, null);
  assert.equal(repaired.owner_session_id, null);
  assert.equal(repaired.claimed_by, null);
  assert.equal(repaired.launch_attempt_id, null);
  assert.equal(repaired.prompt_number, row.prompt_number);
  assert.equal(queue.getLaunchAttemptRecord(id, row.launch_attempt_id).state, 'launch_released');
});

test('queue and Needs You projections agree that an ownerless paused launch is retryable, not launching', async () => {
  const project = `paused-projection-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #6758 — paused projection', null, 'failed');
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'launching', verdict = NULL,
           launch_state = 'paused_launch_failed',
           launch_stage = 'spawn_retry_exhausted',
           owner_pid = 0, owner_session_id = NULL,
           metadata = ?
     WHERE id = ?
  `).run(JSON.stringify({
    launchRetry: {
      attempt: 3,
      maxAttempts: 3,
      state: 'paused_launch_failed',
      failureReason: 'event-loop pressure was not the hard failure',
      failureStage: 'process_spawn',
    },
    needsYou: { kind: 'paused_launch_failed' },
  }), id);
  const row = queue.getById(id);
  const { normalizeQueueProjectionRow } = await import('../src/queue-projection-normalizer.js');
  const { buildNeedsYouInventory } = await import('../src/needs-you.js');
  const projected = normalizeQueueProjectionRow(row);
  assert.equal(projected.status, 'launch_failed');
  assert.equal(projected.placementStatus, 'launch_failed');
  const inventory = buildNeedsYouInventory({ rows: [row] });
  const decision = inventory.needsYou.find(item => item.queueRowId === id);
  assert.ok(decision, JSON.stringify(inventory));
  assert.equal(decision.kind, 'launch_preparation_action');
  assert.equal(decision.metadata.retryAttempt, 3);
  assert.equal(decision.actions[0].type, 'retry');
});

test('verified live process is adopted and never converted into a retry', async () => {
  const { id, row } = enqueueAndClaim('live adoption');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 150)'], {
    windowsHide: true,
  });
  queue.recordLifecycleOwnerWriteAhead(id, {
    pid: child.pid,
    sessionId: `live-adoption-q${id}`,
    launchAttemptId: row.launch_attempt_id,
    now: new Date('2026-07-29T13:00:00.000Z'),
  });
  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 1,
    now: new Date('2026-07-29T13:10:00.000Z').getTime(),
    hasLiveProcess: () => true,
    cleanupLease: () => ({ cleaned: false, reason: 'self-owned-lock', pid: child.pid }),
  });
  assert.ok(recovered.ignored.includes(id));
  assert.equal(queue.getById(id).launch_failure_count, 0);
  assert.equal(queue.markLaunchRunning(id, {
    pid: child.pid,
    sessionId: `live-adoption-q${id}`,
    runner: 'test',
    launchAttemptId: row.launch_attempt_id,
  }), true);
  assert.equal(queue.getById(id).status, 'running');
  await new Promise((resolve) => child.once('exit', resolve));
});
