import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';

const require = createRequire(import.meta.url);

class FakeWorker extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.pid = 4321;
    this.stderr = new EventEmitter();
    this.messages = [];
  }

  send(message, callback) {
    this.messages.push(message);
    if (message.type === 'spawn') {
      setTimeout(() => this.emit('message', {
        type: 'spawned',
        sessionId: message.sessionId,
        pid: 9000 + this.messages.filter(entry => entry.type === 'spawn').length,
        metrics: { elapsedMs: 2500 },
      }), 10);
    }
    callback?.(null);
  }

  kill() {
    this.connected = false;
    this.emit('exit', 0, null);
  }
}

test('shared PTY broker keeps native spawn waits off the event loop and reuses one worker', async () => {
  const worker = new FakeWorker();
  let workerStarts = 0;
  const broker = createAgentPtyBroker({
    spawnWorker: () => { workerStarts += 1; return worker; },
    workerPath: 'fake-agent-pty-broker.js',
    spawnTimeoutMs: 100,
    resolveHelperIdentity: async () => null,
  });
  let timerTicks = 0;
  const timer = setInterval(() => { timerTicks += 1; }, 1);
  try {
    const [first, second] = await Promise.all([
      broker.spawn({ command: 'agent-one', args: [] }),
      broker.spawn({ command: 'agent-two', args: [] }),
    ]);
    assert.equal(workerStarts, 1);
    assert.equal(first._workerPid, second._workerPid);
    assert.ok(timerTicks >= 3, `event loop did not remain responsive during broker waits (ticks=${timerTicks})`);
    first.write('hello');
    second.resize(120, 40);
    assert.equal(worker.messages.filter(message => message.type === 'spawn').length, 2);
    assert.equal(worker.messages.filter(message => message.type === 'write').length, 1);
    assert.equal(worker.messages.filter(message => message.type === 'resize').length, 1);
  } finally {
    clearInterval(timer);
    broker.shutdown();
  }
});

test('real broker runs two PTYs through one reusable helper process', { timeout: 30_000 }, async () => {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = resolve(mkdtempSync('.orbit/tmp/broker-6270-'));
  const broker = createAgentPtyBroker({ registryRoot: root,
    resolveHelperIdentity: async () => null });
  let timerTicks = 0;
  const timer = setInterval(() => { timerTicks += 1; }, 5);
  const command = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const argsFor = marker => process.platform === 'win32'
    ? ['/d', '/s', '/c', `echo ${marker}`]
    : ['-lc', `printf '${marker}\\n'`];
  const optionsFor = marker => {
    const rawTranscriptPath = resolve(root, `${marker}.raw`);
    writeFileSync(rawTranscriptPath, 'prior-attempt-history\n');
    return {
    rawTranscriptPath,
    nodePtyEntry: require.resolve('node-pty'),
    command,
    args: argsFor(marker),
    cwd: process.cwd(),
    env: { ...process.env, TERM: 'xterm-256color' },
    cols: 80,
    rows: 24,
    useConpty: process.platform === 'win32',
    };
  };
  try {
    const [first, second] = await Promise.all([
      broker.spawn(optionsFor('agent-broker-one')),
      broker.spawn(optionsFor('agent-broker-two')),
    ]);
    const collect = child => new Promise(resolve => {
      let output = '';
      child.onData(data => { output += data; });
      child.onExit(() => resolve(output));
    });
    const [firstOutput, secondOutput] = await Promise.all([collect(first), collect(second)]);
    assert.match(firstOutput, /agent-broker-one/);
    assert.match(secondOutput, /agent-broker-two/);
    assert.doesNotMatch(firstOutput, /prior-attempt-history/);
    assert.doesNotMatch(secondOutput, /prior-attempt-history/);
    assert.equal(first._workerPid, second._workerPid);
    assert.notEqual(first._workerPid, first.pid);
    assert.notEqual(second._workerPid, second.pid);
    assert.ok(timerTicks >= 3, `native PTY creation blocked the parent event loop (ticks=${timerTicks})`);
  } finally {
    clearInterval(timer);
    broker.shutdown();
  }
});

test('queue agent PTYs use the reusable off-thread broker, not main-thread node-pty spawn', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function spawnAgentPtyAsChild(');
  const end = source.indexOf('// Claude Code process tracking', start);
  const block = source.slice(start, end);
  assert.match(source, /import \{ spawnAgentPtyOffThread \} from '\.\/agent-pty-broker-client\.js'/);
  assert.match(block, /ptyProc = await spawnAgentPtyOffThread\(/);
  assert.doesNotMatch(block, /_agentPtyImpl\.spawn\(/);
  assert.match(block, /brokerPID=/);
  assert.match(block, /nativeSpawnMs=/);
});
