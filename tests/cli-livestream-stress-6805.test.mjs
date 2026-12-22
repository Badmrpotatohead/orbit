import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { resolveCliSessionLifecycle } from '../src/cli-session-lifecycle.js';
import { createPtySession } from '../src/server.js';

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.frames = [];
    this.closeEvent = null;
  }
  send(raw) { this.frames.push(JSON.parse(raw)); }
  ping() {}
  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closeEvent = { code, reason };
    this.emit('close', code, Buffer.from(reason));
  }
}

class FakePty extends EventEmitter {
  constructor() { super(); this.pid = 6805; this.cols = 140; this.rows = 45; }
  onData(handler) { this.on('data', handler); return { dispose: () => this.off('data', handler) }; }
  onExit(handler) { this.on('exit', handler); return { dispose: () => this.off('exit', handler) }; }
  write() {}
  resize() {}
}

const waitForBatch = () => new Promise(resolve => setTimeout(resolve, 70));

test('recurring inventory gaps and stale terminal replays never complete a live generation', () => {
  const sessionId = 'orbit--q11217';
  for (let cycle = 0; cycle < 100; cycle += 1) {
    const generation = `run-${cycle}`;
    const activeEntry = { pid: 6805, exitCode: null, launchAttemptId: generation };
    const queueRow = { id: 11217, status: 'running', launch_attempt_id: generation };
    const live = resolveCliSessionLifecycle({ sessionId, activeEntry, queueRow, pidAlive: true });
    assert.equal(live.state, 'live');
    assert.equal(live.terminal, false);

    const gap = resolveCliSessionLifecycle({
      sessionId,
      queueRow,
      proposedEvent: { type: cycle % 2 ? 'done' : 'prompt-completed', generation },
    });
    assert.equal(gap.state, 'reconnecting');
    assert.equal(gap.allowTerminalEvent, false);

    const stale = resolveCliSessionLifecycle({
      sessionId,
      activeEntry,
      queueRow: { ...queueRow, status: 'completed' },
      pidAlive: true,
      proposedEvent: { type: 'exit', generation: `run-${cycle - 1}` },
    });
    assert.equal(stale.allowTerminalEvent, false);
    assert.ok(stale.rejectedTerminalEvent);
  }
});

test('viewer reconnect resumes at a monotonic cursor without replaying delivered bytes', async () => {
  const pty = new FakePty();
  const first = new FakeWs();
  createPtySession({
    ptyProc: pty,
    ws: first,
    sessionId: 'orbit--q11217',
    generation: 'run-current',
    initialOffset: 100,
  });
  pty.emit('data', 'ABC');
  await waitForBatch();
  const firstFrame = first.frames.find(frame => frame.type === 'data' && frame.data === 'ABC');
  assert.deepEqual([firstFrame.offsetStart, firstFrame.offsetEnd], [100, 103]);
  first.close(1001, 'viewer detached');

  const second = new FakeWs();
  createPtySession({
    ptyProc: pty,
    ws: second,
    sessionId: 'orbit--q11217',
    generation: 'run-current',
    initialOffset: firstFrame.offsetEnd,
  });
  pty.emit('data', 'DEF');
  await waitForBatch();
  const secondFrame = second.frames.find(frame => frame.type === 'data' && frame.data === 'DEF');
  assert.deepEqual([secondFrame.offsetStart, secondFrame.offsetEnd], [103, 106]);
  assert.equal(second.frames.some(frame => frame.data === 'ABC'), false);
  second.close();
});

test('a slow PTY viewer is detached at the bounded transport high-water mark', () => {
  const pty = new FakePty();
  const ws = new FakeWs();
  createPtySession({
    ptyProc: pty,
    ws,
    sessionId: 'orbit--q11217',
    generation: 'run-current',
    initialOffset: 0,
  });
  pty.emit('data', 'x'.repeat((512 * 1024) + 1));
  assert.equal(ws.closeEvent?.code, 1013);
  assert.match(ws.closeEvent?.reason || '', /backpressure/i);
});

test('server and browser terminal paths are fenced by lifecycle authority', () => {
  const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(agentRoute, /sendTerminalFrames\(lifecycle/);
  assert.doesNotMatch(agentRoute, /if \(!stillActive\)[\s\S]{0,900}prompt-completed/);
  const validatorCalls = dashboard.match(/_pdCliValidateTerminalTransition\(entry, slug/g) || [];
  assert.ok(validatorCalls.length >= 6, `expected every terminal source to validate; found ${validatorCalls.length}`);
  assert.match(dashboard, /_pdCliReviveFromAuthority\(entry, proc\.lifecycle/);
  assert.match(dashboard, /statusLabels = \{ live: 'Live', reconnecting: 'Reconnecting', degraded: 'Degraded', finalizing: 'Finalizing', completed: 'Completed' \}/);
});
