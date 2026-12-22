import test from 'node:test';
import assert from 'node:assert/strict';
import {
  nextMemtraceCapabilityState,
  runMemtraceCapabilityRestart,
  waitForMemtraceShutdown,
} from '../src/memtrace-capability.js';

test('capability classifier keeps liveness separate from search health', () => {
  assert.equal(nextMemtraceCapabilityState({}, { alive: true, searchOk: true }).capability, 'ok');
  assert.equal(nextMemtraceCapabilityState({}, { alive: true, searchOk: false }).capability, 'degraded');
  assert.equal(nextMemtraceCapabilityState({}, { alive: false, searchOk: false }).capability, 'unknown');
  assert.equal(nextMemtraceCapabilityState({}, { alive: true, warming: true, searchOk: false }).capability, 'unknown');
});

test('restarts once after three failures, with guardrails and a six-hour cap', () => {
  let state = {};
  for (let i = 0; i < 3; i++) state = nextMemtraceCapabilityState(state, { alive: true, searchOk: false, now: i });
  assert.equal(state.restart, true);
  assert.equal(nextMemtraceCapabilityState({ failures: 2 }, { alive: true, searchOk: false, midInitialIndex: true }).restart, false);
  assert.equal(nextMemtraceCapabilityState({ failures: 2 }, { alive: true, searchOk: false, autoRestartEnabled: false }).restart, false);
  const capped = nextMemtraceCapabilityState({ failures: 2, restartTimes: [1, 2] }, { alive: true, searchOk: false, now: 3 });
  assert.equal(capped.restart, false);
  assert.equal(capped.needsAttention, true);
});

const provenCapabilityFailure = {
  capabilityState: { capability: 'degraded', failures: 3, restart: true },
  searchProbeFailed: true,
  daemonAlive: true,
  warming: false,
  midInitialIndex: false,
};

test('graceful stop success starts without force-kill escalation', async () => {
  const calls = [];
  const result = await runMemtraceCapabilityRestart({
    capabilityProof: provenCapabilityFailure,
    recordedPid: 123,
    gracefulStop: async () => calls.push('graceful-stop'),
    waitForStopped: async ({ phase }) => { calls.push(`wait:${phase}`); return { stopped: true }; },
    forceKillFamily: async () => calls.push('force-kill'),
    start: async () => calls.push('start'),
  });

  assert.deepEqual(calls, ['graceful-stop', 'wait:graceful', 'start']);
  assert.equal(result.escalated, false);
});

test('stalled graceful stop force-kills the family once, then starts', async () => {
  const calls = [];
  const result = await runMemtraceCapabilityRestart({
    capabilityProof: provenCapabilityFailure,
    recordedPid: 456,
    gracefulStop: async () => calls.push('graceful-stop'),
    waitForStopped: async ({ phase, timeoutMs }) => {
      calls.push(`wait:${phase}:${timeoutMs}`);
      return { stopped: phase === 'force-kill' };
    },
    forceKillFamily: async pid => calls.push(`force-kill:${pid}`),
    postEscalationHygiene: async () => calls.push('cortex-reset-and-stale-pid-cleanup'),
    start: async () => calls.push('start'),
    log: message => calls.push(`log:${message}`),
  });

  assert.deepEqual(calls, [
    'graceful-stop',
    'wait:graceful:30000',
    'log:graceful stop stalled; force-killing wedged daemon pid 456',
    'force-kill:456',
    'wait:force-kill:10000',
    'cortex-reset-and-stale-pid-cleanup',
    'start',
  ]);
  assert.equal(result.escalated, true);
});

test('does not start while the force-killed daemon still owns the port', async () => {
  const calls = [];
  await assert.rejects(
    runMemtraceCapabilityRestart({
      capabilityProof: provenCapabilityFailure,
      recordedPid: 654,
      gracefulStop: async () => calls.push('graceful-stop'),
      waitForStopped: async () => ({ stopped: false }),
      forceKillFamily: async () => calls.push('force-kill'),
      start: async () => calls.push('start'),
    }),
    /did not free daemon pid 654 and port 3030/,
  );
  assert.deepEqual(calls, ['graceful-stop', 'force-kill']);
});

test('force-kill is unreachable without real consecutive search-failure proof', async () => {
  const calls = [];
  await assert.rejects(
    runMemtraceCapabilityRestart({
      capabilityProof: {
        capabilityState: { capability: 'unknown', failures: 0, restart: false },
        searchProbeFailed: false,
        daemonAlive: true,
        warming: false,
        midInitialIndex: false,
      },
      recordedPid: 789,
      gracefulStop: async () => calls.push('graceful-stop'),
      waitForStopped: async () => ({ stopped: false }),
      forceKillFamily: async () => calls.push('force-kill'),
      start: async () => calls.push('start'),
    }),
    /force-kill gate refused/,
  );
  assert.deepEqual(calls, []);
});

test('shutdown wait requires both the recorded pid to exit and port 3030 to free', async () => {
  let tick = 0;
  const result = await waitForMemtraceShutdown({
    recordedPid: 321,
    isPidAlive: async () => tick < 2,
    isPortFree: async () => tick >= 3,
    now: () => tick,
    sleep: async () => { tick += 1; },
    timeoutMs: 30,
    pollMs: 1,
  });

  assert.equal(result.stopped, true);
  assert.equal(tick, 3);
});

test('capability restart attempt counting remains one timestamp per restart', () => {
  let state = {};
  for (let i = 0; i < 3; i++) state = nextMemtraceCapabilityState(state, { alive: true, searchOk: false, now: i });
  assert.equal(state.restartTimes.length, 1);
  assert.equal(nextMemtraceCapabilityState({ ...state, restartTimes: [1, 2] }, { alive: true, searchOk: false, now: 4 }).restart, false);
});
