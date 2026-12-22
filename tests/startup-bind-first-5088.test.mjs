import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import express from 'express';

import {
  createBindFirstApp,
  createVaultReadBackoff,
  runAttributedStartupPhase,
  runDeferredStartupTask,
} from '../src/startup-resilience.js';

test('#5088 health binds before slow sweep, failed vault, and flapping dependency settle', async t => {
  let phase = 'binding';
  let ready = false;
  const app = createBindFirstApp(express, { getPhase: () => phase, getReady: () => ready });
  const server = await new Promise((resolve, reject) => {
    const candidate = app.listen(0, '127.0.0.1', () => resolve(candidate));
    candidate.on('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  phase = 'downstream-startup';

  const slowSweep = new Promise(resolve => setTimeout(resolve, 2_500));
  const failedVault = Promise.reject(new Error('vault unavailable')).catch(() => null);
  let flapCount = 0;
  const flappingDependency = new Promise(resolve => {
    const timer = setInterval(() => {
      flapCount += 1;
      if (flapCount === 4) { clearInterval(timer); resolve(); }
    }, 250);
  });

  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  const elapsed = performance.now() - started;
  assert.equal(response.status, 200);
  assert.equal((await response.json()).listening, true);
  assert.ok(elapsed < 2_000, `health took ${elapsed.toFixed(1)}ms`);
  assert.equal(ready, false);
  await Promise.all([slowSweep, failedVault, flappingDependency]);
});

test('#5088 degraded governor cannot defer a required startup task forever', async () => {
  let clock = 0;
  let ran = 0;
  const logs = [];
  await runDeferredStartupTask({
    label: 'required-fixture',
    task: () => { ran += 1; },
    getHealth: () => ({ status: 'degraded' }),
    maxAttempts: 3,
    maxWaitMs: 2_500,
    retryDelayMs: 1_000,
    now: () => clock,
    setTimer: callback => {
      clock += 1_000;
      queueMicrotask(callback);
      return { unref() {} };
    },
    log: message => logs.push(message),
  });
  assert.equal(ran, 1);
  assert.match(logs.join('\n'), /max defer reached/);
});

test('#5088 startup attribution names synchronous long poles', async () => {
  const logs = [];
  const breadcrumbs = [];
  await runAttributedStartupPhase('completion-log-dedup', () => {
    const until = performance.now() + 25;
    while (performance.now() < until) { /* injected synchronous stall */ }
  }, {
    slowMs: 10,
    log: message => logs.push(message),
    setHeavyOp: label => { breadcrumbs.push(label); return label; },
  });
  assert.deepEqual(breadcrumbs, ['startup:completion-log-dedup']);
  assert.match(logs.join('\n'), /completion-log-dedup SLOW completed/);
});

test('#5088 vault failures use bounded exponential cooldown', () => {
  let clock = 0;
  const gate = createVaultReadBackoff({ baseDelayMs: 100, maxDelayMs: 400, now: () => clock });
  assert.equal(gate.canAttempt('SIVANTS_API_KEY'), true);
  assert.equal(gate.recordFailure('SIVANTS_API_KEY').delayMs, 100);
  assert.equal(gate.canAttempt('SIVANTS_API_KEY'), false);
  clock = 100;
  assert.equal(gate.canAttempt('SIVANTS_API_KEY'), true);
  assert.equal(gate.recordFailure('SIVANTS_API_KEY').delayMs, 200);
  clock = 300;
  assert.equal(gate.recordFailure('SIVANTS_API_KEY').delayMs, 400);
  gate.recordSuccess('SIVANTS_API_KEY');
  assert.equal(gate.snapshot('SIVANTS_API_KEY'), null);
});

test('#5088 server source orders bind before vault, queue, memtrace, and sweeps', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.slice(source.indexOf('export async function startOrbit'));
  const bindAt = start.indexOf('await startServer(_bindFirstApp, port)');
  assert.notEqual(bindAt, -1, 'bind-first listener must exist');
  for (const marker of [
    "runMigrationWithBanner",
    "ensureVaultReadyForWrites('server-startup')",
    'initQueue()',
    "runAttributedStartupPhase('create-app'",
    "startup.crashLogSweep",
  ]) {
    assert.ok(bindAt < start.indexOf(marker), `${marker} must occur after bind`);
  }
});

test('#5088 repeating Memtrace process inspection never blocks Electron main', async () => {
  const source = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');
  for (const name of [
    '_findMemtracePortOwnerPid',
    '_getProcessIdentity',
    '_findMemtracePhantomPortSweepProcesses',
  ]) {
    const start = source.indexOf(`async function ${name}`);
    const end = source.indexOf('\n}', start) + 2;
    assert.notEqual(start, -1, `${name} must be asynchronous`);
    assert.doesNotMatch(source.slice(start, end), /spawnSync|Atomics\.wait/);
  }
  assert.match(source, /startup:memtrace-port-owner-inspection/);
  assert.match(source, /startup:memtrace-process-identity/);
  assert.match(source, /startup:memtrace-phantom-process-sweep/);
});
