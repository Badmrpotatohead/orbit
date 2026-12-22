import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { spawnProbePtyOffThread } from '../src/probe-pty-worker-client.js';

const require = createRequire(import.meta.url);

class FakeWorker extends EventEmitter {
  constructor(onSend = null) {
    super();
    this.connected = true;
    this.pid = 4321;
    this.stderr = new EventEmitter();
    this.messages = [];
    this.killed = false;
    this.onSend = onSend;
  }

  send(message, callback) {
    this.messages.push(message);
    this.onSend?.(message, this);
    callback?.(null);
  }

  kill() {
    this.killed = true;
    this.connected = false;
  }

  unref() {}
}

test('probe PTY worker proxy preserves buffered output, IPC writes, and one exit', async () => {
  const worker = new FakeWorker((message, target) => {
    if (message.type !== 'spawn') return;
    queueMicrotask(() => {
      target.emit('message', { type: 'data', data: 'ready-before-listener\n' });
      target.emit('message', { type: 'spawned', pid: 9876, metrics: { elapsedMs: 12.5 } });
    });
  });
  const proxy = await spawnProbePtyOffThread(
    { command: 'fake-agent', args: [], env: {}, cols: 120, rows: 40 },
    { spawnWorker: () => worker, workerPath: 'fake-worker.js', timeoutMs: 100 },
  );

  assert.equal(proxy.pid, 9876);
  assert.equal(proxy._workerPid, 4321);
  assert.equal(proxy._workerSpawnMetrics.elapsedMs, 12.5);
  const data = [];
  proxy.onData(chunk => data.push(chunk));
  worker.emit('message', { type: 'data', data: 'live\n' });
  proxy.write('/status\r');
  proxy.resize(100, 30);
  assert.deepEqual(data, ['ready-before-listener\n', 'live\n']);
  assert.deepEqual(worker.messages.slice(-2), [
    { type: 'write', data: '/status\r' },
    { type: 'resize', cols: 100, rows: 30 },
  ]);

  const exits = [];
  proxy.onExit(event => exits.push(event));
  worker.emit('message', { type: 'exit', exitCode: 0, signal: 0 });
  worker.emit('exit', 0, null);
  assert.deepEqual(exits, [{ exitCode: 0, signal: 0 }]);
});

test('a wedged probe worker rejects on a bounded timeout', async () => {
  const worker = new FakeWorker();
  await assert.rejects(
    spawnProbePtyOffThread(
      { command: 'wedged-agent', args: [], env: {} },
      { spawnWorker: () => worker, workerPath: 'fake-worker.js', timeoutMs: 10 },
    ),
    error => error?.code === 'PROBE_PTY_WORKER_TIMEOUT',
  );
  assert.equal(worker.killed, true);
});

test('the real worker child forwards native PTY output over IPC', { timeout: 20_000 }, async () => {
  const marker = 'probe-worker-native-ok';
  const command = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32'
    ? ['/d', '/s', '/c', `echo ${marker}`]
    : ['-lc', `printf '${marker}\\n'`];
  const child = await spawnProbePtyOffThread({
    nodePtyEntry: require.resolve('node-pty'),
    command,
    args,
    cwd: process.cwd(),
    env: { ...process.env, TERM: 'xterm-256color' },
    cols: 80,
    rows: 24,
    useConpty: process.platform === 'win32',
  });
  let output = '';
  child.onData(data => { output += data; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('native PTY worker did not exit')), 10_000);
    child.onExit(() => { clearTimeout(timer); resolve(); });
  });
  assert.match(output, new RegExp(marker));
  assert.notEqual(child._workerPid, child.pid);
});

test('all usage/status probe call sites await the off-thread spawner and retain heavy-op attribution', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const label of ['claude-usage-persistent', 'codex-status-refresh', 'agy-usage-persistent']) {
    const labelAt = source.indexOf(`agentLabel: '${label}'`);
    assert.notEqual(labelAt, -1, `missing ${label}`);
    const callAt = source.lastIndexOf('await spawnProbePtyDirect({', labelAt);
    assert.ok(callAt >= 0 && labelAt - callAt < 2000, `${label} must await the worker-backed spawn`);
  }
  const start = source.indexOf('async function spawnProbePtyDirect(');
  const end = source.indexOf('// Queue rows whose PTY Orbit itself tore down', start);
  const block = source.slice(start, end);
  assert.match(block, /await spawnProbePtyOffThread\(/);
  assert.doesNotMatch(block, /_agentPtyImpl\.spawn\(/);
  assert.match(block, /setHeavyOp\(`probe-pty-spawn:/);
  assert.match(block, /clearHeavyOp\(spawnOp\)/);
  assert.match(block, /workerSpawnMs=/);
});
