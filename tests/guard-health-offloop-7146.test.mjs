import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { createGuardHealthProbe } from '../src/guard-health-probe.js';
import { preflightDestructiveGuardAsync, startDestructiveGuardHealthMonitor } from '../src/destructive-command-guard.js';

const options = { timeout: 1_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
class FakeWorker extends EventEmitter {
  static instances = [];
  messages = [];
  constructor() { super(); FakeWorker.instances.push(this); }
  postMessage(m) { this.messages.push(m); }
  ref() {}
  unref() {}
  terminate() {}
}

test('50 overlapping health checks share one real worker and keep the foreground responsive', async () => {
  let workers = 0;
  class SlowWorker extends Worker {
    constructor() {
      super(`const {parentPort}=require('node:worker_threads'); let calls=0;
        parentPort.on('message', m => {
          const end=performance.now()+300; while(performance.now()<end) {}
          parentPort.postMessage({id:m.id,stdout:'dcg 1.0.0',calls:++calls});
        });`, { eval: true });
      workers++;
    }
  }
  const probe = createGuardHealthProbe({ WorkerImpl: SlowWorker });
  let beats = 0;
  const timer = setInterval(() => beats++, 10);
  try {
    for (let round = 1; round <= 8; round++) {
      const results = await Promise.all(Array.from({ length: 50 }, () => probe.run('dcg', options)));
      assert.ok(results.every(result => result.calls === round));
    }
    assert.equal(workers, 1);
    assert.ok(beats >= 80, `only ${beats} foreground heartbeats`);
  } finally { clearInterval(timer); await probe.close(); }
});

test('hung probes reject retries without replacing the worker; late completion permits recovery', async () => {
  FakeWorker.instances = [];
  const probe = createGuardHealthProbe({ WorkerImpl: FakeWorker, graceMs: 5 });
  try {
    const result = await probe.run('dcg', { timeout: 5 });
    assert.equal(result.error.code, 'ETIMEDOUT');
    for (let i = 0; i < 100; i++) assert.equal((await probe.run('dcg', { timeout: 5 })).error.code, 'ETIMEDOUT');
    assert.equal(FakeWorker.instances.length, 1);
    const worker = FakeWorker.instances[0];
    assert.equal(worker.messages.length, 1);
    worker.emit('message', { id: 1, stdout: 'late' });
    const fresh = probe.run('dcg', options);
    worker.emit('message', { id: 2, stdout: 'dcg 1.0.0' });
    assert.equal((await fresh).stdout, 'dcg 1.0.0');
    const interrupted = probe.run('dcg', options);
    worker.emit('exit', 0);
    assert.match((await interrupted).error.message, /exited 0/);
  } finally { await probe.close(); }
});

test('real worker preserves subprocess output and missing-binary errors', async () => {
  const probe = createGuardHealthProbe();
  try {
    const result = await probe.run(process.execPath, options);
    assert.equal(result.error, null);
    assert.match(result.stdout, /^v\d+/);
    const missing = await probe.run('orbit-nonexistent-guard-7146', options);
    assert.equal(missing.error.code, 'ENOENT');
  } finally { await probe.close(); }
});

test('a missing worker-probed guard still refuses high-risk launches', async () => {
  const result = await preflightDestructiveGuardAsync({
    complexity: 'high', healthOptions: { binary: 'orbit-nonexistent-guard-7146', retries: 0 },
  });
  assert.equal(result.allowed, false);
  assert.equal(result.probeFailure.failureKind, 'binary-missing');
});

test('stopping a monitor prevents late health callbacks', async () => {
  let finish;
  let started;
  const ready = new Promise(r => { started = r; });
  let failures = 0;
  const stop = startDestructiveGuardHealthMonitor({ intervalMs: 5,
    checkHealth: () => { started(); return new Promise(r => { finish = r; }); },
    onFailure: () => failures++,
  });
  const keepAlive = setTimeout(() => {}, 1_000);
  await ready; stop(); finish({ ok: false });
  await new Promise(r => setImmediate(r)); clearTimeout(keepAlive);
  assert.equal(failures, 0);
});
