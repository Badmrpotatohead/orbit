import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { normalizeJourneyPerf } from '../src/journey-perf-log.js';

function rendererHarness() {
  let now = 0;
  let onClick;
  const records = [];
  const window = { orbit: { perf: { record: row => records.push(row) } } };
  const document = { addEventListener: (_type, callback) => { onClick = callback; }, querySelector: () => null };
  runInNewContext(readFileSync(resolve('src/modules/journey-perf.js'), 'utf8'), {
    window, document, performance: { now: () => now, getEntriesByType: () => [] },
    queueMicrotask, requestAnimationFrame: callback => callback(), CSS: { escape: value => value },
  });
  return { perf: window.OrbitJourneyPerf, records, click: () => onClick(), setNow: value => { now = value; } };
}

test('journey requires a click and ends at paint with overlapping requests counted once', () => {
  const h = rendererHarness();
  h.perf.begin('open_project', 'orbit');
  h.perf.finishProject('orbit', { isConnected: true, textContent: 'Ready', getClientRects: () => [{}] });
  assert.equal(h.records.length, 0, 'mount without user action is not sampled');

  h.setNow(10);
  h.click();
  h.perf.begin('open_project', 'orbit');
  h.setNow(12);
  const first = h.perf.requestStart();
  h.setNow(18);
  const second = h.perf.requestStart();
  h.setNow(22);
  h.perf.requestEnd('open_project', 'orbit', first);
  h.setNow(30);
  h.perf.requestEnd('open_project', 'orbit', second);
  h.setNow(40);
  h.perf.finishProject('orbit', { isConnected: true, textContent: 'Ready', getClientRects: () => [{}] });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].totalMs, 30);
  assert.equal(h.records[0].serverIpcMs, 18);
  assert.equal(h.records[0].clientMs, 12);
});

test('queue journey waits for its assigned visible row', () => {
  const h = rendererHarness();
  h.setNow(1);
  h.click();
  h.perf.begin('queue_prompt', 'win::queue_1');
  h.perf.expectedQueueRow('win::queue_1', 42);
  const row = { getClientRects: () => [] };
  const container = { isConnected: true, querySelector: () => row };
  h.perf.finishQueue('win::queue_1', container);
  assert.equal(h.records.length, 0);
  row.getClientRects = () => [{}];
  h.setNow(20);
  h.perf.finishQueue('win::queue_1', container);
  assert.equal(h.records.length, 1);
});

test('log rejects missing splits and accepts cold start process split', () => {
  assert.equal(normalizeJourneyPerf({ journey: 'open_project', totalMs: 20 }, '1.0'), null);
  assert.equal(normalizeJourneyPerf({ journey: 'cold_start', totalMs: 20, clientMs: 10, serverIpcMs: 10 }, '1.0'), null);
  const row = normalizeJourneyPerf({ journey: 'cold_start', totalMs: 20, clientMs: 10,
    serverIpcMs: 10, mainProcessMs: 12, rendererMs: 8, launchCause: 'user' }, '1.0');
  assert.equal(row.version, '1.0');
  assert.equal(row.mainProcessMs, 12);
  assert.equal(row.rendererMs, 8);
  assert.equal(row.launchCause, 'user');
  assert.equal(row.phases, undefined);
});

test('cold start phases plus unaccounted equal mainProcessMs', () => {
  const row = normalizeJourneyPerf({
    journey: 'cold_start',
    totalMs: 20,
    clientMs: 10,
    serverIpcMs: 10,
    mainProcessMs: 12,
    rendererMs: 8,
    launchCause: 'user',
    phases: { module_loading: 4, vault_read: 3, unaccounted: 99 },
    phaseKinds: { vault_read: 'sleep', ignored: 'poll' },
  }, '1.0');
  assert.equal(row.phases.module_loading, 4);
  assert.equal(row.phases.vault_read, 3);
  assert.equal(row.phases.unaccounted, 5);
  assert.deepEqual(row.phaseKinds, { vault_read: 'sleep' });
  const sum = Object.values(row.phases).reduce((total, value) => total + value, 0);
  assert.equal(sum, row.mainProcessMs);
  assert.equal(normalizeJourneyPerf({
    journey: 'cold_start',
    totalMs: 20,
    clientMs: 10,
    serverIpcMs: 10,
    mainProcessMs: 12,
    rendererMs: 8,
    launchCause: 'user',
    phases: { 'Not A Phase': 12 },
  }, '1.0'), null);
});
