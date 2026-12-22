import test from 'node:test';
import assert from 'node:assert/strict';
import { MemtraceProxy } from '../src/memtrace-proxy.js';
import { runPreflightWithTimeout } from '../src/memtrace-preflight.js';
import {
  beginMemtraceActivity,
  getMemtraceActivityState,
  initializeMemtraceActivityInstrumentation,
  resetMemtraceActivityStateForTests,
} from '../src/memtrace-activity.js';

test.beforeEach(() => resetMemtraceActivityStateForTests());

test('activity reliability is independent from zero counters', () => {
  assert.deepEqual(getMemtraceActivityState(), {
    idleDetectionReliable: false,
    idle: true,
    activeSearches: 0,
    activeImpactChecks: 0,
  });
  initializeMemtraceActivityInstrumentation({ searches: true });
  assert.equal(getMemtraceActivityState().idleDetectionReliable, false);
  initializeMemtraceActivityInstrumentation({ impactChecks: true });
  assert.equal(getMemtraceActivityState().idleDetectionReliable, true);
});

test('scoped handles count overlaps and release exactly once', () => {
  const finishOne = beginMemtraceActivity('impact-check');
  const finishTwo = beginMemtraceActivity('impact-check');
  assert.equal(getMemtraceActivityState().activeImpactChecks, 2);
  assert.equal(finishOne(), true);
  assert.equal(finishOne(), false);
  assert.equal(getMemtraceActivityState().activeImpactChecks, 1);
  assert.equal(finishTwo(), true);
  assert.equal(getMemtraceActivityState().activeImpactChecks, 0);
});

test('MemtraceProxy counts search and callTool search through the shared owner', async () => {
  let resolveFirst;
  let rejectSecond;
  const proxy = new MemtraceProxy();
  proxy._probeReachable = async () => ({ healthy: true, reason: 'ok' });
  proxy._findCodeTracked = ({ query }) => new Promise((resolve, reject) => {
    if (query === 'first') resolveFirst = resolve;
    else rejectSecond = reject;
  });

  const first = proxy.search({ query: 'first' });
  const second = proxy.callTool('find_code', { query: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getMemtraceActivityState().activeSearches, 2);

  resolveFirst({ likelyFiles: [], likelySymbols: [] });
  rejectSecond(new Error('connection reset'));
  await first;
  await assert.rejects(second, /connection reset/);
  assert.equal(getMemtraceActivityState().activeSearches, 0);
});

test('timed-out Code Impact Check releases its logical activity count', async () => {
  const proxy = {
    callTool: () => new Promise(() => {}),
  };
  const pending = runPreflightWithTimeout({ proxy, preflightTimeoutMs: 10 });
  assert.equal(getMemtraceActivityState().activeImpactChecks, 1);
  await pending;
  assert.equal(getMemtraceActivityState().activeImpactChecks, 0);
});
