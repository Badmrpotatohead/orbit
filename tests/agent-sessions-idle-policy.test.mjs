// Agent Sessions — idle policy and the concurrent-session cap (gap #1).
//
// Before this, session-runtime.js had zero idle/timeout/reaping logic: a
// Session opened once kept a live PTY and a real CLI child alive for as long
// as the Orbit server process lived, with no cap on how many could run at
// once. This pins two things:
//
//   * idleness is measured from ACTIVITY (input through the broker, output
//     from the PTY), never wall-clock since the Session started;
//   * a sweep ends idle Sessions through the same clean `endAgentSession`
//     path a user-requested end uses, with a recorded, disclosed reason —
//     never a silent kill.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import {
  _injectLiveSessionForTests,
  _resetRuntimeForTests,
  computeIdleSessionIds,
  ensureAgentSessionSlot,
  listAgentSessions,
  selectIdleSessionId,
  startAgentSession,
  startIdleSweep,
  sweepIdleSessions,
} from '../src/agent-sessions/session-runtime.js';
import { persistentSessionChrome } from '../src/agent-sessions/session-identity.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('session chrome states that idle sessions wait for slot pressure', () => {
  const row = persistentSessionChrome({
    sessionId: 'header-check',
    sessionLabel: 'Header Check',
    channelMode: 'pty',
    concurrentSessionLimit: 3,
  }).find(item => item.id === 'idle-policy');
  assert.equal(row?.value, 'Idle sessions stay open until a new launch needs the slot (cap 3).');
});

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

// ── computeIdleSessionIds is a pure function ─────────────────

test('a Session with recent activity is not idle', () => {
  const now = 1_000_000;
  const ids = computeIdleSessionIds(
    [{ sessionId: 'a', endedAt: null, lastActivityAt: now - 1000 }],
    { now, idleTimeoutMs: 30 * 60 * 1000 },
  );
  assert.deepEqual(ids, []);
});

test('a Session with no activity for longer than the threshold is idle', () => {
  const now = 1_000_000;
  const idleTimeoutMs = 10_000;
  const ids = computeIdleSessionIds(
    [{ sessionId: 'a', endedAt: null, lastActivityAt: now - idleTimeoutMs - 1 }],
    { now, idleTimeoutMs },
  );
  assert.deepEqual(ids, ['a']);
});

test('idleness is measured from activity, not wall-clock since start', () => {
  // A Session that STARTED long ago but had fresh activity a moment ago is not
  // idle — the fixture never records `startedAt` at all, on purpose, to prove
  // the decision does not consult it.
  const now = 10_000_000;
  const idleTimeoutMs = 60_000;
  const ids = computeIdleSessionIds(
    [{ sessionId: 'old-but-active', endedAt: null, lastActivityAt: now - 1000 }],
    { now, idleTimeoutMs },
  );
  assert.deepEqual(ids, []);
});

test('a Session already ending/ended is excluded from the idle sweep', () => {
  const now = 1_000_000;
  const ids = computeIdleSessionIds(
    [{ sessionId: 'a', endedAt: new Date(0).toISOString(), lastActivityAt: 0 }],
    { now, idleTimeoutMs: 1000 },
  );
  assert.deepEqual(ids, []);
});

test('a missing lastActivityAt is treated as idle since epoch, not skipped', () => {
  const now = 1_000_000;
  const ids = computeIdleSessionIds(
    [{ sessionId: 'a', endedAt: null }],
    { now, idleTimeoutMs: 1000 },
  );
  assert.deepEqual(ids, ['a']);
});

// ── the environment overrides the default threshold ───────────

test('ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS overrides the default when no explicit value is given', () => {
  const previous = process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS = '5000';
  try {
    const now = 1_000_000;
    const ids = computeIdleSessionIds(
      [{ sessionId: 'a', endedAt: null, lastActivityAt: now - 6000 }],
      { now }, // no explicit idleTimeoutMs — must fall back to the env value
    );
    assert.deepEqual(ids, ['a']);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
    else process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS = previous;
  }
});

test('without an explicit timeout, the default idle policy selects nothing', () => {
  const previous = process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  delete process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  try {
    assert.deepEqual(computeIdleSessionIds(
      [{ sessionId: 'a', endedAt: null, lastActivityAt: 0 }],
      { now: 1_000_000 },
    ), []);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
    else process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS = previous;
  }
});

test('slot pressure selects the quietest eligible Session and excludes pending asks and reviews', () => {
  const now = 10 * 60_000;
  const pendingAsk = { sessionId: 'pending', lastActivityAt: 0, broker: { listPending: () => [{ requestId: 'ask' }] } };
  const review = { sessionId: 'review', lastActivityAt: 1, reviewSessionId: 'r1', readReviewState: () => 'awaiting_user_decision' };
  assert.equal(selectIdleSessionId([
    pendingAsk,
    review,
    { sessionId: 'newer', lastActivityAt: now - 3 * 60_000 },
    { sessionId: 'oldest', lastActivityAt: now - 8 * 60_000 },
  ], { now, idleIntervalMs: 60_000 }), 'oldest');
});

// ── sweepIdleSessions actually ends the Session cleanly ────────

test('sweeping ends an idle Session through the normal end path with a recorded reason', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  _injectLiveSessionForTests('idle-1', { lastActivityAt: Date.now() - 3_600_000 });

  const result = await sweepIdleSessions(db, { idleTimeoutMs: 60_000 });
  assert.equal(result.ok, true);
  assert.equal(result.ended.length, 1);
  assert.equal(result.ended[0].sessionId, 'idle-1');
  assert.equal(result.ended[0].ok, true);

  // Ended cleanly means gone from the live runtime and no longer listed.
  assert.equal(listAgentSessions().find(s => s.sessionId === 'idle-1'), undefined);
  db.close?.();
});

test('sweeping never touches a Session with recent activity', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  _injectLiveSessionForTests('active-1', { lastActivityAt: Date.now() });

  const result = await sweepIdleSessions(db, { idleTimeoutMs: 60_000 });
  assert.equal(result.ended.length, 0);
  assert.ok(listAgentSessions().find(s => s.sessionId === 'active-1'), 'active Session must survive the sweep');
  db.close?.();
});

test('the ended broadcast names the idle-timeout reason, not a generic one', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const sent = [];
  const socket = { readyState: 1, send: (payload) => sent.push(JSON.parse(payload)), close: () => {}, on: () => {} };
  const record = _injectLiveSessionForTests('idle-2', { lastActivityAt: Date.now() - 3_600_000 });
  record.viewers.add({ id: 'v1', socket });

  await sweepIdleSessions(db, { idleTimeoutMs: 60_000 });
  const endedFrame = sent.find(frame => frame.type === 'ended');
  assert.ok(endedFrame, 'no ended frame was broadcast');
  assert.equal(endedFrame.reason, 'idle-timeout');
  db.close?.();
});

// ── startIdleSweep/.stop() does not leak a timer ───────────────

test('startIdleSweep returns a handle that can be stopped and never keeps the process alive', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const handle = startIdleSweep(db, { intervalMs: 1000 });
  assert.equal(typeof handle.stop, 'function');
  handle.stop();
  db.close?.();
});

// ── concurrent-session cap ──────────────────────────────────────

test('startAgentSession refuses once the concurrent-session cap is reached', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const previous = process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
  process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = '1';
  try {
    _injectLiveSessionForTests('already-running');
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir: 'C:/Users/example/.orbit',
      confirmationReceiptId: 'fixture-confirmation', contentKey: Buffer.alloc(32, 3),
    });
    assert.equal(started.ok, false);
    assert.equal(started.refused, true);
    assert.equal(started.reason, 'concurrent-session-cap');
    assert.equal(started.limit, 1);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
    else process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = previous;
    db.close?.();
  }
});

test('the concurrent-session cap is checked before requiring a confirmation receipt', () => {
  // A launch that will be refused for capacity reasons must not first demand a
  // confirmation the user would have no reason to give — the omitted
  // `confirmationReceiptId` below would otherwise trip 'confirmation-required'
  // first if the ordering were wrong.
  _resetRuntimeForTests();
  const db = freshDb();
  const previous = process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
  process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = '1';
  try {
    _injectLiveSessionForTests('already-running');
    const started = startAgentSession(db, {
      projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
      command: 'cmd.exe', orbitDir: 'C:/Users/example/.orbit',
      confirmationReceiptId: null, contentKey: Buffer.alloc(32, 3),
    });
    assert.equal(started.reason, 'concurrent-session-cap');
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
    else process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = previous;
    db.close?.();
  }
});

test('a launch needing the cap yields the oldest quiet Session with a disclosed reason', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const previous = process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
  process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = '2';
  try {
    _injectLiveSessionForTests('oldest', { projectName: 'Oldest Session', lastActivityAt: Date.now() - 10 * 60_000 });
    _injectLiveSessionForTests('newer', { projectName: 'Newer Session', lastActivityAt: Date.now() - 2 * 60_000 });
    const slot = await ensureAgentSessionSlot(db, { intervalMs: 60_000 });
    assert.equal(slot.ok, true);
    assert.equal(slot.yielded.sessionId, 'oldest');
    assert.equal(slot.yielded.sessionLabel, 'Oldest Session');
    assert.equal(listAgentSessions().some(session => session.sessionId === 'oldest'), false);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
    else process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = previous;
    db.close?.();
  }
});

test('a launch refuses at capacity when every Session is active or protected', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const previous = process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
  process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = '1';
  try {
    _injectLiveSessionForTests('protected', {
      lastActivityAt: Date.now() - 10 * 60_000,
      broker: { listPending: () => [{ requestId: 'ask' }] },
    });
    const slot = await ensureAgentSessionSlot(db, { intervalMs: 60_000 });
    assert.equal(slot.ok, false);
    assert.equal(slot.refused, true);
    assert.equal(slot.reason, 'concurrent-session-cap');
    assert.match(slot.message, /at most 1 Agent Session running at once/);
    assert.equal(listAgentSessions().length, 1);
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT;
    else process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT = previous;
    db.close?.();
  }
});

test('the idle sweep interval reconciles without ending a Session when no timer is configured', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const previous = process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  delete process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  try {
    _injectLiveSessionForTests('survivor', { lastActivityAt: Date.now() - 31 * 60_000 });
    const handle = startIdleSweep(db, { intervalMs: 1000 });
    await new Promise(resolve => setTimeout(resolve, 1100));
    handle.stop();
    assert.ok(listAgentSessions().find(session => session.sessionId === 'survivor'));
  } finally {
    if (previous === undefined) delete process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
    else process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS = previous;
    db.close?.();
  }
});

test('end receipt copy distinguishes slot yield from an explicitly configured timeout', () => {
  assert.match(dashboardSource, /This session was ended to make room for a new one\. It had been idle for \$\{durationLabel\}\. Nothing was lost that was already written\./);
  assert.match(dashboardSource, /because you set that idle timer/);
  assert.doesNotMatch(dashboardSource, /Orbit ends quiet sessions so they stop spending your plan/);
  assert.match(dashboardSource, /receipt\.reason === 'idle-timeout' && Number\.isFinite\(timeoutMs\)/);
  assert.match(dashboardSource, /receipt\.reason === 'slot-yield'/);
});
