import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { createMachinePressureProbe } from '../src/machine-pressure-probe.js';
import { createMachinePressureMonitor } from '../src/machine-pressure-monitor.js';

class FakeWorker extends EventEmitter {
  static instances = [];
  messages = [];
  constructor() { super(); FakeWorker.instances.push(this); }
  postMessage(value) { this.messages.push(value); }
  unref() {}
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('pressure probes coalesce, reuse one worker, and reject every kind of worker exit', async () => {
  FakeWorker.instances = [];
  const probe = createMachinePressureProbe({ WorkerImpl: FakeWorker });
  const first = probe.sample();
  assert.equal(probe.sample(), first);
  const worker = FakeWorker.instances[0];
  worker.emit('message', { id: 1, result: { spawnLatencyMs: 125, errors: [] } });
  assert.equal((await first).spawnLatencyMs, 125);
  const second = probe.sample();
  assert.equal(FakeWorker.instances.length, 1);
  worker.emit('exit', 0);
  await assert.rejects(second, /exited 0/);
  const third = probe.sample();
  FakeWorker.instances[1].emit('error', new Error('fixture crash'));
  await assert.rejects(third, /fixture crash/);
  probe.stop();
  await assert.rejects(probe.sample(), /stopped/);
});

test('a timed-out probe cannot produce an accumulating replacement-worker storm', async () => {
  FakeWorker.instances = [];
  const probe = createMachinePressureProbe({ WorkerImpl: FakeWorker, timeoutMs: 20 });
  await assert.rejects(probe.sample(), /timed out/);
  for (let i = 0; i < 100; i++) await assert.rejects(probe.sample(), /stopped/);
  assert.equal(FakeWorker.instances.length, 1);
  assert.equal(FakeWorker.instances[0].messages.at(-1).type, 'stop');
  probe.stop();
});

test('slow probe creation runs on a real worker while the main event loop keeps serving', async () => {
  class SlowWorker extends Worker {
    constructor() {
      super(`const {parentPort}=require('node:worker_threads');
        parentPort.on('message', m => {
          if(m.type==='stop') { parentPort.close(); return; }
          const end=performance.now()+250; while(performance.now()<end) {}
          parentPort.postMessage({id:m.id,result:{spawnLatencyMs:250,errors:[]}});
        });`, { eval: true });
    }
  }
  const probe = createMachinePressureProbe({ WorkerImpl: SlowWorker });
  let heartbeats = 0;
  const timer = setInterval(() => { heartbeats++; }, 10);
  try {
    for (let i = 0; i < 4; i++) assert.equal((await probe.sample()).spawnLatencyMs, 250);
    assert.ok(heartbeats >= 20, `only ${heartbeats} foreground heartbeats during slow probes`);
  } finally { clearInterval(timer); probe.stop(); }
});

test('the real probe worker launches and reports the host process measurement', async () => {
  const probe = createMachinePressureProbe();
  try {
    const result = await probe.sample();
    assert.deepEqual(result.errors, []);
    assert.ok(result.spawnLatencyMs >= 0);
  } finally { probe.stop(); }
});

test('stopping a monitor fences late results and restarting permits fresh probes', async () => {
  let resolveFirst;
  let calls = 0;
  let stops = 0;
  const monitor = createMachinePressureMonitor({
    platform: 'test',
    osModule: { totalmem: () => 100, freemem: () => 50, cpus: () => [], uptime: () => 1 },
    probeFactory: () => ({
      sample: () => ++calls === 1 ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve({ spawnLatencyMs: 7, errors: [] }),
      stop: () => { stops++; },
    }),
  });
  monitor.sample();
  await tick();
  for (let i = 0; i < 100; i++) monitor.sample();
  assert.equal(calls, 1);
  monitor.stop();
  resolveFirst({ spawnLatencyMs: 9999, errors: [] });
  await tick();
  monitor.sample();
  await tick();
  assert.equal(monitor.sample().metrics.spawnLatencyMs, 7);
  assert.equal(monitor.getSnapshot().probeHealth.status, 'ok');
  monitor.stop();
  assert.equal(stops, 2);
});
