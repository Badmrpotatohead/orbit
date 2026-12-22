// Run: node --test src/live-agent-messages.test.js
// Prompt #7190 — exactSessionForRow ambiguity handling and the live-message-status
// reason field the CLI pane relies on to stop locking on a stale snapshot.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLiveAgentMessageService, inspectHarnessInput, LIVE_MESSAGE_STATUS_REASONS } from './live-agent-messages.js';

function makeStorageRoot() {
  return mkdtempSync(join(tmpdir(), 'orbit-live-agent-messages-test-'));
}

function acceptingEntry(overrides = {}) {
  return {
    slug: 'orbit',
    queueRowId: 1,
    sessionId: 'orbit--q1',
    exitCode: null,
    pid: 111,
    launchAttemptId: 'attempt-a',
    _child: { _ptyChild: { write: () => {} } },
    ...overrides,
  };
}

function makeService({ sessions, row, isPidAlive, logLines }) {
  const storageRoot = makeStorageRoot();
  const service = createLiveAgentMessageService({
    sessions,
    getQueueRow: () => row,
    persistAmendment: () => ({ ok: true }),
    storageRoot,
    isPidAlive: isPidAlive || (() => false),
    log: (line) => logLines?.push(line),
  });
  return { service, storageRoot };
}

test('#7190 — zero exact-session candidates on a running row reads as a transient input-connection gap, not a dead session', () => {
  const sessions = new Map(); // no candidate at all for this row
  const row = { id: 1, project: 'orbit', status: 'running', launch_attempt_id: 'attempt-a' };
  const { service, storageRoot } = makeService({ sessions, row });
  try {
    const status = service.getStatus({ queueRowId: 1 });
    assert.equal(status.terminalConnection, 'disconnected');
    assert.equal(status.acceptingInput, false);
    assert.equal(status.statusReason, LIVE_MESSAGE_STATUS_REASONS.INPUT_CONNECTION_UNAVAILABLE);
    assert.equal(status.statusReasonLabel, 'input connection unavailable');
  } finally {
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test('#7190 — two exact-session candidates: the one with an alive PID matching the row launch attempt wins, and both are logged', () => {
  const stale = acceptingEntry({ sessionId: 'orbit--q1-stale', pid: 222, launchAttemptId: 'attempt-old' });
  const fresh = acceptingEntry({ sessionId: 'orbit--q1-fresh', pid: 333, launchAttemptId: 'attempt-a' });
  const sessions = new Map([[stale.sessionId, stale], [fresh.sessionId, fresh]]);
  const row = { id: 1, project: 'orbit', status: 'running', launch_attempt_id: 'attempt-a' };
  const logLines = [];
  const { service, storageRoot } = makeService({
    sessions,
    row,
    isPidAlive: (pid) => pid === 333, // only the fresh candidate's PID is alive
    logLines,
  });
  try {
    const status = service.getStatus({ queueRowId: 1 });
    assert.equal(status.terminalConnection, 'connected', 'the alive, launch-attempt-matching candidate is used instead of returning null');
    assert.equal(status.acceptingInput, true);
    assert.equal(status.statusReason, LIVE_MESSAGE_STATUS_REASONS.ACCEPTING);
    assert.ok(logLines.some((line) => line.includes('2 exact-session candidates')), 'both candidates are logged for diagnosis');
    assert.ok(logLines.some((line) => line.includes('"pid":222') && line.includes('"pid":333')), 'the log line names both pid, sessionId, launchAttemptId, exitCode, and tombstoned');
  } finally {
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test('#7190 — two exact-session candidates with no alive launch-attempt match stays unavailable rather than guessing', () => {
  const a = acceptingEntry({ sessionId: 'orbit--q1-a', pid: 222, launchAttemptId: 'attempt-old' });
  const b = acceptingEntry({ sessionId: 'orbit--q1-b', pid: 333, launchAttemptId: 'attempt-older' });
  const sessions = new Map([[a.sessionId, a], [b.sessionId, b]]);
  const row = { id: 1, project: 'orbit', status: 'running', launch_attempt_id: 'attempt-a' };
  const { service, storageRoot } = makeService({ sessions, row, isPidAlive: () => true });
  try {
    const status = service.getStatus({ queueRowId: 1 });
    assert.equal(status.terminalConnection, 'disconnected');
    assert.equal(status.acceptingInput, false);
    assert.equal(status.statusReason, LIVE_MESSAGE_STATUS_REASONS.INPUT_CONNECTION_UNAVAILABLE);
  } finally {
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test('#7190 — a row that has actually stopped running reports "session ended", never the transient reason', () => {
  const sessions = new Map();
  const row = { id: 1, project: 'orbit', status: 'completed', launch_attempt_id: 'attempt-a' };
  const { service, storageRoot } = makeService({ sessions, row });
  try {
    const status = service.getStatus({ queueRowId: 1 });
    assert.equal(status.acceptingInput, false);
    assert.equal(status.statusReason, LIVE_MESSAGE_STATUS_REASONS.SESSION_ENDED);
    assert.equal(status.statusReasonLabel, 'session ended');
  } finally {
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test('#7190 — a harness awaiting an approval decision reports "approval required", not a bare disconnect', () => {
  const entry = acceptingEntry({ _awaitingApproval: true });
  const sessions = new Map([[entry.sessionId, entry]]);
  const row = { id: 1, project: 'orbit', status: 'running', launch_attempt_id: 'attempt-a' };
  const { service, storageRoot } = makeService({ sessions, row });
  try {
    const status = service.getStatus({ queueRowId: 1 });
    assert.equal(status.acceptingInput, false);
    assert.equal(status.statusReason, LIVE_MESSAGE_STATUS_REASONS.APPROVAL_REQUIRED);
    assert.equal(status.statusReasonLabel, 'approval required');
  } finally {
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

test('inspectHarnessInput tags every branch with a stable category so status reasons stay in sync', () => {
  assert.equal(inspectHarnessInput(null).category, 'disconnected');
  assert.equal(inspectHarnessInput({ exitCode: 0 }).category, 'disconnected');
  assert.equal(inspectHarnessInput({ exitCode: null, _awaitingApproval: true }).category, 'unsafe-input');
  assert.equal(inspectHarnessInput({ exitCode: null }).category, 'disconnected', 'no PTY write channel is still a disconnect category');
  assert.equal(
    inspectHarnessInput({ exitCode: null, _child: { _ptyChild: { write: () => {} } } }).category,
    'accepting',
  );
});
