import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { readSessionEvents } from '../src/agent-sessions/transcript-store.js';
import { reconcileAgentSessionProcesses } from '../src/agent-sessions/session-manager.js';
import { endAgentSession, _resetRuntimeForTests } from '../src/agent-sessions/session-runtime.js';

function fixtureDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

function insertGhost(db, sessionId, { pid = null, processState = 'running' } = {}) {
  const epochId = `${sessionId}-epoch`;
  const created = new Date(0).toISOString();
  db.prepare(`
    INSERT INTO agent_sessions (
      session_id, project_id, agent_id, current_epoch_id, transcript_state,
      process_state, created_at, updated_at
    ) VALUES (?, 'fixture', 'claude-code', ?, 'recording', ?, ?, ?)
  `).run(sessionId, epochId, processState, created, created);
  db.prepare(`
    INSERT INTO agent_session_epochs (
      epoch_id, session_id, grant_id, grant_revision, pid, process_state,
      started_at, start_reason
    ) VALUES (?, ?, 'fixture-grant', 1, ?, ?, ?, 'fixture')
  `).run(epochId, sessionId, pid, processState, created);
  return epochId;
}

test('boot reconciliation ends a running row with no PID and leaves a receipt in history', async () => {
  const db = fixtureDb();
  const epochId = insertGhost(db, 'ghost-no-pid');
  const result = await reconcileAgentSessionProcesses(db, { now: new Date(1_000) });

  assert.deepEqual(result.reconciled.map(item => item.sessionId), ['ghost-no-pid']);
  assert.equal(result.reconciled[0].receipt?.eventKind, 'process-lost-on-reconcile', JSON.stringify(result));
  assert.equal(db.prepare('SELECT process_state, last_error_code FROM agent_sessions WHERE session_id = ?').get('ghost-no-pid').process_state, 'ended');
  assert.equal(db.prepare('SELECT process_state, end_reason FROM agent_session_epochs WHERE epoch_id = ?').get(epochId).end_reason, 'process-lost-on-reconcile');
  const history = readSessionEvents(db, 'ghost-no-pid');
  assert.equal(history.length, 1);
  assert.equal(history[0].row.event_kind, 'process-lost-on-reconcile');
  assert.equal(history[0].row.provenance, 'orbit_trusted');
  db.close?.();
});

test('a foreign or dead ownership probe is fenced and ended', async () => {
  const db = fixtureDb();
  const epochId = insertGhost(db, 'ghost-foreign', { pid: 9001, processState: 'starting' });
  const result = await reconcileAgentSessionProcesses(db, {
    isLiveOwnedProcess: () => false,
  });

  assert.deepEqual(result.reconciled.map(item => item.sessionId), ['ghost-foreign']);
  assert.equal(db.prepare('SELECT process_state FROM agent_sessions WHERE session_id = ?').get('ghost-foreign').process_state, 'ended');
  assert.equal(db.prepare('SELECT process_state FROM agent_session_epochs WHERE epoch_id = ?').get(epochId).process_state, 'ended');
  db.close?.();
});

test('a live owned process survives reconciliation', async () => {
  const db = fixtureDb();
  const epochId = insertGhost(db, 'owned-live', { pid: 9002 });
  const result = await reconcileAgentSessionProcesses(db, {
    isLiveOwnedProcess: ({ session, epoch }) => session.session_id === 'owned-live' && epoch.epoch_id === epochId,
  });

  assert.deepEqual(result.reconciled, []);
  assert.deepEqual(result.preserved, ['owned-live']);
  assert.equal(db.prepare('SELECT process_state FROM agent_sessions WHERE session_id = ?').get('owned-live').process_state, 'running');
  assert.equal(readSessionEvents(db, 'owned-live').length, 0);
  db.close?.();
});

test('ending a durable ghost uses reconciliation instead of session-not-found', async () => {
  _resetRuntimeForTests();
  const db = fixtureDb();
  insertGhost(db, 'ghost-end-route');
  const result = await endAgentSession(db, 'ghost-end-route');

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'process-lost-on-reconcile');
  assert.equal(db.prepare('SELECT process_state FROM agent_sessions WHERE session_id = ?').get('ghost-end-route').process_state, 'ended');
  db.close?.();
});
