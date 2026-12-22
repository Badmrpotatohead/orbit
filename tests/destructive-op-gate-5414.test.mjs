import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The gate persists denials under ORBIT_CONFIG_DIR. Point it at a scratch
// directory before the gate (and paths.js) load so no test touches ~/.orbit.
const configDir = mkdtempSync(join(tmpdir(), 'orbit-destructive-gate-8474-'));
process.env.ORBIT_CONFIG_DIR = configDir;

const gate = await import('../src/destructive-op-gate.js');
const { destructiveOpDenialsPath } = await import('../src/paths.js');
const { createPluginAPI } = await import('../src/plugins/plugin-loader.js');
const { formatPendingAge } = await import('../src/modules/approval-presentation.js');
const {
  KNOWN_DESTRUCTIVE_OPS,
  classifyDbWriteSql,
  initDestructiveOpGate,
  listPendingDestructiveOps,
  pendingApprovalPayload,
  queueDestructiveOpApproval,
  rejectAllPendingDestructiveOps,
  requireDestructiveOpApproval,
  respondToDestructiveOp,
} = gate;

const require = createRequire(import.meta.url);
const triageManifest = require('../defaults/plugins/orbit-triage/manifest.json');

const INLINE_WAIT_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const events = [];
initDestructiveOpGate({ broadcastDeployEvent: (event) => events.push(event) });

let sequence = 0;
const uniqueDetails = (label) => ({ label, n: ++sequence });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function withFakeTimers(t) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => { mock.timers.reset(); rejectAllPendingDestructiveOps('server_restart'); });
}

function fingerprint(operation, details) {
  const stable = (value) => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
  };
  return `${operation}:${createHash('sha256').update(stable(details)).digest('hex')}`;
}

test('no registered operation carries a timeout', () => {
  for (const [operation, meta] of Object.entries(KNOWN_DESTRUCTIVE_OPS)) {
    assert.equal('defaultTimeout' in meta, false, `${operation} must not have a timeout`);
  }
  assert.equal('totalTimedOut' in gate.getDestructiveOpStats(), false);
});

test('pending destructive approvals persist without a timeout and are enumerable', async () => {
  let settle;
  const outcome = new Promise((resolve) => { settle = resolve; });
  const before = events.length;
  const approval = requireDestructiveOpApproval({
    operation: 'delete_file', description: 'Delete file: retained.txt', details: { path: 'retained.txt' }, source: { callerName: 'test' },
  }).then(settle);

  const pending = listPendingDestructiveOps();
  assert.equal(pending.length, 1);
  assert.match(pending[0].requestId, /^[a-f0-9]{32}$/);
  assert.ok(pending[0].requestedAt);
  assert.equal(events[before].type, 'destructive-op-pending');
  assert.equal(respondToDestructiveOp(pending[0].requestId, true).status, 'ok');
  assert.deepEqual(await outcome, { approved: true, reason: 'approved' });
  await approval;
});

test('(a) a pending request is still pending after fake timers advance 24h', async (t) => {
  withFakeTimers(t);
  const details = uniqueDetails('24h');
  const outcome = requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete 24h', details, source: {} });
  const [card] = listPendingDestructiveOps();
  mock.timers.tick(DAY_MS);
  assert.equal((await outcome).pending, true, 'the caller stopped waiting');
  const still = listPendingDestructiveOps();
  assert.equal(still.length, 1, 'but the card did not settle');
  assert.equal(still[0].requestId, card.requestId);
  // An identical call a day later joins the same card; no denial was stored because time passed.
  const retry = requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete 24h', details, source: {} });
  assert.equal(listPendingDestructiveOps().length, 1);
  assert.equal(listPendingDestructiveOps()[0].retryCount, 1);
  assert.equal(respondToDestructiveOp(card.requestId, true).status, 'ok', 'the operator can still answer a day-old card');
});

test('(b) the inline wait returns pending_approval and the card stays listed', async (t) => {
  withFakeTimers(t);
  const details = uniqueDetails('inline');
  const outcome = requireDestructiveOpApproval({
    operation: 'neon_query', description: 'Run Neon SQL query', details, source: { callerName: 'test' },
  });
  mock.timers.tick(INLINE_WAIT_MS);
  const result = await outcome;
  assert.equal(result.pending, true);
  assert.equal(result.approved, false);
  const payload = pendingApprovalPayload(result);
  assert.deepEqual(Object.keys(payload).sort(), ['message', 'operation', 'requestId', 'requestedAt', 'status']);
  assert.equal(payload.status, 'pending_approval');
  assert.equal(payload.operation, 'neon_query');
  assert.equal(payload.message, 'Waiting for approval on the Orbit dashboard. The operation runs when approved; call this tool again with the same arguments to get the result.');
  assert.doesNotMatch(JSON.stringify(payload), /timed out|rejected/i);
  const listed = listPendingDestructiveOps();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].requestId, payload.requestId);
});

test('an identical call while the card is pending shares it and raises no second card', async (t) => {
  withFakeTimers(t);
  const details = uniqueDetails('duplicate');
  const request = { operation: 'supabase_query', description: 'Run Supabase SQL query', details, source: {} };
  const first = requireDestructiveOpApproval(request);
  mock.timers.tick(INLINE_WAIT_MS);
  const firstResult = await first;
  const second = requireDestructiveOpApproval(request);
  mock.timers.tick(INLINE_WAIT_MS);
  const secondResult = await second;
  assert.equal(secondResult.pending, true);
  assert.equal(secondResult.requestId, firstResult.requestId);
  assert.equal(listPendingDestructiveOps().length, 1);
  assert.equal(listPendingDestructiveOps()[0].retryCount, 1);
});

test('(c) approving after the caller returned runs onApproved once and an identical call gets the stored result', async (t) => {
  withFakeTimers(t);
  const details = uniqueDetails('deferred');
  let executions = 0;
  const request = {
    operation: 'create_github_repo', description: 'Create GitHub repository: deferred', details, source: { callerName: 'test' },
    onApproved: async () => { executions++; return { created: `repo-${executions}` }; },
  };
  const first = requireDestructiveOpApproval(request);
  mock.timers.tick(INLINE_WAIT_MS);
  const pending = await first;
  assert.equal(pending.pending, true);
  assert.equal(executions, 0, 'nothing runs before approval');

  assert.equal(respondToDestructiveOp(pending.requestId, true).status, 'ok');
  await flush();
  assert.equal(executions, 1, 'the operation ran exactly once, after the caller returned');
  assert.equal(listPendingDestructiveOps().length, 0);

  const retried = await requireDestructiveOpApproval(request);
  assert.equal(retried.approved, true);
  assert.equal(retried.executed, true);
  assert.deepEqual(retried.result, { created: 'repo-1' });
  assert.equal(retried.fromStored, true);
  assert.equal(executions, 1, 'the retry did not run the operation again');
  assert.equal(listPendingDestructiveOps().length, 0, 'and raised no new card');

  // The stored result is handed over once.
  const again = requireDestructiveOpApproval(request);
  assert.equal(listPendingDestructiveOps().length, 1, 'a later identical call needs a fresh approval');
  mock.timers.tick(INLINE_WAIT_MS);
  assert.equal((await again).pending, true);
  assert.equal(executions, 1);
});

test('(c) an operation that fails after a late approval stores the error for the retry', async (t) => {
  withFakeTimers(t);
  const details = uniqueDetails('deferred-error');
  let executions = 0;
  const request = {
    operation: 'vercel_deploy', description: 'Deploy', details, source: {},
    onApproved: async () => { executions++; throw new Error('deploy refused'); },
  };
  const first = requireDestructiveOpApproval(request);
  mock.timers.tick(INLINE_WAIT_MS);
  const pending = await first;
  respondToDestructiveOp(pending.requestId, true);
  await flush();
  const retried = await requireDestructiveOpApproval(request);
  assert.equal(retried.approved, true);
  assert.match(retried.error.message, /deploy refused/);
  assert.equal(executions, 1);
});

test('an approval answered while the caller still waits is delivered inline and is not stored', async () => {
  const details = uniqueDetails('inline-approval');
  let executions = 0;
  const request = {
    operation: 'delete_file', description: 'Delete', details, source: {},
    onApproved: async () => { executions++; return 'deleted'; },
  };
  const waiting = requireDestructiveOpApproval(request);
  const [card] = listPendingDestructiveOps();
  respondToDestructiveOp(card.requestId, true);
  const outcome = await waiting;
  assert.deepEqual({ approved: outcome.approved, executed: outcome.executed, result: outcome.result }, { approved: true, executed: true, result: 'deleted' });
  assert.equal(executions, 1);
  // A later identical call must not ride on that approval.
  const next = requireDestructiveOpApproval(request);
  assert.equal(listPendingDestructiveOps().length, 1, 'a fresh card is raised');
  rejectAllPendingDestructiveOps('server_restart');
  assert.equal((await next).reason, 'server_restart');
  assert.equal(executions, 1);
});

test('queueDestructiveOpApproval shares the implementation: it returns pending and approval runs onApproved', async () => {
  let executions = 0;
  const queued = await queueDestructiveOpApproval({
    operation: 'create_github_repo', description: 'Create GitHub repository: queued', details: uniqueDetails('queued'), source: { callerName: 'test' },
    onApproved: async () => { executions++; },
  });
  assert.equal(queued.pending, true);
  assert.equal(queued.status, 'pending_approval');
  assert.equal(respondToDestructiveOp(queued.requestId, true).status, 'ok');
  await flush();
  assert.equal(executions, 1);
  assert.equal(respondToDestructiveOp(queued.requestId, true).status, 'already_settled');
});

test('(d) rejecting stores a denial and replay-denies an identical call', async () => {
  const details = uniqueDetails('reject');
  const request = { operation: 'delete_file', description: 'Delete', details, source: {} };
  const waiting = requireDestructiveOpApproval(request);
  const [card] = listPendingDestructiveOps();
  assert.equal(respondToDestructiveOp(card.requestId, false).status, 'ok');
  assert.deepEqual(await waiting, { approved: false, reason: 'rejected' });
  const stored = JSON.parse(readFileSync(destructiveOpDenialsPath, 'utf8'))[fingerprint('delete_file', details)];
  assert.equal(stored.reason, 'rejected');
  assert.equal(stored.blocked, false);
  assert.ok(stored.expiresAt > Date.now());
  assert.deepEqual(await requireDestructiveOpApproval(request), { approved: false, reason: 'rejected', durable: true });
  assert.equal(listPendingDestructiveOps().length, 0, 'no card for a replay-denied call');
});

test('reject and block stays blocked; a restart rejection is never stored as a denial', async () => {
  const blockedDetails = uniqueDetails('block');
  const blocked = requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: blockedDetails, source: {} });
  respondToDestructiveOp(listPendingDestructiveOps()[0].requestId, false, { blockFuture: true });
  await blocked;
  const entry = JSON.parse(readFileSync(destructiveOpDenialsPath, 'utf8'))[fingerprint('delete_file', blockedDetails)];
  assert.equal(entry.blocked, true);
  assert.equal(entry.expiresAt, null);
  assert.equal((await requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: blockedDetails, source: {} })).durable, true);

  const restartDetails = uniqueDetails('restart');
  const interrupted = requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: restartDetails, source: {} });
  rejectAllPendingDestructiveOps('server_restart');
  assert.deepEqual(await interrupted, { approved: false, reason: 'server_restart' });
  assert.equal(fingerprint('delete_file', restartDetails) in JSON.parse(readFileSync(destructiveOpDenialsPath, 'utf8')), false);
  const retry = requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: restartDetails, source: {} });
  assert.equal(listPendingDestructiveOps().length, 1, 'a retry after restart raises a card');
  rejectAllPendingDestructiveOps('server_restart');
  await retry;
});

test('(e) loading a denials file with a timeout entry drops it and keeps real decisions', async () => {
  const timedOut = { label: 'stored-timeout' };
  const rejected = { label: 'stored-rejected' };
  writeFileSync(destructiveOpDenialsPath, JSON.stringify({
    [fingerprint('delete_file', timedOut)]: { reason: 'timeout', blocked: false, updatedAt: new Date().toISOString(), expiresAt: Date.now() + DAY_MS },
    [fingerprint('delete_file', rejected)]: { reason: 'rejected', blocked: false, updatedAt: new Date().toISOString(), expiresAt: Date.now() + DAY_MS },
  }), 'utf8');

  const reloaded = await import('../src/destructive-op-gate.js?load-with-timeout-entry');
  reloaded.initDestructiveOpGate({ broadcastDeployEvent: () => {} });

  assert.deepEqual(await reloaded.requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: rejected, source: {} }),
    { approved: false, reason: 'rejected', durable: true });

  const retry = reloaded.requireDestructiveOpApproval({ operation: 'delete_file', description: 'Delete', details: timedOut, source: {} });
  assert.equal(reloaded.listPendingDestructiveOps().length, 1, 'the old timeout no longer replay-denies; the operator sees a card');
  reloaded.rejectAllPendingDestructiveOps('server_restart');
  await retry;

  const onDisk = JSON.parse(readFileSync(destructiveOpDenialsPath, 'utf8'));
  assert.equal(fingerprint('delete_file', timedOut) in onDisk, false, 'the timeout entry was removed from the file too');
  assert.equal(onDisk[fingerprint('delete_file', rejected)].reason, 'rejected');
});

test('(f) a plugin-host caller (triage_connect_project) receives pending, not rejected', async (t) => {
  withFakeTimers(t);
  const api = createPluginAPI('orbit-triage', { requireDestructiveOpApproval }, triageManifest);
  let executed = 0;
  const plan = { project: 'just-peasants', inboxName: 'Just Peasants', vercelProject: 'prj_game', steps: [], marker: uniqueDetails('triage') };
  const outcome = api.approveTriageConnection(plan, () => { executed++; return { connected: true, steps: [] }; });
  mock.timers.tick(INLINE_WAIT_MS);
  const result = await outcome;
  assert.equal(result.pending, true);
  assert.equal(result.status, 'pending_approval');
  assert.equal(result.denied, undefined, 'pending is not a denial');
  assert.match(result.requestId, /^[a-f0-9]{32}$/);
  assert.equal(executed, 0, 'nothing connects until the operator approves');
  assert.equal(listPendingDestructiveOps().length, 1);
  assert.equal(listPendingDestructiveOps()[0].operation, 'triage_connect_project');

  // The operator's later approval is kept for an identical retry, which then proceeds once.
  assert.equal(respondToDestructiveOp(result.requestId, true).status, 'ok');
  await flush();
  const retried = await api.approveTriageConnection(plan, () => { executed++; return { connected: true, steps: [] }; });
  assert.deepEqual(retried, { connected: true, steps: [] });
  assert.equal(executed, 1);
});

test('the additive SQL classifier is unchanged: additive skips the card, destructive is gated', () => {
  assert.equal(classifyDbWriteSql("INSERT INTO users (name) VALUES ('Ada')"), 'additive');
  assert.equal(classifyDbWriteSql('ALTER TABLE users ADD COLUMN last_seen_at timestamptz'), 'additive');
  assert.equal(classifyDbWriteSql("UPDATE users SET name = 'Grace' WHERE id = 42"), 'additive');
  assert.equal(classifyDbWriteSql('DELETE FROM users WHERE id = 1'), 'gated');
  assert.equal(classifyDbWriteSql('DROP TABLE users'), 'gated');
});

test('the card age reads in minutes, hours and days', () => {
  const now = Date.parse('2026-11-07T12:00:00Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(formatPendingAge(ago(20_000), now), 'just now');
  assert.equal(formatPendingAge(ago(42 * 60_000), now), '42 min');
  assert.equal(formatPendingAge(ago((3 * 60 + 12) * 60_000), now), '3 h 12 min');
  assert.equal(formatPendingAge(ago(DAY_MS + 4 * 3_600_000), now), '1 d 4 h');
  assert.equal(formatPendingAge('not a date', now), '');
  assert.equal(formatPendingAge(undefined, now), '');
});
