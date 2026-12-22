// #7927b — the two Sessions-workspace changes that sit on the Session launch and
// viewer paths, exercised against the real runtime (a real child process, real
// viewer attach/close), because they were landed without ever being run:
//
//   1. the launch base (commit + branch) is stored with the Session row and surfaced
//      on the live list, and a launch without one still starts;
//   2. every lease frame carries the viewer COUNT, and closing one viewer re-announces
//      the count to the viewers that remain (the "Also open in …" line depends on it).
process.env.ORBIT_AGENT_SESSIONS = '1';

import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import {
  _resetRuntimeForTests,
  attachViewer,
  endAgentSession,
  listAgentSessions,
  startAgentSession,
} from '../src/agent-sessions/session-runtime.js';

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

function startStructured(db, extra = {}) {
  return startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: process.cwd(),
    agentId: 'claude-code',
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    orbitDir: 'C:/Users/example/.orbit',
    confirmationReceiptId: 'fixture-confirmation',
    contentKey: Buffer.alloc(32, 3),
    channelMode: 'structured',
    ...extra,
  });
}

function fakeSocket() {
  const handlers = {};
  const socket = {
    readyState: 1,
    frames: [],
    send: payload => socket.frames.push(JSON.parse(payload)),
    close: () => {
      socket.readyState = 3;
      handlers.close?.();
    },
    on: (event, handler) => { handlers[event] = handler; },
    lastLease: () => [...socket.frames].reverse().find(frame => frame.type === 'lease') || null,
  };
  return socket;
}

test('the launch base is stored on the Session row and surfaced on the live list', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startStructured(db, { baseCommit: 'a'.repeat(40), baseBranch: 'feature/x' });
  assert.equal(started.ok, true, started.message || 'structured Session must start');
  try {
    const row = db.prepare('SELECT base_commit, base_branch FROM agent_sessions WHERE session_id = ?').get(started.sessionId);
    assert.equal(row.base_commit, 'a'.repeat(40));
    assert.equal(row.base_branch, 'feature/x');
    const live = listAgentSessions().find(session => session.sessionId === started.sessionId);
    assert.equal(live.baseCommit, 'a'.repeat(40));
    assert.equal(live.baseBranch, 'feature/x');
    assert.equal(live.channelMode, 'structured');
    assert.equal(live.turnState, 'idle', 'a structured Session starts idle, never inferred as working');
    assert.deepEqual({ ...live.pendingAsks }, { count: 0, first: null });
  } finally {
    await endAgentSession(db, started.sessionId, { reason: 'test-teardown' });
    db.close?.();
  }
});

test('a launch with no base (not a repository, no commit yet) still starts and records none', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startStructured(db);
  assert.equal(started.ok, true, started.message || 'a missing base must never refuse a launch');
  try {
    const row = db.prepare('SELECT base_commit, base_branch FROM agent_sessions WHERE session_id = ?').get(started.sessionId);
    assert.equal(row.base_commit, null);
    assert.equal(row.base_branch, null);
    assert.equal(listAgentSessions().find(session => session.sessionId === started.sessionId).baseCommit, null);
  } finally {
    await endAgentSession(db, started.sessionId, { reason: 'test-teardown' });
    db.close?.();
  }
});

test('lease frames carry the viewer count, and a closing viewer re-announces it to the rest', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startStructured(db);
  assert.equal(started.ok, true, started.message || 'structured Session must start');
  try {
    const apollo = fakeSocket();
    const workspace = fakeSocket();
    assert.equal(attachViewer(started.sessionId, apollo).ok, true);
    assert.equal(apollo.lastLease()?.viewers, 1, 'a sole viewer is told it is alone');
    assert.equal(attachViewer(started.sessionId, workspace).ok, true);
    // One Session, two viewers — never a second Session.
    assert.equal(listAgentSessions().length, 1);
    assert.equal(apollo.lastLease()?.viewers, 2, 'the first viewer learns a second one attached');
    assert.equal(workspace.lastLease()?.viewers, 2);
    assert.equal(apollo.lastLease().hasLease, true, 'the first viewer keeps the lease');
    assert.equal(workspace.lastLease().hasLease, false);
    assert.equal(workspace.lastLease().readOnly, true);
    // A lease frame names a count, never another viewer's identity.
    assert.deepEqual(Object.keys(workspace.lastLease()).sort(), ['hasLease', 'holder', 'readOnly', 'type', 'viewers']);

    // The NON-holder closes: the holder must still hear that it is now alone.
    const before = apollo.frames.length;
    workspace.close();
    assert.ok(apollo.frames.length > before, 'closing a non-holder re-announces the lease');
    assert.equal(apollo.lastLease().viewers, 1);
    assert.equal(apollo.lastLease().hasLease, true);

    // The holder closes: the lease moves to the remaining viewer, which hears the count.
    const third = fakeSocket();
    assert.equal(attachViewer(started.sessionId, third).ok, true);
    assert.equal(third.lastLease().viewers, 2);
    apollo.close();
    assert.equal(third.lastLease().viewers, 1);
    assert.equal(third.lastLease().hasLease, true, 'the lease follows to the viewer that remains');
  } finally {
    await endAgentSession(db, started.sessionId, { reason: 'test-teardown' });
    db.close?.();
  }
});
