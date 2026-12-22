// Agent Sessions — natural PTY exit revokes input (#7688).
//
// Before #7688, the natural `child.onExit` path recorded `endedAt`, tore down the
// capture machinery and broadcast `exit`, but never told the broker its process was
// gone and never durably blocked the epoch fence. A late viewer frame could reach the
// PTY write callback on a process that no longer existed.
//
// These fixtures fire `onExit` through the REAL callback wiring of
// `startAgentSession`, with no explicit `endAgentSession`, by injecting a fake
// node-pty module into the runtime's own `loadPty()` seam (`require('node-pty')`
// resolves through the process-wide CommonJS cache). No terminal is allocated and
// the fake process is never signalled by the OS.

process.env.ORBIT_AGENT_SESSIONS = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { readInputEpochFence } from '../src/agent-sessions/input-fence.js';
import {
  _resetRuntimeForTests,
  attachViewer,
  endAgentSession,
  getLiveSession,
  startAgentSession,
  listAgentSessions,
  sweepAgentSessionProcesses,
} from '../src/agent-sessions/session-runtime.js';

const require = createRequire(import.meta.url);
const PTY_ENTRY = require.resolve('node-pty');

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

/**
 * Replace the process-wide `node-pty` cache entry with a fake whose exit can be
 * fired on demand. `pid` is this test process's own pid so the runtime's liveness
 * probe (`process.kill(pid, 0)`) sees a live process and a viewer can attach
 * normally; nothing about the fake is a real terminal.
 */
function installFakeNodePty() {
  const writes = [];
  let child = null;
  const prior = require.cache[PTY_ENTRY];
  require.cache[PTY_ENTRY] = {
    id: PTY_ENTRY,
    filename: PTY_ENTRY,
    loaded: true,
    exports: {
      spawn() {
        const emitter = new EventEmitter();
        child = {
          pid: process.pid,
          writes,
          killCalls: 0,
          onData(listener) { emitter.on('data', listener); return { dispose: () => emitter.off('data', listener) }; },
          onExit(listener) { emitter.on('exit', listener); return { dispose: () => emitter.off('exit', listener) }; },
          write(payload) { writes.push(String(payload)); },
          resize() {},
          kill() { this.killCalls += 1; },
          emitExit(event) { emitter.emit('exit', event); },
        };
        return child;
      },
    },
  };
  return {
    writes,
    get child() { return child; },
    restore() {
      if (prior) require.cache[PTY_ENTRY] = prior;
      else delete require.cache[PTY_ENTRY];
    },
  };
}

function fakeSocket() {
  const sent = [];
  const handlers = new Map();
  return {
    sent,
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
    close: () => {},
    on: (event, handler) => { handlers.set(event, handler); },
    emit: (event, payload) => { const handler = handlers.get(event); if (handler) handler(payload); },
  };
}

function startFakePtySession(db) {
  return startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: process.cwd(),
    command: 'fake-pty-agent.exe',
    orbitDir: join(process.cwd(), '.orbit', 'tmp', 'agent-session-pty-exit-7688'),
    confirmationReceiptId: 'fixture-confirmation',
    contentKey: Buffer.alloc(32, 3),
  });
}

test('a natural PTY exit retires the broker and durably blocks the epoch', async () => {
  _resetRuntimeForTests();
  const fake = installFakeNodePty();
  const db = freshDb();
  try {
    const started = startFakePtySession(db);
    assert.equal(started.ok, true, started.message || 'the fake-PTY launch must succeed');
    const record = getLiveSession(started.sessionId);
    assert.ok(record, 'the launched Session must have a live record');

    const socket = fakeSocket();
    assert.equal(attachViewer(started.sessionId, socket).ok, true);
    // A pre-exit frame proves the live write path really reaches the child.
    socket.emit('message', JSON.stringify({ type: 'input', data: 'before-exit\r' }));
    assert.equal(fake.writes.length, 1);
    assert.equal(record.broker.state.processState, 'running');
    assert.equal(record.broker.state.epochBlocked, false);
    assert.equal(readInputEpochFence(db, started.epochId).state, 'open');

    // The process exits on its own. No endAgentSession, no explicit end.
    record.child.emitExit({ exitCode: 0, signal: null });

    // Broker exited, and input revoked in memory AND durably.
    assert.equal(record.broker.state.processState, 'exited');
    assert.equal(record.broker.state.epochBlocked, true);
    assert.equal(record.broker.state.inputMode, 'input_blocked');
    const fence = readInputEpochFence(db, started.epochId);
    assert.equal(fence.state, 'input_blocked', 'the exit was fenced in memory only');
    assert.equal(fence.blocked_reason, 'process-exited');
    assert.equal(db.prepare('SELECT process_state FROM agent_sessions WHERE session_id = ?').get(started.sessionId).process_state, 'ended');
    assert.equal(db.prepare('SELECT process_state FROM agent_session_epochs WHERE epoch_id = ?').get(started.epochId).process_state, 'ended');

    // A late viewer frame is rejected and produces zero child writes.
    socket.emit('message', JSON.stringify({ type: 'input', data: 'after-exit\r' }));
    assert.equal(fake.writes.length, 1, 'a post-exit frame reached the PTY write callback');
    const refusal = socket.sent.filter(frame => frame.type === 'input-refused').at(-1);
    assert.ok(refusal, 'the late frame must be refused loudly');
    assert.equal(refusal.reason, 'process-exited');

    // The exit broadcast is preserved, exactly once.
    assert.equal(socket.sent.filter(frame => frame.type === 'exit').length, 1);

    // Repeated callbacks and repeated cleanup are safe.
    record.child.emitExit({ exitCode: 0, signal: null });
    assert.equal(socket.sent.filter(frame => frame.type === 'exit').length, 1, 'a repeated exit callback broadcast twice');
    assert.equal(record.broker.state.epochBlocked, true);

    // No stale retry may reopen input.
    record.broker.setProcessState('running');
    record.broker.transferLease('lease:stale-retry');
    const retry = record.broker.submitStreamingFrame({
      frameId: record.broker.mintStreamingFrame(), payload: 'retry\r',
    });
    assert.equal(retry.outcome, 'blocked');
    assert.equal(fake.writes.length, 1, 'a stale retry reopened the PTY');
    assert.equal(readInputEpochFence(db, started.epochId).state, 'input_blocked');

    // An intentional end after the natural exit is idempotent.
    const ended = await endAgentSession(db, started.sessionId, { reason: 'test-teardown' });
    assert.equal(ended.ok, true);
    assert.equal(readInputEpochFence(db, started.epochId).state, 'ended');
  } finally {
    _resetRuntimeForTests();
    fake.restore();
    db.close?.();
  }
});

test('dead discovery revokes every viewer and reply before a stale greeting, exactly once', async () => {
  _resetRuntimeForTests();
  const fake = installFakeNodePty();
  const db = freshDb();
  const priorKill = process.kill;
  try {
    const started = startFakePtySession(db);
    assert.equal(started.ok, true);
    const record = getLiveSession(started.sessionId);
    const first = fakeSocket();
    const second = fakeSocket();
    attachViewer(started.sessionId, first);
    attachViewer(started.sessionId, second, db, { viewerKind: 'mobile' });
    first.emit('message', JSON.stringify({ type: 'input', data: 'before' }));
    assert.equal(fake.writes.length, 1);
    process.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
    const stale = fakeSocket();
    attachViewer(started.sessionId, stale);
    process.kill = priorKill;
    const generation = db.prepare('SELECT authority_generation FROM agent_session_epochs WHERE epoch_id = ?').get(started.epochId).authority_generation;
    for (const socket of [first, second, stale]) {
      socket.emit('message', JSON.stringify({ type: 'take-lease' }));
      socket.emit('message', JSON.stringify({ type: 'input', data: 'late' }));
      assert.equal(socket.sent.filter(frame => frame.type === 'lease').at(-1).hasLease, false);
    }
    assert.equal(record.leaseHolder, null);
    assert.equal(record.broker.state.processState, 'exited');
    assert.equal(record.broker.state.replyLimiter.withdrawn, true);
    assert.equal(readInputEpochFence(db, started.epochId).state, 'input_blocked');
    assert.equal(stale.sent.find(frame => frame.type === 'attached').stale, true);
    assert.equal(listAgentSessions().find(row => row.sessionId === started.sessionId).processState, 'ended');
    fake.child.emitExit({ exitCode: 0, signal: null });
    await sweepAgentSessionProcesses(db);
    await endAgentSession(db, started.sessionId);
    assert.equal(fake.writes.length, 1);
    assert.equal(fake.child.killCalls, 0, 'known dead process must not be signalled again');
    assert.equal(first.sent.filter(frame => frame.type === 'exit').length, 1);
    assert.equal(second.sent.filter(frame => frame.type === 'exit').length, 1);
    assert.equal(first.sent.filter(frame => ['exit', 'ended'].includes(frame.type)).length, 1);
    assert.equal(second.sent.filter(frame => ['exit', 'ended'].includes(frame.type)).length, 1);
    assert.equal(db.prepare('SELECT authority_generation FROM agent_session_epochs WHERE epoch_id = ?').get(started.epochId).authority_generation, generation);
  } finally {
    process.kill = priorKill;
    _resetRuntimeForTests(); fake.restore(); db.close();
  }
});

test('concurrent intentional ends signal once and publish one terminal notice', async () => {
  _resetRuntimeForTests();
  const fake = installFakeNodePty();
  const db = freshDb();
  try {
    const started = startFakePtySession(db);
    const socket = fakeSocket();
    attachViewer(started.sessionId, socket);
    fake.child.kill = function () { this.killCalls += 1; this.emitExit({ exitCode: 0 }); };
    const results = await Promise.all([endAgentSession(db, started.sessionId), endAgentSession(db, started.sessionId)]);
    assert.ok(results.every(result => result.ok));
    assert.equal(fake.child.killCalls, 1);
    assert.equal(socket.sent.filter(frame => frame.type === 'ended').length, 1);
    fake.child.emitExit({ exitCode: 0 });
    fake.child.emitExit({ exitCode: 0 });
    assert.equal(socket.sent.filter(frame => frame.type === 'exit').length, 0);
    assert.equal(socket.sent.filter(frame => ['exit', 'ended'].includes(frame.type)).length, 1);
  } finally { _resetRuntimeForTests(); fake.restore(); db.close(); }
});

test('a missing runtime blocks the durable old epoch without granting a replacement viewer', () => {
  _resetRuntimeForTests();
  const fake = installFakeNodePty();
  const db = freshDb();
  try {
    const started = startFakePtySession(db);
    _resetRuntimeForTests(); // disposable fake process only
    const socket = fakeSocket();
    assert.equal(attachViewer(started.sessionId, socket, db).ok, false);
    assert.equal(readInputEpochFence(db, started.epochId).state, 'input_blocked');
    assert.equal(socket.sent.some(frame => frame.hasLease), false);
    assert.equal(fake.writes.length, 0);
  } finally { _resetRuntimeForTests(); fake.restore(); db.close(); }
});

test('a natural exit callback arriving after an intentional end changes nothing', async () => {
  _resetRuntimeForTests();
  const fake = installFakeNodePty();
  const db = freshDb();
  try {
    const started = startFakePtySession(db);
    assert.equal(started.ok, true, started.message || 'the fake-PTY launch must succeed');
    const record = getLiveSession(started.sessionId);
    const socket = fakeSocket();
    assert.equal(attachViewer(started.sessionId, socket).ok, true);

    const ended = await endAgentSession(db, started.sessionId, { reason: 'user-requested' });
    assert.equal(ended.ok, true);
    assert.equal(readInputEpochFence(db, started.epochId).state, 'ended');

    // node-pty's exit callback can arrive after the intentional teardown. It must not
    // re-block, reopen, or corrupt the ended epoch.
    record.child.emitExit({ exitCode: 0, signal: null });
    record.child.emitExit({ exitCode: 0, signal: null });
    assert.equal(record.broker.state.epochBlocked, true);
    assert.equal(record.broker.state.processState, 'exited');
    assert.equal(readInputEpochFence(db, started.epochId).state, 'ended');
    assert.equal(socket.sent.filter(frame => frame.type === 'exit').length, 0, 'post-end callback published another terminal notice');
    assert.equal(socket.sent.filter(frame => ['exit', 'ended'].includes(frame.type)).length, 1);
  } finally {
    _resetRuntimeForTests();
    fake.restore();
    db.close?.();
  }
});
