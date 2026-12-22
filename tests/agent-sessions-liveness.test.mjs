// Agent Sessions — liveness on reattach (gap #2).
//
// Before this, a runtime record surviving in the live map was treated as an
// ordinary live Session on reattach, even though nothing had ever actually
// re-checked that its process still existed. A Session returned to after days
// could look alive right up until the first keystroke revealed the vendor's
// auth or remote session had expired underneath it. This pins:
//
//   * `probeSessionLiveness` proves OS-process existence only, and says so;
//   * a reattach to a record whose process is actually gone is LABELLED
//     `stale: true` rather than silently presented as live;
//   * a stale record never hands out the input lease;
//   * `listAgentSessions` reflects the same probe, not just "is it in the map".

import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import {
  _injectLiveSessionForTests,
  _resetRuntimeForTests,
  attachViewer,
  listAgentSessions,
  probeSessionLiveness,
} from '../src/agent-sessions/session-runtime.js';

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

function fakeSocket() {
  const sent = [];
  return {
    sent,
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
    close: () => {},
    on: () => {},
  };
}

// ── probeSessionLiveness itself ────────────────────────────────

test('a record with no process handle at all is not alive', () => {
  const result = probeSessionLiveness({ endedAt: null, child: null });
  assert.equal(result.alive, false);
  assert.equal(result.reason, 'no-process');
});

test('a record already marked ended is not alive, without even checking the OS', () => {
  let killCalled = false;
  const result = probeSessionLiveness(
    { endedAt: new Date().toISOString(), child: { pid: 4242 } },
    { killFn: () => { killCalled = true; } },
  );
  assert.equal(result.alive, false);
  assert.equal(result.reason, 'process-already-ended');
  assert.equal(killCalled, false, 'an already-ended record must not probe the OS at all');
});

test('a live pid (kill(pid, 0) succeeds) is reported alive, with the exact boundary of what was verified', () => {
  const result = probeSessionLiveness(
    { endedAt: null, child: { pid: 4242 } },
    { killFn: () => {} }, // no throw == process exists
  );
  assert.equal(result.alive, true);
  assert.equal(result.verified, 'os-process-liveness-only');
});

test('a dead pid (kill(pid, 0) throws ESRCH) is reported not alive', () => {
  const result = probeSessionLiveness(
    { endedAt: null, child: { pid: 4242 } },
    { killFn: () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; } },
  );
  assert.equal(result.alive, false);
  assert.match(result.reason, /process-not-found/);
});

test('probing an absent record refuses instead of throwing', () => {
  const result = probeSessionLiveness(null);
  assert.equal(result.alive, false);
  assert.equal(result.reason, 'session-not-found');
});

// ── attachViewer labels a stale reattach, and never trusts it ──

test('reattaching to a Session whose process has already exited is labelled stale, not live', () => {
  _resetRuntimeForTests();
  const record = _injectLiveSessionForTests('stale-1', { child: { pid: 999999 } });
  // Force the probe to see a dead process without relying on a real, possibly
  // recycled pid on the test machine.
  const originalKill = process.kill;
  process.kill = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
  try {
    const socket = fakeSocket();
    const result = attachViewer('stale-1', socket);
    assert.equal(result.ok, true);
    const attached = socket.sent.find(f => f.type === 'attached');
    assert.ok(attached, 'no attached frame was sent');
    assert.equal(attached.stale, true);
    assert.equal(attached.liveness.alive, false);
    assert.equal(attached.hasLease, false, 'a stale reattach must never be granted the write lease');
    // The runtime must have self-corrected the record's own endedAt too, so a
    // SECOND viewer reattaching sees the same honest answer without re-probing
    // an already-known-dead process.
    assert.equal(record.endedAt !== null, true);
  } finally {
    process.kill = originalKill;
  }
});

test('a genuinely alive Session is attached normally and takes the lease as the first viewer', () => {
  _resetRuntimeForTests();
  _injectLiveSessionForTests('alive-1', { child: { pid: process.pid } }); // this test process's own pid is alive
  const socket = fakeSocket();
  const result = attachViewer('alive-1', socket);
  assert.equal(result.ok, true);
  const attached = socket.sent.find(f => f.type === 'attached');
  assert.equal(attached.stale, false);
  assert.equal(attached.liveness.alive, true);
  assert.equal(attached.hasLease, true);
});

test('attachViewer accepts an optional db and durably mirrors an observed-dead finding', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const record = _injectLiveSessionForTests('stale-2', { child: { pid: 999999 } });

  // Seed a session row + epoch row so recordEpochObservedDead has something to
  // update; the runtime record's ids are synthetic (`epoch:<sessionId>`), so
  // mirror that shape here.
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, transcript_state, process_state, created_at, updated_at)
    VALUES (?, 'p', 'claude-code', 'unrecorded', 'running', ?, ?)
  `).run('stale-2', now, now);
  db.prepare(`
    INSERT INTO agent_session_epochs (epoch_id, session_id, grant_id, grant_revision, process_state, started_at, start_reason)
    VALUES (?, 'stale-2', 'g1', 1, 'running', ?, 'user-requested')
  `).run(record.epochId, now);

  const originalKill = process.kill;
  process.kill = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
  try {
    const socket = fakeSocket();
    attachViewer('stale-2', socket, db);
  } finally {
    process.kill = originalKill;
  }

  const epochRow = db.prepare('SELECT process_state, end_reason FROM agent_session_epochs WHERE epoch_id = ?').get(record.epochId);
  assert.equal(epochRow.process_state, 'ended');
  assert.equal(epochRow.end_reason, 'observed-dead-on-reattach');

  const sessionRow = db.prepare('SELECT process_state FROM agent_sessions WHERE session_id = ?').get('stale-2');
  assert.equal(sessionRow.process_state, 'ended');
  db.close?.();
});

test('attachViewer without a db still labels the reattach stale (in-memory only)', () => {
  _resetRuntimeForTests();
  _injectLiveSessionForTests('stale-3', { child: { pid: 999999 } });
  const originalKill = process.kill;
  process.kill = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
  try {
    const socket = fakeSocket();
    const result = attachViewer('stale-3', socket); // no third argument
    assert.equal(result.ok, true);
    assert.equal(socket.sent.find(f => f.type === 'attached').stale, true);
  } finally {
    process.kill = originalKill;
  }
});

// ── listAgentSessions reflects the same probe ───────────────────

test('listAgentSessions reports alive: false for a record whose process has exited', () => {
  _resetRuntimeForTests();
  _injectLiveSessionForTests('list-stale-1', { child: { pid: 999999 } });
  const originalKill = process.kill;
  process.kill = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
  try {
    const rows = listAgentSessions();
    const row = rows.find(r => r.sessionId === 'list-stale-1');
    assert.equal(row.alive, false);
    assert.match(row.staleReason, /process-not-found/);
  } finally {
    process.kill = originalKill;
  }
});

test('listAgentSessions reports alive: true for a genuinely running process', () => {
  _resetRuntimeForTests();
  _injectLiveSessionForTests('list-alive-1', { child: { pid: process.pid } });
  const row = listAgentSessions().find(r => r.sessionId === 'list-alive-1');
  assert.equal(row.alive, true);
  assert.equal(row.staleReason, null);
});
