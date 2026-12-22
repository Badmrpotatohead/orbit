// #7232 — a restart must ADOPT runs whose owner process is provably alive, not
// fail them. Canary evidence (2026-09-06): q11697 was mid-run with a live
// claude.exe when the operator restarted Orbit, and boot wrote it
// failed/startup-reset-stuck. `resetAllRunningOnStartup` back-dated the row's
// activity clock on the premise that no prior-session process can be alive, and
// `resetStuck` then failed it on a constant staleMs — while the zombie sweep
// seconds later found the same PID alive and retained it.
//
// The hole was evidence coverage, not the reset itself: the boot reconcile only
// consulted `active-pids.json`, and a crash restart routinely leaves live
// runners with no entry in that file. The durable owner tuple on the queue row
// (broker-granted owner pid, owner session id, launch attempt id) plus
// `agent_cli_processes.os_start_identity` is the same evidence the zombie sweep
// uses, and boot now consults it before any row's clock is back-dated.
//
// These tests use a real queue database and a fake registration (no real PTY
// and no real OS process): every liveness answer is injected through the
// `compareProcess` probe, exactly where the production wiring passes
// `compareExactRegisteredProcess`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-boot-adoption-7232-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: join(testDir, 'projects') }));

const queue = await import('../src/queue.js');
const {
  createAdoptedRunnerExitPoller,
  planStartupRunningRowAdoption,
  reconcileStartupPidRegistry,
} = await import('../src/startup-pid-registry-reconciliation.js');

await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const STALE_ISO = '2000-01-01T00:00:00.000Z';

/**
 * Register a running row the way a real launch does: the row carries the
 * broker-granted owner tuple and `agent_cli_processes` carries the exact OS
 * start identity. `active-pids.json` is deliberately NOT populated — that is
 * the crash-restart shape this prompt exists for.
 */
function registerRun(project, { pid, identity, number, exited = false, activityIso = STALE_ISO }) {
  const content = `[Orbit] Prompt #${number} — fake-PTY fixture\ncomplexity: low`;
  const id = queue.enqueue(project, content, null, 'pending');
  const sessionId = `${project}--q${id}`;
  const launchAttemptId = `attempt-${id}`;
  const anchorMs = Date.parse('2026-09-06T12:00:00.000Z');
  db.prepare(`
    UPDATE prompts
       SET status = 'running',
           prompt_number = ?,
           owner_pid = ?,
           owner_session_id = ?,
           launch_attempt_id = ?,
           state_entered_at = ?,
           started_at = ?,
           updated_at = ?,
           last_stream_activity_at = ?
     WHERE id = ?
  `).run(
    String(number),
    pid,
    sessionId,
    launchAttemptId,
    new Date(anchorMs).toISOString(),
    activityIso,
    activityIso,
    activityIso,
    id,
  );
  db.prepare(`
    INSERT INTO agent_cli_processes
      (queue_row_id, session_id, project, runner, pid, started_at_ms, os_start_identity, exited_at, exit_code)
    VALUES (?, ?, ?, 'claude', ?, ?, ?, ?, ?)
  `).run(
    id,
    sessionId,
    project,
    pid,
    anchorMs,
    identity,
    exited ? '2026-09-06 12:40:00.000' : null,
    exited ? 0 : null,
  );
  return { id, sessionId, launchAttemptId, pid, identity };
}

function rowOf(id) {
  return db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(id);
}

function historyOf(id, eventType) {
  return db.prepare(
    'SELECT * FROM prompt_verdict_history WHERE queue_row_id = ? AND event_type = ? ORDER BY id ASC',
  ).all(id, eventType);
}

async function bootReconcile(compareProcess) {
  const reconciliation = await reconcileStartupPidRegistry({
    db,
    registry: {},
    compareProcess,
  });
  queue.resetAllRunningOnStartup({
    warn: () => {},
    startupRunnerReconciliation: reconciliation,
  });
  queue.resetStuck({ startupRunnerReconciliation: reconciliation });
  return reconciliation;
}

// ── (a) live owner at boot → adopted, and its own later exit settles once ─────
test('(a) a live owner at boot is adopted, stays running, and its own report settles it exactly once', async () => {
  const project = `proj-a-${randomUUID()}`;
  const run = registerRun(project, { pid: 51_001, identity: '51001:boot-a', number: '7232a' });

  const reconciliation = await bootReconcile(async (pid, identity) => {
    assert.equal(pid, run.pid);
    assert.equal(identity, run.identity);
    return { verdict: 'alive', signal: 'pid-identity' };
  });

  assert.equal(reconciliation.adopted.length, 1);
  assert.equal(reconciliation.adopted[0].queueRowId, run.id);
  assert.equal(reconciliation.adopted[0].reason, 'running-row-exact-process-alive');
  assert.equal(reconciliation.adopted[0].source, 'running-row-durable-ownership');

  // The row must still be running — never failed, never back-dated into staleness.
  assert.equal(rowOf(run.id).status, 'running');
  assert.equal(rowOf(run.id).verdict, null);

  // The adoption is recorded with its evidence, once, across both boot passes.
  const adoptionEvents = historyOf(run.id, 'startup_runner_adoption');
  assert.equal(adoptionEvents.length, 1);
  assert.match(adoptionEvents[0].message, /pid 51001/);
  assert.match(adoptionEvents[0].message, new RegExp(run.sessionId));
  assert.match(adoptionEvents[0].message, /51001:boot-a/);
  assert.match(adoptionEvents[0].message, new RegExp(run.launchAttemptId));

  // The agent finishes normally and its own report settles the run. A `shipped`
  // grade would additionally require the publication writer gate to authorize a
  // real repository, which this sandbox has none of; `partial` exercises the
  // same terminal write through the agent's own report.
  const settled = queue.setVerdict(run.id, 'partial', {
    source: 'completion_log',
    evidence: { writer: 'agent-report' },
  });
  assert.equal(settled.changed, true);
  assert.equal(rowOf(run.id).status, 'partial');

  // The re-attached exit observer then sees the process end. It must not settle
  // the row a second time.
  const terminalBefore = historyOf(run.id, 'terminal_verdict').length;
  assert.equal(terminalBefore, 1);
  let settlements = 0;
  const poller = createAdoptedRunnerExitPoller({
    adoptions: reconciliation.adopted,
    compareProcess: async () => ({ verdict: 'ended', reason: 'pid-absent' }),
    onExit: async (adoption) => {
      const row = queue.getById(adoption.queueRowId);
      if (!row || row.status !== 'running') return true; // already settled by the agent's report
      settlements += 1;
      return true;
    },
  });
  const first = await poller.pollOnce();
  assert.deepEqual(first, { finalized: [run.id], remaining: 0 });
  const second = await poller.pollOnce();
  assert.deepEqual(second, { finalized: [], remaining: 0 });
  assert.equal(settlements, 0);
  assert.equal(historyOf(run.id, 'terminal_verdict').length, terminalBefore);
});

// ── (b) dead owner at boot → reset exactly as today ───────────────────────────
test('(b) a dead owner at boot is reset exactly as today', async () => {
  const project = `proj-b-${randomUUID()}`;
  const run = registerRun(project, { pid: 51_002, identity: '51002:boot-b', number: '7232b' });

  const reconciliation = await bootReconcile(async () => ({ verdict: 'ended', reason: 'pid-absent' }));

  assert.equal(reconciliation.adopted.length, 0);
  assert.equal(historyOf(run.id, 'startup_runner_adoption').length, 0);
  const row = rowOf(run.id);
  assert.notEqual(row.status, 'running');
  assert.equal(row.verdict, 'failed');
  assert.match(String(row.terminal_reason || ''), /startup-reset-stuck|startup-orphan-running-row/);
});

// ── (c) recycled pid → fail closed, reset ────────────────────────────────────
test('(c) a pid recycled by an unrelated process is not an owner: fail closed and reset', async () => {
  const project = `proj-c-${randomUUID()}`;
  const run = registerRun(project, { pid: 51_003, identity: '51003:boot-c', number: '7232c' });

  // The pid exists, but its start identity belongs to a different process. The
  // identity authority reports this as `pid-identity-replaced`.
  const reconciliation = await bootReconcile(async () => ({
    verdict: 'ended',
    reason: 'pid-identity-replaced',
  }));

  assert.equal(reconciliation.adopted.length, 0);
  const decision = reconciliation.decisions.find(item => item.queueRowId === run.id);
  assert.equal(decision.action, 'skip');
  assert.equal(decision.reason, 'pid-identity-replaced');
  assert.equal(historyOf(run.id, 'startup_runner_adoption').length, 0);
  assert.notEqual(rowOf(run.id).status, 'running');
  assert.equal(rowOf(run.id).verdict, 'failed');
});

test('(c2) an unprovable identity is never adopted, at the planner boundary', () => {
  const row = {
    id: 4242,
    project: 'orbit',
    status: 'running',
    verdict: null,
    owner_pid: 51_004,
    owner_session_id: 'orbit--q4242',
    launch_attempt_id: 'attempt-4242',
    state_entered_at: new Date(90_000).toISOString(),
  };
  const processRows = [{
    id: 7,
    queue_row_id: 4242,
    project: 'orbit',
    session_id: 'orbit--q4242',
    pid: 51_004,
    started_at_ms: 90_000,
    os_start_identity: '51004:boot-c2',
    exited_at: null,
    exit_code: null,
    exit_signal: null,
    reaped_at: null,
  }];

  assert.equal(planStartupRunningRowAdoption({ row, processRows }).action, 'probe');
  assert.equal(
    planStartupRunningRowAdoption({
      row,
      processRows,
      processComparison: { verdict: 'unknown', reason: 'probe-unavailable' },
    }).action,
    'skip',
  );
  // Wrong session on the process record: the row's owner is unbound, not alive.
  assert.equal(
    planStartupRunningRowAdoption({
      row,
      processRows: [{ ...processRows[0], session_id: 'orbit--q9999' }],
      processComparison: { verdict: 'alive', signal: 'pid-identity' },
    }).action,
    'skip',
  );
  // Wrong launch attempt on the row: the durable owner tuple is incomplete.
  assert.equal(
    planStartupRunningRowAdoption({
      row: { ...row, launch_attempt_id: null },
      processRows,
      processComparison: { verdict: 'alive', signal: 'pid-identity' },
    }).action,
    'skip',
  );
  assert.equal(
    planStartupRunningRowAdoption({
      row,
      processRows,
      processComparison: { verdict: 'alive', signal: 'pid-identity' },
    }).action,
    'adopt',
  );
});

// ── (d) crash restart: two live owners, one dead ─────────────────────────────
test('(d) a crash restart with two live owners and one dead resets exactly one and adopts two, without duplicate settlement', async () => {
  const project = `proj-d-${randomUUID()}`;
  const liveOne = registerRun(project, { pid: 52_001, identity: '52001:crash', number: '7232d1' });
  const liveTwo = registerRun(project, { pid: 52_002, identity: '52002:crash', number: '7232d2' });
  const deadOne = registerRun(project, { pid: 52_003, identity: '52003:crash', number: '7232d3' });

  // No clean shutdown ran: `active-pids.json` is empty and nothing recorded a
  // verified termination. Only the durable row/process evidence survives.
  const probes = [];
  const reconciliation = await bootReconcile(async (pid, identity) => {
    probes.push(pid);
    if (pid === deadOne.pid) return { verdict: 'ended', reason: 'pid-absent' };
    assert.ok([liveOne.pid, liveTwo.pid].includes(pid));
    assert.ok(identity.startsWith(String(pid)));
    return { verdict: 'alive', signal: 'pid-identity' };
  });

  const adoptedIds = reconciliation.adopted.map(item => item.queueRowId).sort();
  assert.deepEqual(adoptedIds, [liveOne.id, liveTwo.id].sort());

  assert.equal(rowOf(liveOne.id).status, 'running');
  assert.equal(rowOf(liveTwo.id).status, 'running');
  assert.notEqual(rowOf(deadOne.id).status, 'running');
  assert.equal(rowOf(deadOne.id).verdict, 'failed');

  assert.equal(historyOf(liveOne.id, 'startup_runner_adoption').length, 1);
  assert.equal(historyOf(liveTwo.id, 'startup_runner_adoption').length, 1);
  assert.equal(historyOf(deadOne.id, 'startup_runner_adoption').length, 0);
  assert.equal(historyOf(deadOne.id, 'terminal_verdict').length, 1);

  // A second boot pass over the same still-live processes must not append a
  // duplicate adoption event, and must not settle anything twice.
  await bootReconcile(async (pid) => (pid === deadOne.pid
    ? { verdict: 'ended', reason: 'pid-absent' }
    : { verdict: 'alive', signal: 'pid-identity' }));
  assert.equal(historyOf(liveOne.id, 'startup_runner_adoption').length, 1);
  assert.equal(historyOf(liveTwo.id, 'startup_runner_adoption').length, 1);
  assert.equal(historyOf(deadOne.id, 'terminal_verdict').length, 1);
  assert.equal(rowOf(liveOne.id).status, 'running');
  assert.equal(rowOf(liveTwo.id).status, 'running');
});

// ── the adoption evidence outranks a stale shutdown-interruption record ──────
test('a proven-live owner is adopted even when the previous shutdown recorded an accepted signal', async () => {
  const project = `proj-e-${randomUUID()}`;
  const run = registerRun(project, { pid: 53_001, identity: '53001:boot-e', number: '7232e' });

  const hasOwnershipTable = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'runner_process_ownership'",
  ).get();
  if (!hasOwnershipTable) {
    // The shutdown-interruption record lives in that table; without it there is
    // nothing to outrank and the adoption path is already covered by (a).
    return;
  }
  const columns = db.prepare('PRAGMA table_info(runner_process_ownership)').all().map(c => c.name);
  const values = {
    queue_row_id: run.id,
    ownership_state: 'terminated',
    pid: run.pid,
    termination_reason: 'shutdown',
    termination_evidence_json: JSON.stringify({ signalAccepted: true, signal: 'SIGTERM' }),
  };
  const present = Object.keys(values).filter(name => columns.includes(name));
  db.prepare(`
    INSERT OR REPLACE INTO runner_process_ownership (${present.join(', ')})
    VALUES (${present.map(() => '?').join(', ')})
  `).run(...present.map(name => values[name]));

  await bootReconcile(async () => ({ verdict: 'alive', signal: 'pid-identity' }));

  assert.equal(rowOf(run.id).status, 'running');
  assert.equal(rowOf(run.id).verdict, null);
  assert.equal(historyOf(run.id, 'startup_runner_adoption').length, 1);
});
