import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

import {
  attachTerminalWebSocketServer,
  bindPtyScrollback,
} from '../src/server.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

class FakePty extends EventEmitter {
  constructor({ events = null, throwOnWrite = false } = {}) {
    super();
    this.pid = 5123;
    this.events = events;
    this.throwOnWrite = throwOnWrite;
  }

  onData(handler) {
    this.on('data', handler);
    return { dispose: () => this.off('data', handler) };
  }

  onExit(handler) {
    this.on('exit', handler);
    return { dispose: () => this.off('exit', handler) };
  }

  resize() {}
  write(data) {
    this.events?.push(`write:${data}`);
    if (this.throwOnWrite) throw new Error('synthetic PTY write refusal');
  }
}

function closeWebSocketServer(server) {
  return new Promise(resolve => server.close(resolve));
}

test('live attach replays every runner wrapper ring and restores each raw PTY reader', { timeout: 5_000 }, async (t) => {
  const runners = ['codex', 'claude', 'antigravity'];
  const sessions = new Map(runners.map(runner => {
    const rawPty = new FakePty();
    const tuiScreen = `\u001b[2J\u001b[H${runner} running\r\ncurrent task`;
    const getScrollback = () => tuiScreen;
    return [`orbit--${runner}--q5123`, {
      rawPty,
      tuiScreen,
      getScrollback,
      entry: {
        pid: rawPty.pid,
        _ptyMode: true,
        _child: {
          _ptyChild: rawPty,
          _ptyScrollback: getScrollback,
          _ptyResize: (cols, rows) => rawPty.resize(cols, rows),
          _ptyAgentLabel: runner,
        },
      },
    }];
  }));
  const logs = [];
  const httpServer = createServer();
  const terminalServers = attachTerminalWebSocketServer({
    httpServer,
    validateIncomingToken: async () => ({ ok: true }),
    resolveShellFn: () => ({ command: 'unused', args: [] }),
    claudePath: 'unused',
    nodePtyImpl: {},
    homedirFn: () => process.cwd(),
    getAgentSession: sessionId => sessions.get(sessionId)?.entry || null,
    isProcessAliveFn: () => true,
    logFn: message => logs.push(message),
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    await Promise.all([
      closeWebSocketServer(terminalServers.wss),
      closeWebSocketServer(terminalServers.agentWss),
      closeWebSocketServer(terminalServers.mobileWss),
    ]);
    await new Promise(resolve => httpServer.close(resolve));
  });

  const { port } = httpServer.address();
  for (const [sessionId, session] of sessions) {
    const viewer = new WebSocket(`ws://127.0.0.1:${port}/agent/terminal?session=${sessionId}`);
    const firstFrame = await new Promise((resolve, reject) => {
      viewer.once('message', data => {
        resolve(JSON.parse(String(data)));
      });
      viewer.once('error', reject);
    });
    viewer.close();

    assert.equal(firstFrame.type, 'data');
    assert.equal(firstFrame.data, session.tuiScreen);
    assert.equal(firstFrame.frameKind, 'bounded-scrollback');
    assert.equal(firstFrame.offsetStart, firstFrame.offsetEnd);
    assert.match(firstFrame.generation, new RegExp(`^${sessionId}:`));
    assert.equal(session.rawPty._ptyScrollback, session.getScrollback);
  }
  for (const runner of runners) {
    assert.match(logs.join('\n'), new RegExp(`label=${runner} scrollback=wrapper rawBound=yes`));
    assert.match(logs.join('\n'), new RegExp(`runner=${runner}: state=raw-fallback bytes=`));
  }
});

test('all queue PTY runners share one bounded scrollback wrapper', () => {
  const wrapperStart = serverSource.indexOf('function wrapPtyAsChild(ptyChild, opts = {})');
  const wrapperEnd = serverSource.indexOf('let _agentPtyImpl = _getPtyModule();', wrapperStart);
  assert.notEqual(wrapperStart, -1);
  assert.notEqual(wrapperEnd, -1);
  const wrapper = serverSource.slice(wrapperStart, wrapperEnd);

  assert.match(wrapper, /const scrollbackCapBytes = 256 \* 1024/);
  assert.match(wrapper, /while \(scrollbackBytes > scrollbackCapBytes && scrollbackChunks\.length\)/);
  assert.match(wrapper, /bindPtyScrollback\(ptyChild, getScrollback\)/);
  assert.match(wrapper, /ptyScreenMirror\.feed\(buf\)/);
  assert.match(wrapper, /_ptyScrollback: getScrollback/);
  assert.match(wrapper, /opts\.includeCapturedReport && _capturedCompletionReport/);

  const ptyRunnerLabels = [...spawnSource.matchAll(/spawnAgentPtyAsChild\(\{[\s\S]{0,1600}?agentLabel: '([^']+)'/g)]
    .map(match => match[1]);
  for (const runner of ['codex', 'claude', 'antigravity']) {
    assert.ok(ptyRunnerLabels.includes(runner), `${runner} must use spawnAgentPtyAsChild`);
  }
});

test('bindPtyScrollback exposes the exact shared reader without a second buffer', () => {
  const rawPty = {};
  const getScrollback = () => 'bounded shared output';
  assert.equal(bindPtyScrollback(rawPty, getScrollback), getScrollback);
  assert.equal(rawPty._ptyScrollback, getScrollback);
  assert.equal(bindPtyScrollback(rawPty, null), null);
});

test('live input clears awaiting state only after the exact PTY accepts the write', { timeout: 10_000 }, async (t) => {
  const acceptedEvents = [];
  const refusedEvents = [];
  const makeEntry = (rawPty, events) => ({
    pid: rawPty.pid,
    _ptyMode: true,
    _awaitingInput: true,
    _clearNeedsInput: answer => {
      events.push(`clear:${answer}`);
      return true;
    },
    _child: {
      _ptyChild: rawPty,
      _ptyResize: () => {},
      _ptyAgentLabel: 'fixture',
    },
  });
  const acceptedPty = new FakePty({ events: acceptedEvents });
  const refusedPty = new FakePty({ events: refusedEvents, throwOnWrite: true });
  const sessions = new Map([
    ['accepted', makeEntry(acceptedPty, acceptedEvents)],
    ['refused', makeEntry(refusedPty, refusedEvents)],
  ]);
  const httpServer = createServer();
  const terminalServers = attachTerminalWebSocketServer({
    httpServer,
    validateIncomingToken: async () => ({ ok: true }),
    resolveShellFn: () => ({ command: 'unused', args: [] }),
    claudePath: 'unused',
    nodePtyImpl: {},
    homedirFn: () => process.cwd(),
    getAgentSession: sessionId => sessions.get(sessionId) || null,
    isProcessAliveFn: () => true,
    logFn: () => {},
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await Promise.all([
      closeWebSocketServer(terminalServers.wss),
      closeWebSocketServer(terminalServers.agentWss),
      closeWebSocketServer(terminalServers.mobileWss),
    ]);
    await new Promise(resolve => httpServer.close(resolve));
  });

  const { port } = httpServer.address();
  const send = async (sessionId, data) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent/terminal?session=${sessionId}`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'input', data }));
    await new Promise(resolve => setTimeout(resolve, 100));
    ws.close();
  };

  await send('accepted', 'blue\r');
  await send('refused', 'red\r');
  assert.deepEqual(acceptedEvents, ['write:blue\r', 'clear:blue\r']);
  assert.deepEqual(refusedEvents, ['write:red\r']);
});

test('live attach rejects a PTY session whose process is already dead', { timeout: 5_000 }, async (t) => {
  const rawPty = new FakePty();
  const logs = [];
  const httpServer = createServer();
  const terminalServers = attachTerminalWebSocketServer({
    httpServer,
    validateIncomingToken: async () => ({ ok: true }),
    resolveShellFn: () => ({ command: 'unused', args: [] }),
    claudePath: 'unused',
    nodePtyImpl: {},
    homedirFn: () => process.cwd(),
    getAgentSession: () => ({
      pid: rawPty.pid,
      _ptyMode: true,
      _child: { _ptyChild: rawPty, _ptyResize: () => {} },
    }),
    isProcessAliveFn: () => false,
    logFn: message => logs.push(message),
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await Promise.all([
      closeWebSocketServer(terminalServers.wss),
      closeWebSocketServer(terminalServers.agentWss),
      closeWebSocketServer(terminalServers.mobileWss),
    ]);
    await new Promise(resolve => httpServer.close(resolve));
  });

  const { port } = httpServer.address();
  const viewer = new WebSocket(`ws://127.0.0.1:${port}/agent/terminal?session=dead`);
  const errorFrame = await new Promise((resolve, reject) => {
    viewer.once('message', data => resolve(JSON.parse(String(data))));
    viewer.once('error', reject);
  });

  assert.deepEqual(errorFrame, { type: 'error', data: 'Session is not PTY-backed or not found.' });
  assert.match(logs.join('\n'), /attach rejected: session=dead.*alive=no/);
});
