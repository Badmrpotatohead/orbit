import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  awaitAuthoritativeOperation,
  runSingleFlightOperation,
} from '../src/queue-poll-single-flight.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('watchdog-era poll requests share one operation until it settles', async () => {
  const registry = new Map();
  const gate = deferred();
  let calls = 0;
  const first = runSingleFlightOperation(registry, 'queue-poll', () => {
    calls += 1;
    return gate.promise;
  });
  const overlapping = runSingleFlightOperation(registry, 'queue-poll', () => {
    calls += 1;
    return Promise.resolve();
  });
  assert.equal(first.started, true);
  assert.equal(overlapping.started, false);
  assert.equal(overlapping.promise, first.promise);
  await Promise.resolve();
  assert.equal(calls, 1, 'a second request must never start a concurrent poll');
  gate.resolve();
  await first.promise;
  assert.equal(registry.has('queue-poll'), false);
});

test('a timed-out step is reused until its original operation settles', async () => {
  const registry = new Map();
  const gate = deferred();
  let calls = 0;
  const first = runSingleFlightOperation(registry, 'settlement', () => {
    calls += 1;
    return gate.promise;
  });
  const second = runSingleFlightOperation(registry, 'settlement', () => {
    calls += 1;
    return Promise.resolve();
  });

  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.promise, first.promise);
  await Promise.resolve();
  assert.equal(calls, 1);

  gate.resolve('done');
  await first.promise;
  assert.equal(registry.has('settlement'), false);
  const third = runSingleFlightOperation(registry, 'settlement', () => 'next');
  assert.equal(third.started, true);
  assert.equal(await third.promise, 'next');
});

test('a diagnostic deadline cannot release later queue phases', async () => {
  const gate = deferred();
  const deadline = Promise.reject(new Error('[deadline] queue-poll marker-scan timed out after 5ms'));
  const observations = [];
  let settled = false;
  const authoritative = awaitAuthoritativeOperation(
    gate.promise,
    deadline,
    error => observations.push(error.message),
  ).then(value => {
    settled = true;
    return value;
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'deadline telemetry must not release sequential ownership');
  assert.equal(observations.length, 1);
  gate.resolve('done');
  assert.equal(await authoritative, 'done');
});

test('source gate forbids watchdog overlap and terminal Git cleanup on latency-sensitive paths', () => {
  const watchdogStart = serverSource.indexOf('const queueRunnerWatchdogInterval');
  const watchdogEnd = serverSource.indexOf('// Startup marker scan', watchdogStart);
  const watchdog = serverSource.slice(watchdogStart, watchdogEnd);
  assert.ok(watchdogStart >= 0 && watchdogEnd > watchdogStart);
  assert.doesNotMatch(watchdog, /onHung:[\s\S]*?\bpoll\(\)/);
  assert.match(watchdog, /active poll remains authoritative/);

  const pollStart = serverSource.indexOf('async function _pollOutsideBootContext()');
  const pollEnd = serverSource.indexOf('const queueRunnerWatchdogInterval', pollStart);
  const maintenanceStart = serverSource.indexOf('const _runSettlementMaintenance = async');
  const maintenanceEnd = serverSource.indexOf('// Phase 2 startup repair', maintenanceStart);
  assert.doesNotMatch(serverSource.slice(pollStart, pollEnd), /_runSettlementJanitor\(/);
  assert.match(serverSource.slice(maintenanceStart, maintenanceEnd), /cleanupTerminalLifecycles:\s*false/);
  assert.match(serverSource, /_settlementStartupTimer = setTimeout\([\s\S]*?5 \* 60 \* 1000/);
  assert.doesNotMatch(serverSource, /setTimeout\(poll,\s*nextMs\)/);
  assert.match(serverSource, /runSingleFlightOperation\(\s*_queuePollsInFlight,\s*'queue-poll'/);
  assert.match(serverSource, /awaitAuthoritativeOperation\(\s*operation\.promise,[\s\S]*?later phases remain blocked/);
});
