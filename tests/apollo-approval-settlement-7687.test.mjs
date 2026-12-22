// #7687 — Apollo shell approvals must settle and clear when notification
// delivery fails, and a post-approval status exception must never strand a
// record, rewrite a command result, or allow a second execution.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  APPROVAL_TTL_MS,
  buildApolloApprovalRecord,
  pendingApprovals,
  rejectPendingApolloApprovals,
  requestApolloApproval,
  sendApprovalStatus,
  settleApolloApprovalResponse,
} from '../electron/apollo-approval-registry.js';
import { createApprovedShellExecRunner } from '../src/apollo/approved-shell-exec.js';

beforeEach(() => {
  pendingApprovals.clear();
});

function seedPending(overrides = {}) {
  const requestId = overrides.requestId || `fixture-${Math.random().toString(36).slice(2)}`;
  const record = {
    requestId,
    command: 'echo hello',
    cwd: '',
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + APPROVAL_TTL_MS,
    resolve: () => {},
    reject: () => {},
    ...overrides,
  };
  pendingApprovals.set(requestId, record);
  return record;
}

function createRunner({
  transport = () => ({ sendApprovalRequest: () => true, sendApprovalStatus: () => true }),
  requestApproval,
  spawn,
  gitStashFingerprint = async () => '',
  redactPreview = (text) => String(text ?? ''),
} = {}) {
  const calls = { spawn: [], cleared: [] };
  const spawnImpl = spawn || (() => ({ status: 0, stdout: 'ok\n', stderr: '' }));
  const deps = {
    transport,
    gitStashFingerprint,
    redactPreview,
    clearApproval: (requestId) => { calls.cleared.push(requestId); pendingApprovals.delete(requestId); },
    spawn: (file, args, options) => {
      calls.spawn.push({ file, args, options });
      return spawnImpl(file, args, options);
    },
    timeoutMs: 1000,
    log: () => {},
  };
  // requestApproval: null opts into the real registry (the default for this
  // module); an omitted option keeps the fake-approved record for flow tests.
  if (requestApproval !== null) {
    deps.requestApproval = requestApproval || (async (record) => ({ ...record, status: 'approved' }));
  }
  return { runner: createApprovedShellExecRunner(deps), calls };
}

// ── Request notification failure ──────────────────────────────────────────

test('a throwing request transport rejects as non-approved and removes the record', async () => {
  const record = buildApolloApprovalRecord({ command: 'echo hello' });
  let resolved = 0;
  const rejection = await requestApolloApproval(record, {
    sendApprovalRequest() { throw new Error('ipc transport down'); },
    sendApprovalStatus() { throw new Error('ipc transport down'); },
  }).then(
    () => { resolved += 1; return null; },
    (err) => err,
  );

  assert.equal(resolved, 0);
  assert.equal(rejection.cancelled, undefined);
  assert.deepEqual(rejection, { timedOut: true, reason: 'renderer_closed' });
  assert.equal(pendingApprovals.has(record.requestId), false);
});

test('a request transport that reports false or throws from webContents leaves no record', async () => {
  const falseTransport = { sendApprovalRequest: () => false };
  const throwingFallback = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: () => { throw new Error('webContents gone'); } },
  };

  for (const transport of [falseTransport, throwingFallback]) {
    const record = buildApolloApprovalRecord({ command: 'echo hello' });
    const rejection = await requestApolloApproval(record, transport).then(
      () => { throw new Error('request must not resolve without delivery'); },
      (err) => err,
    );
    assert.deepEqual(rejection, { timedOut: true, reason: 'renderer_closed' });
    assert.equal(pendingApprovals.has(record.requestId), false);
  }
});

test('a request notification failure never executes the command', async () => {
  const transport = () => ({
    sendApprovalRequest() { throw new Error('ipc transport down'); },
    sendApprovalStatus() { throw new Error('ipc transport down'); },
  });
  const { runner, calls } = createRunner({ transport, requestApproval: null });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.deepEqual(result, { ok: false, timedOut: true, reason: 'approval_timeout' });
  assert.equal(calls.spawn.length, 0);
  assert.equal(calls.cleared.length, 1);
});

// ── Expiry and cancellation settle through a throwing status transport ────

test('expiry settles and removes the record even when status delivery throws', () => {
  let rejection = null;
  let resolved = 0;
  const record = seedPending({
    expiresAt: Date.now() - 1,
    resolve: () => { resolved += 1; },
    reject: (reason) => { rejection = reason; },
  });

  const settled = settleApolloApprovalResponse(
    { requestId: record.requestId, decision: 'approve' },
    { sendApprovalStatus() { throw new Error('status transport down'); } },
  );

  assert.equal(settled, false);
  assert.equal(resolved, 0);
  assert.deepEqual(rejection, { timedOut: true, reason: 'approval_timeout' });
  assert.equal(pendingApprovals.has(record.requestId), false);
});

test('cancellation settles and removes the record even when status delivery throws', () => {
  let rejection = null;
  let resolved = 0;
  const record = seedPending({
    resolve: () => { resolved += 1; },
    reject: (reason) => { rejection = reason; },
  });

  const settled = settleApolloApprovalResponse(
    { requestId: record.requestId, decision: 'cancel' },
    { sendApprovalStatus() { throw new Error('status transport down'); } },
  );

  assert.equal(settled, true);
  assert.equal(resolved, 0);
  assert.deepEqual(rejection, { cancelled: true, reason: 'user_cancelled' });
  assert.equal(pendingApprovals.has(record.requestId), false);
});

test('renderer close removes every record even when one settle callback throws', () => {
  const throwing = seedPending({ reject: () => { throw new Error('listener threw'); } });
  let rejection = null;
  const record = seedPending({ reject: (reason) => { rejection = reason; } });

  rejectPendingApolloApprovals('renderer_closed');

  assert.equal(pendingApprovals.has(throwing.requestId), false);
  assert.equal(pendingApprovals.has(record.requestId), false);
  assert.deepEqual(rejection, { timedOut: true, reason: 'renderer_closed' });
});

// ── Late responses stay harmless ──────────────────────────────────────────

test('late and duplicate responses cannot settle an approval twice', () => {
  let resolved = 0;
  let rejected = 0;
  const record = seedPending({
    resolve: () => { resolved += 1; },
    reject: () => { rejected += 1; },
  });
  const transport = { sendApprovalStatus: () => true };

  assert.equal(settleApolloApprovalResponse({ requestId: record.requestId, decision: 'approve' }, transport), true);
  assert.equal(settleApolloApprovalResponse({ requestId: record.requestId, decision: 'approve' }, transport), false);
  assert.equal(settleApolloApprovalResponse({ requestId: record.requestId, decision: 'cancel' }, transport), false);
  assert.equal(resolved, 1);
  assert.equal(rejected, 0);

  // Once execution removes the record, a late response finds nothing at all.
  pendingApprovals.delete(record.requestId);
  assert.equal(settleApolloApprovalResponse({ requestId: record.requestId, decision: 'approve' }, transport), false);
  assert.equal(resolved, 1);
});

test('status delivery for running, done, and failed never throws', () => {
  const throwing = { sendApprovalStatus() { throw new Error('renderer gone'); } };
  for (const status of ['running', 'done', 'failed']) {
    assert.equal(sendApprovalStatus(throwing, { requestId: 'fixture', status }), false);
  }
  assert.equal(sendApprovalStatus(null, { requestId: 'fixture', status: 'done' }), false);
});

// ── Post-approval status exceptions ───────────────────────────────────────

test('throwing running and done transports preserve the command result and clear the record once', async () => {
  const statuses = [];
  let approvedId = null;
  const requestApproval = async (record) => {
    approvedId = record.requestId;
    pendingApprovals.set(record.requestId, record);
    return { ...record, status: 'approved' };
  };
  const transport = () => ({
    sendApprovalStatus(payload) {
      statuses.push(payload.status);
      throw new Error('status transport down');
    },
  });
  const { runner, calls } = createRunner({ transport, requestApproval });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.deepEqual(result, { ok: true, exitCode: 0, stdoutPreview: 'ok\n', stderrPreview: '' });
  assert.equal(calls.spawn.length, 1);
  assert.deepEqual(calls.cleared, [approvedId]);
  assert.equal(pendingApprovals.size, 0);
  assert.deepEqual(statuses, ['running', 'done']);
});

test('a throwing failed transport preserves the failure result and clears the record once', async () => {
  const statuses = [];
  const requestApproval = async (record) => {
    pendingApprovals.set(record.requestId, record);
    return { ...record, status: 'approved' };
  };
  const transport = () => ({
    sendApprovalStatus(payload) {
      statuses.push(payload.status);
      throw new Error('status transport down');
    },
  });
  const spawn = () => ({ status: 2, stdout: '', stderr: 'boom\n' });
  const { runner, calls } = createRunner({ transport, requestApproval, spawn });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.deepEqual(result, { ok: false, exitCode: 2, stdoutPreview: '', stderrPreview: 'boom\n' });
  assert.equal(calls.spawn.length, 1);
  assert.equal(calls.cleared.length, 1);
  assert.equal(pendingApprovals.size, 0);
  assert.deepEqual(statuses, ['running', 'failed']);
});

test('a record that resolves without approval is a controlled refusal, not a run', async () => {
  let requestId = null;
  const requestApproval = async (record) => {
    requestId = record.requestId;
    pendingApprovals.set(record.requestId, record);
    return record;
  };
  const { runner, calls } = createRunner({ requestApproval });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.deepEqual(result, { ok: false, timedOut: true, reason: 'approval_not_approved' });
  assert.equal(calls.spawn.length, 0);
  assert.deepEqual(calls.cleared, [requestId]);
  assert.equal(pendingApprovals.size, 0);
});

test('one approval executes exactly once and a duplicate approval cannot rerun it', async () => {
  const seenRequestIds = [];
  const statusTransport = {
    sendApprovalRequest(payload) {
      seenRequestIds.push(payload.requestId);
      queueMicrotask(() => {
        settleApolloApprovalResponse({ requestId: payload.requestId, decision: 'approve' }, statusTransport);
      });
      return true;
    },
    sendApprovalStatus() { throw new Error('renderer gone'); },
  };
  let spawnCount = 0;
  const runner = createApprovedShellExecRunner({
    transport: () => statusTransport,
    gitStashFingerprint: async () => '',
    redactPreview: (text) => String(text ?? ''),
    spawn: () => { spawnCount += 1; return { status: 0, stdout: 'ok', stderr: '' }; },
    log: () => {},
  });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.equal(result.ok, true);
  assert.equal(spawnCount, 1);
  assert.equal(seenRequestIds.length, 1);
  assert.equal(pendingApprovals.size, 0);

  // The approval record is gone, so a late duplicate response is harmless.
  assert.equal(settleApolloApprovalResponse({ requestId: seenRequestIds[0], decision: 'approve' }, statusTransport), false);
  assert.equal(spawnCount, 1);
});

test('a transport factory that throws after approval cannot strand the record or change the result', async () => {
  let factoryCalls = 0;
  const transport = () => {
    factoryCalls += 1;
    if (factoryCalls === 1) {
      return { sendApprovalRequest: () => true, sendApprovalStatus: () => true };
    }
    throw new Error('transport factory down');
  };
  const requestApproval = async (record) => {
    pendingApprovals.set(record.requestId, record);
    return { ...record, status: 'approved' };
  };
  const { runner, calls } = createRunner({ transport, requestApproval });

  const result = await runner({ command: 'echo hello', cwd: '' });

  assert.deepEqual(result, { ok: true, exitCode: 0, stdoutPreview: 'ok\n', stderrPreview: '' });
  assert.equal(calls.spawn.length, 1);
  assert.equal(calls.cleared.length, 1);
  assert.equal(pendingApprovals.size, 0);
});

test('a changed stash state refuses execution without rerunning or stranding the record', async () => {
  const statuses = [];
  const requestApproval = async (record) => {
    pendingApprovals.set(record.requestId, record);
    return { ...record, status: 'approved', gitFingerprint: 'old', command: 'git stash drop' };
  };
  const transport = () => ({
    sendApprovalStatus(payload) { statuses.push(payload.status); return true; },
  });
  const { runner, calls } = createRunner({
    transport,
    requestApproval,
    gitStashFingerprint: async () => 'new',
  });

  const result = await runner({ command: 'git stash drop', cwd: '' });

  assert.deepEqual(result, { ok: false, staleState: true, reason: 'git_state_changed' });
  assert.equal(calls.spawn.length, 0);
  assert.equal(calls.cleared.length, 1);
  assert.equal(pendingApprovals.size, 0);
  assert.deepEqual(statuses, ['failed']);
});
