// #7835a — a WORKTREE_QUARANTINED row can never be silently stranded, and an
// operator can always clear one.
//
// Reconstructs q11608 (#7142): finalizing_blocked since 2026-09-05T02:28:52Z,
// terminal_reason WORKTREE_QUARANTINED retryable:false naming pid 50304
// (node.exe) and pid 48408 (codex.exe) in dependency-pool slot 4, a stale
// launch-deadline launch_stage_reason, no run commit.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from './helpers/sqlite.mjs';

// Every module below may reach queue.js transitively; point Orbit's config dir
// at a throwaway directory BEFORE any of them load.
const CONFIG_DIR = join(tmpdir(), `orbit-7835a-${randomUUID()}`);
mkdirSync(CONFIG_DIR, { recursive: true });
const PREVIOUS_CONFIG_DIR = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = CONFIG_DIR;
after(() => {
  if (PREVIOUS_CONFIG_DIR == null) delete process.env.ORBIT_CONFIG_DIR; else process.env.ORBIT_CONFIG_DIR = PREVIOUS_CONFIG_DIR;
  try { rmSync(CONFIG_DIR, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 }); } catch { /* best effort */ }
});

const { ensureRunLifecycleSchema } = await import('../src/worktree-run-isolation.js');
const { createProcessIdentity } = await import('../src/modules/release-self-build.js');
const {
  QUARANTINE_RECHECK_OUTCOMES,
  captureBlockingProcessIdentities,
  evaluateBlockedRowCancellation,
  holdingReasonForRow,
  parseQuarantineHold,
  recheckQuarantinedRow,
  recheckQuarantinedRows,
} = await import('../src/quarantined-row-recovery.js');
const { overlayQueuePublicationStatus } = await import('../src/status-queue-projection.js');
const { fenceUnregisteredLaunchChild } = await import('../src/spawn/spawn-claude-code.js');

const HOST = 'test-host:win32';
const SLOT_PATH = 'C:\\Orbit\\.worktrees\\dependency-pool\\slot-4';
const LEGACY_REASON = `Dependency pool slot 4 NOT returned: live process rooted in ${SLOT_PATH}: pid 50304 (node.exe), pid 48408 (codex.exe).`;
const DEADLINE_REASON = 'Project orbit launch q11608 exceeded the 180000ms deadline during worktree-provisioning-and-process-registration:orbit#11608.';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT, error TEXT,
    terminal_reason TEXT, completed_at TEXT, launch_stage_reason TEXT, metadata TEXT,
    prompt_number TEXT, authoritative_prompt_number TEXT, launch_attempt_id TEXT,
    run_commit_hash TEXT, commit_verified_hash TEXT, integrated_commit_hash TEXT,
    reported_commit_hash TEXT
  )`);
  ensureRunLifecycleSchema(db);
  return db;
}

function identityEvidence(pid, command, startedAt) {
  return { pid, command, startedAt, identity: createProcessIdentity(pid, startedAt, HOST), hostIdentity: HOST, platform: 'win32' };
}

function insertQuarantinedRow(db, {
  id = 11608,
  blockingProcesses = null,
  slotOwner = id,
  releasedFrom = null,
  slotState = 'cleanup-pending',
  runCommit = null,
  slotId = 4,
  worktreePath = SLOT_PATH,
} = {}) {
  const holdReason = `Dependency pool slot ${slotId} NOT returned: live process rooted in ${worktreePath}: ${
    (blockingProcesses || [{ pid: 50304, command: 'node.exe' }, { pid: 48408, command: 'codex.exe' }])
      .map(proc => `pid ${proc.pid} (${proc.command})`).join(', ')}.`;
  const terminalReason = {
    state: 'WORKTREE_QUARANTINED',
    reason: holdReason,
    retryable: false,
    ...(blockingProcesses ? { evidence: { blockingProcesses, quarantinedAt: '2026-09-05T02:28:52.866Z' } } : {}),
  };
  db.prepare(`INSERT INTO prompts (id, project, content, status, error, terminal_reason, completed_at,
      launch_stage_reason, metadata, prompt_number, authoritative_prompt_number, run_commit_hash)
    VALUES (?, 'orbit', '[Orbit] Prompt #7142 — Dispatch target-card pill alignment cleanup', 'finalizing_blocked', ?, ?,
      '2026-09-05T02:28:52.864Z', ?, '{}', '7142', '7142', ?)`)
    .run(id, holdReason, JSON.stringify(terminalReason), DEADLINE_REASON, runCommit);
  const now = '2026-09-05T02:28:52.866Z';
  db.prepare(`INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, created_at, updated_at)
    VALUES (?, 'orbit', 'orphaned', ?, ?, ?)`)
    .run(id, JSON.stringify({
      slug: 'orbit', queueRowId: id, runToken: `run-${id}`, runBranch: `run/q${id}`,
      baselineCommit: 'c0dd1bde4e0098ed68b99d4ccc0e93513d5cfbd3', worktreePath, slotId,
    }), now, now);
  db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, owner_queue_row_id,
      released_from_queue_row_id, last_error, created_at, updated_at)
    VALUES ('orbit', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(slotId, worktreePath, slotState, slotOwner, releasedFrom, holdReason, now, now);
  return id;
}

function rowOf(db, id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}
function slotOf(db, slotId = 4) {
  return db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = ?").get(slotId);
}

// A process table the identity inspector (inspectOwnedProcessTree, #7507)
// enumerates exactly as it would on the host.
function processTable(rows) {
  return async (_platform, _rootPid) => rows.map(row => ({ pgid: null, parentPid: 1, ...row }));
}
const noProbe = async () => { throw new Error('PID-only probe must not be used when identity was recorded'); };
const cleanSlot = async () => ({ processes: [], diagnostics: [] });

test('#7835a — quarantined row whose blocking processes are gone becomes actionable and is NOT launched', async () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db, {
    blockingProcesses: [
      identityEvidence(50304, 'node.exe', '2026-09-05T02:21:30.000Z'),
      identityEvidence(48408, 'codex.exe', '2026-09-05T02:21:31.000Z'),
    ],
  });
  const scanned = [];
  const result = await recheckQuarantinedRow({
    db,
    row: rowOf(db, id),
    platform: 'win32',
    enumerateProcesses: processTable([{ pid: 4, startedAt: '2026-09-23T08:00:00.000Z' }]),
    probeProcess: noProbe,
    detectWorktreeProcesses: async (options) => { scanned.push(options.worktreePath); return cleanSlot(); },
  });
  assert.equal(result.released, true);
  assert.equal(result.outcome, QUARANTINE_RECHECK_OUTCOMES.RELEASED);
  assert.deepEqual(scanned, [SLOT_PATH], 'the slot itself is re-scanned before it is returned');
  const row = rowOf(db, id);
  assert.equal(row.status, 'finalizing_blocked', 'status is unchanged: the recheck never launches a row');
  assert.equal(row.launch_attempt_id, null);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.state, 'WORKTREE_QUARANTINED');
  assert.equal(reason.retryable, true, 'operator-actionable (retry or cancel)');
  assert.equal(reason.evidence.recheck.outcome, 'released');
  const slot = slotOf(db);
  assert.equal(slot.state, 'cleanup-pending', 'returned for repair, never straight to available');
  assert.equal(slot.owner_queue_row_id, null);
  assert.equal(slot.released_from_queue_row_id, id);
  assert.match(holdingReasonForRow(row), /Those processes have ended and the slot was returned for repair/);
  db.close();
});

test('#7865 — expired-login re-queue quarantined by its Electron test workers stays operator-actionable', async () => {
  // q12453 was running, paused on an expired Claude login, re-queued, then
  // quarantined when Electron workers from its test suite still held slot 1.
  const db = makeDb();
  const worktreePath = 'C:\\Orbit\\.worktrees\\dependency-pool\\slot-1';
  const id = insertQuarantinedRow(db, {
    id: 12453,
    slotId: 1,
    worktreePath,
    blockingProcesses: [identityEvidence(46888, 'electron.exe', '2026-09-24T23:26:00.000Z')],
  });
  db.prepare('UPDATE prompts SET metadata = ?, launch_stage_reason = NULL WHERE id = ?')
    .run(JSON.stringify({ claudeAuthExpiredMidRun: { state: 'CLAUDE_AUTH_EXPIRED_MID_RUN' } }), id);
  const stillLive = await recheckQuarantinedRow({
    db, row: rowOf(db, id), platform: 'win32',
    enumerateProcesses: processTable([{ pid: 46888, startedAt: '2026-09-24T23:26:00.000Z' }]),
    probeProcess: noProbe,
    detectWorktreeProcesses: async () => { throw new Error('live worker must retain the slot'); },
  });
  assert.equal(stillLive.outcome, QUARANTINE_RECHECK_OUTCOMES.STILL_BLOCKED);
  assert.equal(slotOf(db, 1).owner_queue_row_id, id);

  const gone = await recheckQuarantinedRow({
    db, row: rowOf(db, id), platform: 'win32',
    enumerateProcesses: processTable([]), probeProcess: noProbe,
    detectWorktreeProcesses: async ({ worktreePath: scannedPath }) => {
      assert.equal(scannedPath, worktreePath);
      return cleanSlot();
    },
  });
  assert.equal(gone.outcome, QUARANTINE_RECHECK_OUTCOMES.RELEASED);
  assert.equal(slotOf(db, 1).state, 'cleanup-pending');
  assert.equal(slotOf(db, 1).released_from_queue_row_id, id);
  const row = rowOf(db, id);
  assert.equal(row.status, 'finalizing_blocked');
  assert.equal(row.launch_attempt_id, null, 'the recheck never auto-launches a paused run');
  assert.match(overlayQueuePublicationStatus({ slug: 'orbit' }, [row]).current_prompt.waitingReason, /Electron workers|electron\.exe|quarantined/i);
  const gitCalls = [];
  const cancellation = await evaluateBlockedRowCancellation({
    db, row, projectRoot: 'C:\\Orbit',
    runGit: async (_cwd, args) => {
      gitCalls.push(args.join(' '));
      return args[0] === 'rev-parse'
        ? { ok: false, status: 1, stdout: '' }
        : { ok: true, status: 0, stdout: '' };
    },
  });
  assert.equal(cancellation.allowed, true);
  assert.deepEqual(gitCalls, [
    'rev-parse --verify --quiet refs/heads/run/q12453',
    'status --porcelain --untracked-files=normal',
  ]);
  db.close();
});

test('#7865 — a baseline, log-only receipts, and foreign-branch receipts do not invent saved task work', async () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db, { id: 12453, slotOwner: 12500, slotState: 'owned' });
  db.exec(`CREATE TABLE prompt_run_commits (queue_row_id INTEGER, commit_hash TEXT, baseline_commit TEXT, run_branch TEXT);
    CREATE TABLE prompt_commit_ownership (queue_row_id INTEGER, commit_hash TEXT);
    CREATE TABLE run_integration_transactions (queue_row_id INTEGER, run_commit_hash TEXT,
      integrated_commit_hash TEXT, integration_method TEXT, state_authority TEXT)`);
  const baseline = 'c0dd1bde4e0098ed68b99d4ccc0e93513d5cfbd3';
  const logOnly = 'a'.repeat(40);
  const foreign = 'b'.repeat(40);
  for (const [hash, branch] of [[baseline, 'run/q12453'], [logOnly, 'run/q12453'], [foreign, 'run/q55181']]) {
    db.prepare('INSERT INTO prompt_run_commits VALUES (?, ?, ?, ?)').run(id, hash, baseline, branch);
    db.prepare('INSERT INTO prompt_commit_ownership VALUES (?, ?)').run(id, hash);
  }
  db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = ?').run(foreign, id);
  db.prepare('INSERT INTO run_integration_transactions VALUES (?, ?, ?, ?, ?)')
    .run(id, logOnly, 'c'.repeat(40), 'ignored_log_only', 'log');
  const gitCalls = [];
  const runGit = async (_cwd, args) => {
    gitCalls.push(args.join(' '));
    if (args[0] === 'show') return { ok: true, stdout: 'COMPLETION_LOG.md\nCOMPLETION_LOG.archive.md\n' };
    return { ok: false, status: 1, stdout: '' };
  };
  const allowed = await evaluateBlockedRowCancellation({ db, row: rowOf(db, id), projectRoot: 'C:\\Orbit', runGit });
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));
  assert.ok(gitCalls.some(call => call.includes(logOnly)));
  assert.ok(!gitCalls.some(call => call.includes(foreign)), 'receipts for another branch are ignored');

  db.prepare("UPDATE run_integration_transactions SET integration_method = 'normal' WHERE queue_row_id = ?").run(id);
  const foreignRefused = await evaluateBlockedRowCancellation({
    db, row: rowOf(db, id), projectRoot: 'C:\\Orbit',
    runGit: async (_cwd, args) => args[0] === 'show' && args.at(-1) !== foreign
      ? { ok: true, stdout: 'COMPLETION_LOG.md\n' }
      : { ok: false, status: 1, stdout: '' },
  });
  assert.equal(foreignRefused.allowed, false, 'without an ignored-log integration record, a foreign receipt stays protected');
  assert.ok(foreignRefused.evidence.commits.includes(foreign));
  db.prepare("UPDATE run_integration_transactions SET integration_method = 'ignored_log_only' WHERE queue_row_id = ?").run(id);

  db.prepare('INSERT INTO prompt_run_commits VALUES (?, ?, ?, ?)').run(id, 'd'.repeat(40), baseline, 'run/q12453');
  const refused = await evaluateBlockedRowCancellation({
    db, row: rowOf(db, id), projectRoot: 'C:\\Orbit',
    runGit: async (_cwd, args) => args[0] === 'show'
      ? { ok: false, status: 1, stdout: '' }
      : { ok: false, status: 1, stdout: '' },
  });
  assert.equal(refused.allowed, false, 'an unreadable or unknown task commit stays protected');
  assert.match(refused.reason, /committed work/);
  db.close();
});

test('#7835a — quarantined row whose blocking processes are still alive stays quarantined', async () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db, {
    blockingProcesses: [identityEvidence(48408, 'codex.exe', '2026-09-05T02:21:31.000Z')],
  });
  const result = await recheckQuarantinedRow({
    db,
    row: rowOf(db, id),
    platform: 'win32',
    enumerateProcesses: processTable([{ pid: 48408, startedAt: '2026-09-05T02:21:31.000Z' }]),
    probeProcess: noProbe,
    detectWorktreeProcesses: async () => { throw new Error('slot must not be scanned while a blocker is alive'); },
  });
  assert.equal(result.released, false);
  assert.equal(result.outcome, QUARANTINE_RECHECK_OUTCOMES.STILL_BLOCKED);
  const row = rowOf(db, id);
  assert.equal(row.status, 'finalizing_blocked');
  assert.equal(JSON.parse(row.terminal_reason).retryable, false);
  const slot = slotOf(db);
  assert.equal(slot.owner_queue_row_id, id, 'slot untouched while its blocker lives');
  assert.equal(slot.state, 'cleanup-pending');
  assert.match(holdingReasonForRow(row), /still running at the last check/);
  db.close();
});

test('#7835a — a PID reused by an unrelated process does not release the quarantine', async () => {
  // Identity recorded: the pid now carries a different start marker.
  const db = makeDb();
  const id = insertQuarantinedRow(db, {
    blockingProcesses: [identityEvidence(48408, 'codex.exe', '2026-09-05T02:21:31.000Z')],
  });
  const reused = await recheckQuarantinedRow({
    db,
    row: rowOf(db, id),
    platform: 'win32',
    enumerateProcesses: processTable([{ pid: 48408, startedAt: '2026-09-23T09:15:00.000Z' }]),
    probeProcess: noProbe,
    detectWorktreeProcesses: cleanSlot,
  });
  assert.equal(reused.released, false);
  assert.equal(reused.outcome, QUARANTINE_RECHECK_OUTCOMES.PID_REUSED);
  assert.equal(JSON.parse(rowOf(db, id).terminal_reason).retryable, false);
  assert.equal(slotOf(db).owner_queue_row_id, id);
  db.close();

  // Legacy q11608 evidence (pid + name only): a live process holding the pid
  // cannot be told apart from the original, so PID existence never decides it.
  const legacy = makeDb();
  const legacyId = insertQuarantinedRow(legacy);
  const probed = [];
  const result = await recheckQuarantinedRow({
    db: legacy,
    row: rowOf(legacy, legacyId),
    platform: 'win32',
    probeProcess: async (pid) => { probed.push(pid); return pid === 50304 ? { pid, name: 'svchost.exe' } : null; },
    detectWorktreeProcesses: cleanSlot,
  });
  assert.deepEqual(probed.sort(), [48408, 50304]);
  assert.equal(result.released, false);
  assert.equal(result.outcome, QUARANTINE_RECHECK_OUTCOMES.UNVERIFIABLE);
  assert.equal(JSON.parse(rowOf(legacy, legacyId).terminal_reason).retryable, false);
  legacy.close();
});

test('#7835a — the recheck never touches a slot that another run now owns, nor one with a live rooted process', async () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db, { slotOwner: 12435, slotState: 'owned' });
  const reassigned = await recheckQuarantinedRow({
    db, row: rowOf(db, id), platform: 'win32',
    probeProcess: async () => null,
    detectWorktreeProcesses: async () => { throw new Error('another run\'s slot must not be scanned for release'); },
  });
  assert.equal(reassigned.outcome, QUARANTINE_RECHECK_OUTCOMES.SLOT_REASSIGNED);
  assert.equal(slotOf(db).owner_queue_row_id, 12435);
  assert.equal(slotOf(db).state, 'owned');
  assert.equal(JSON.parse(rowOf(db, id).terminal_reason).retryable, false);
  assert.match(holdingReasonForRow(rowOf(db, id)), /reused by other runs/);
  db.close();

  const busy = makeDb();
  const busyId = insertQuarantinedRow(busy);
  const result = await recheckQuarantinedRow({
    db: busy, row: rowOf(busy, busyId), platform: 'win32',
    probeProcess: async () => null,
    detectWorktreeProcesses: async () => ({ processes: [{ pid: 777, command: 'node.exe' }], diagnostics: [] }),
  });
  assert.equal(result.outcome, QUARANTINE_RECHECK_OUTCOMES.SLOT_BUSY);
  assert.equal(slotOf(busy).owner_queue_row_id, busyId, 'a slot with a live rooted process is not returned');
  assert.equal(JSON.parse(rowOf(busy, busyId).terminal_reason).retryable, false);
  busy.close();
});

test('#7835a — recheckQuarantinedRows only reads quarantined finalizing_blocked rows and is idempotent', async () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db);
  db.prepare("INSERT INTO prompts (id, project, status, terminal_reason) VALUES (2, 'orbit', 'pending', NULL)").run();
  const options = { platform: 'win32', probeProcess: async () => ({ pid: 1 }), detectWorktreeProcesses: cleanSlot };
  const first = await recheckQuarantinedRows({ db, ...options });
  assert.equal(first.checked, 1);
  assert.deepEqual(first.released, []);
  const reasonAfterFirst = rowOf(db, id).terminal_reason;
  const second = await recheckQuarantinedRows({ db, ...options });
  assert.equal(second.results[0].persisted, false, 'an unchanged outcome is not rewritten');
  assert.equal(rowOf(db, id).terminal_reason, reasonAfterFirst);
  assert.equal(rowOf(db, 2).status, 'pending');
  db.close();
});

test('#7835a — quarantine evidence records identity at capture time, and legacy sentences still parse', async () => {
  const captured = await captureBlockingProcessIdentities([
    { pid: 50304, command: 'node.exe' },
    { pid: 48408, command: 'codex.exe' },
  ], {
    platform: 'win32',
    hostIdentity: HOST,
    startMarker: async (pid) => (pid === 50304 ? '2026-09-05T02:21:30.000Z' : null),
  });
  assert.deepEqual(captured[0], identityEvidence(50304, 'node.exe', '2026-09-05T02:21:30.000Z'));
  assert.equal(captured[1].identity, null, 'an unreadable marker records pid+command only');
  const parsed = parseQuarantineHold({ terminal_reason: JSON.stringify({ state: 'WORKTREE_QUARANTINED', reason: LEGACY_REASON, retryable: false }) });
  assert.deepEqual(parsed.blockingProcesses.map(proc => [proc.pid, proc.command, proc.identity]), [[50304, 'node.exe', null], [48408, 'codex.exe', null]]);
  assert.equal(parsed.slotId, 4);
  assert.equal(parsed.worktreePath, SLOT_PATH);
  const spine = readFileSync(new URL('../src/worktree-recovery-spine.js', import.meta.url), 'utf8');
  assert.match(spine, /blockerEvidence = await captureBlockerIdentities\(blockingProcesses\)/);
});

test('#7835a — cancelling a finalizing_blocked row: no commit succeeds, attributable commit or unpublished branch is refused with a reason', async () => {
  const db = makeDb();
  const cleanId = insertQuarantinedRow(db, { slotOwner: 12435, slotState: 'owned' });
  const gitCalls = [];
  const runGit = async (cwd, args) => {
    gitCalls.push(args.join(' '));
    if (args[0] === 'rev-parse') return { ok: false, status: 1, stdout: '' };
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const allowed = await evaluateBlockedRowCancellation({ db, row: rowOf(db, cleanId), projectRoot: 'C:\\Orbit', runGit });
  assert.equal(allowed.applies, true);
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));
  assert.deepEqual(gitCalls, ['rev-parse --verify --quiet refs/heads/run/q11608'], 'reassigned slot is not inspected as this row\'s work');
  db.close();

  const committed = makeDb();
  const committedId = insertQuarantinedRow(committed, { runCommit: 'abc1234def5678' });
  const refused = await evaluateBlockedRowCancellation({ db: committed, row: rowOf(committed, committedId), projectRoot: 'C:\\Orbit', runGit });
  assert.equal(refused.allowed, false);
  assert.match(refused.reason, /committed work \(abc1234def56\)/);
  committed.close();

  const transactionDb = makeDb();
  const transactionId = insertQuarantinedRow(transactionDb, { slotOwner: 12435, slotState: 'owned' });
  transactionDb.exec(`CREATE TABLE run_integration_transactions (
    queue_row_id INTEGER PRIMARY KEY, run_commit_hash TEXT, integrated_commit_hash TEXT
  )`);
  transactionDb.prepare('INSERT INTO run_integration_transactions (queue_row_id, run_commit_hash) VALUES (?, ?)')
    .run(transactionId, 'def5678abc1234');
  const transactionRefused = await evaluateBlockedRowCancellation({
    db: transactionDb, row: rowOf(transactionDb, transactionId), projectRoot: 'C:\\Orbit', runGit,
  });
  assert.equal(transactionRefused.allowed, false);
  assert.match(transactionRefused.reason, /committed work \(def5678abc12\)/);
  transactionDb.close();

  const branch = makeDb();
  const branchId = insertQuarantinedRow(branch, { slotOwner: null, slotState: 'available' });
  const branchRefused = await evaluateBlockedRowCancellation({
    db: branch, row: rowOf(branch, branchId), projectRoot: 'C:\\Orbit',
    runGit: async (_cwd, args) => (args[0] === 'rev-parse' ? { ok: true, status: 0, stdout: 'f00d' } : { ok: true, status: 0, stdout: '2\n' }),
  });
  assert.equal(branchRefused.allowed, false);
  assert.match(branchRefused.reason, /run\/q11608 holds 2 unpublished commit/);
  branch.close();

  const dirty = makeDb();
  const dirtyId = insertQuarantinedRow(dirty);
  const dirtyRefused = await evaluateBlockedRowCancellation({
    db: dirty, row: rowOf(dirty, dirtyId), projectRoot: 'C:\\Orbit',
    runGit: async (_cwd, args) => (args[0] === 'rev-parse' ? { ok: false, status: 1 } : { ok: true, status: 0, stdout: ' M src/app.js\n' }),
  });
  assert.equal(dirtyRefused.allowed, false);
  assert.match(dirtyRefused.reason, /uncommitted change/);
  dirty.close();

  const other = await evaluateBlockedRowCancellation({ db: makeDb(), row: { id: 1, status: 'running' } });
  assert.equal(other.applies, false, 'other statuses keep their existing cancel behaviour');
});

test('#7835a — the cancel surfaces accept an eligible finalizing_blocked row and refuse otherwise', () => {
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const cancel = mcp.slice(mcp.indexOf("if (name === 'orbit_cancel_prompt')"), mcp.indexOf('// ── orbit_set_onboarding_milestone'));
  assert.match(cancel, /entry\.status === 'finalizing_blocked'[\s\S]*evaluateBlockedRowCancellation/);
  assert.match(cancel, /is blocked and was not cancelled: \$\{blockedCancellation\.reason\}/);
  assert.match(cancel, /&& !blockedCancellation\?\.allowed\)/);
  assert.match(cancel, /entry\.status === 'finalizing_blocked'\s*\? false\s*:\s*await _mcpMarkSupersededIfRealCommit/);
  const routes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const route = routes.slice(routes.indexOf("app.post('/queue/:project/:id/cancel'"), routes.indexOf("app.post('/queue/:project/:id/stop-process'"));
  assert.ok(route.indexOf('evaluateBlockedRowCancellation') < route.indexOf('markCancelledByUser'), 'refusal is decided before anything is written');
  assert.match(route, /res\.status\(409\)\.json\(\{ ok: false, cancelled: false, error: blockedCancellation\.reason/);
  assert.match(route, /entry\.status === 'finalizing_blocked'\s*\? false\s*:\s*await markQueueRouteSupersededIfRealCommit/);
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /terminalReason\?\.state === 'WORKTREE_QUARANTINED'[\s\S]*pdQueueCancelItem/);
  assert.match(dashboard, /Cancel is available when this row has no saved work/);
});

test('#7835a — a finalizing_blocked row with no commit really cancels through the queue writer', async () => {
  const queue = await import('../src/queue.js');
  await queue.initQueue();
  const qdb = queue.getDb();
  ensureRunLifecycleSchema(qdb);
  const info = qdb.prepare(`INSERT INTO prompts (project, content, status, error, terminal_reason, verdict, verdict_source, report_status, started_at)
    VALUES ('orbit', '[Orbit] Prompt #7142 — pill alignment', 'finalizing_blocked', ?, ?, 'partial', 'inferred', 'Partial', '2026-09-05 01:37:06')`)
    .run(LEGACY_REASON, JSON.stringify({ state: 'WORKTREE_QUARANTINED', reason: LEGACY_REASON, retryable: false }));
  const id = Number(info.lastInsertRowid);
  const row = qdb.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const decision = await evaluateBlockedRowCancellation({ db: qdb, row, projectRoot: null });
  assert.equal(decision.allowed, true, JSON.stringify(decision));
  queue.markCancelledByUser(id);
  const cancelled = qdb.prepare('SELECT status, verdict, cancelled_by_user FROM prompts WHERE id = ?').get(id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.verdict, 'cancelled');
  assert.equal(cancelled.cancelled_by_user, 1);
});

test('#7853 — local orbit_cancel_prompt uses the same saved-work guard', async () => {
  const queue = await import('../src/queue.js');
  const { createToolExecutor } = await import('../src/tools.js');
  await queue.initQueue();
  const db = queue.getDb();
  const execute = createToolExecutor({ projects: { orbit: { path: CONFIG_DIR } } });
  const insert = db.prepare(`INSERT INTO prompts (project, content, status, terminal_reason, run_commit_hash)
    VALUES ('orbit', 'quarantined row', 'finalizing_blocked', ?, ?)`);
  const reason = JSON.stringify({ state: 'WORKTREE_QUARANTINED', reason: LEGACY_REASON, retryable: false });
  const workless = Number(insert.run(reason, null).lastInsertRowid);
  const cancelled = await execute('orbit_cancel_prompt', { project: 'orbit', prompt_id: workless });
  assert.equal(cancelled.cancelled, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(workless).status, 'cancelled');
  const committed = Number(insert.run(reason, 'a'.repeat(40)).lastInsertRowid);
  const refused = await execute('orbit_cancel_prompt', { project: 'orbit', prompt_id: committed });
  assert.equal(refused.cancelled, false);
  assert.match(refused.message, /committed work/);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(committed).status, 'finalizing_blocked');
});

test('#7835a — waitingReason reflects the latest holding transition, not the stale launch-deadline message', () => {
  const db = makeDb();
  const id = insertQuarantinedRow(db);
  const row = rowOf(db, id);
  db.close();
  const status = overlayQueuePublicationStatus({ slug: 'orbit', code_status: 'idle', current_prompt: null }, [row]);
  const reason = status.current_prompt.waitingReason;
  assert.doesNotMatch(reason, /deadline/i);
  assert.equal(reason, 'Its worktree slot was quarantined because other processes were still running in it (pid 50304 node.exe, pid 48408 codex.exe).');
  assert.equal(status.waiting_prompts[0].waitingReason, reason);

  // Other statuses keep their precedence: a retrying row still reports its
  // launch-stage reason.
  const retrying = overlayQueuePublicationStatus({ slug: 'orbit' }, [{ id: 9, project: 'orbit', status: 'retrying', content: 'x', metadata: '{}', launch_stage_reason: DEADLINE_REASON, error: 'older' }]);
  assert.equal(retrying.current_prompt.waitingReason, DEADLINE_REASON);
  // A non-quarantine blocked row reports its own terminal headline.
  assert.equal(holdingReasonForRow({ status: 'finalizing_blocked', launch_stage_reason: DEADLINE_REASON, terminal_reason: JSON.stringify({ state: 'INTEGRATION_CONFLICT', headline: 'Integration conflict on src/a.js' }) }), 'Integration conflict on src/a.js');
});

test('#7835a regression — a late agent registration after the launch deadline cannot outlive the released attempt', async () => {
  const killed = [];
  const jobCloses = [];
  const child = { pid: 40096 };
  const claim = {
    rowId: 11608, sessionId: 'orbit--q11608', child, spawned: false, released: true,
    closeProcessTreeJob: async (reason) => { jobCloses.push(reason); },
  };
  const active = new Map([['orbit--q11608', { pid: null }]]);
  const deps = {
    activeCodeProcesses: active,
    killProcessTreeAndWait: async (pid, handle) => { killed.push({ pid, sameHandle: handle === child }); return true; },
    killSpawnOrphan: () => { throw new Error('root-only kill must not be needed when the tree kill succeeds'); },
  };
  // The deadline fences first; the registration failure that follows (the
  // late runner's markLaunchRunning now loses the CAS) and the outer catch
  // share the same termination rather than re-signalling a possibly reused pid.
  const [first, second] = await Promise.all([
    fenceUnregisteredLaunchChild(claim, { label: 'project launch deadline', ...deps }),
    fenceUnregisteredLaunchChild(claim, { label: 'prompt #11608 process-registration-failure', ...deps }),
  ]);
  assert.equal(first, second);
  assert.deepEqual(killed, [{ pid: 40096, sameHandle: true }], 'the exact child handle, once');
  assert.deepEqual(jobCloses, ['unregistered-child-fence:project launch deadline'], 'descendants die with the job even if their parent went first');
  assert.equal(first.treeTerminated, true);
  assert.equal(active.has('orbit--q11608'), false);

  const unproven = { rowId: 11608, sessionId: 'orbit--q11608', child: { pid: 40096 }, spawned: false };
  let attempts = 0;
  const firstFence = await fenceUnregisteredLaunchChild(unproven, {
    killProcessTreeAndWait: async () => { attempts += 1; return false; },
    killSpawnOrphan: () => {},
  });
  assert.equal(firstFence.treeTerminated, false);
  const secondFence = await fenceUnregisteredLaunchChild(unproven, {
    killProcessTreeAndWait: async () => { attempts += 1; return true; },
  });
  assert.equal(secondFence.treeTerminated, true);
  assert.equal(attempts, 2, 'an unproven termination must remain retryable');

  const registered = { ...claim, spawned: true, unregisteredChildFence: undefined };
  const kept = await fenceUnregisteredLaunchChild(registered, { ...deps, killProcessTreeAndWait: async () => { throw new Error('a registered agent must never be fenced'); } });
  assert.equal(kept.fenced, false);

  // Wiring: the deadline fences the exact tree before releasing the row;
  // an unproven fence preserves ownership for reconciliation.
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const deadline = server.slice(server.indexOf('async function _releaseProjectLaunchDeadline'), server.indexOf('function _settleDetachedProjectLaunch'));
  const releaseAt = deadline.indexOf('queueRecordLaunchAttemptFailure(numericRowId');
  const fenceAt = deadline.indexOf('await _fenceUnregisteredClaimChild(claim, `project launch deadline');
  assert.ok(fenceAt >= 0 && fenceAt < releaseAt, 'the exact child tree is fenced before release');
  assert.match(deadline, /child-termination-unproven/);
  assert.ok(deadline.indexOf('claim.retainLaunchOwnership = true;') < releaseAt);
  assert.doesNotMatch(server, /killSpawnOrphan\(claim\.sessionId \? activeCodeProcesses\.get\(claim\.sessionId\) : null, \{ label: `\$\{where\} \(launch timeout\)` \}\)/);
  assert.match(server, /await _fenceUnregisteredClaimChild\(claim, `\$\{where\} \(launch timeout\)`\)/);
  assert.match(server, /await _fenceUnregisteredClaimChild\(claim, where\);/);
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawn, /claim\.deadlineFencing/);
  assert.doesNotMatch(spawn, /killSpawnOrphan\(child, \{ label: `prompt #\$\{row\.id\} stale launch attempt` \}\)/);
  assert.match(spawn, /claim\.closeProcessTreeJob = _closeProcessTreeJob;/);
});
