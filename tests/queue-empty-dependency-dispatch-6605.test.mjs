import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  getQueueEntryDependencies,
  normalizeStoredQueueDependencies,
  parseDependsOn,
  readQueueEntryDependencies,
  scanQueueRowsForDependencyDispatch,
} from '../src/queue.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
const routesSource = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');

function oldSyntheticHelper(value) {
  return parseDependsOn(`depends_on: ${value || ''}`);
}

test('red: the old synthetic helper still throws on a cleared column', () => {
  assert.throws(
    () => oldSyntheticHelper(null),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION'
      && /Invalid dependency declaration on line 1/.test(error.message),
  );
  assert.throws(
    () => oldSyntheticHelper(''),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
  assert.throws(
    () => oldSyntheticHelper('   '),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
});

test('null, empty, and whitespace-only stored dependencies return [] without building depends_on: ', () => {
  assert.deepEqual(normalizeStoredQueueDependencies(null), []);
  assert.deepEqual(normalizeStoredQueueDependencies(undefined), []);
  assert.deepEqual(normalizeStoredQueueDependencies(''), []);
  assert.deepEqual(normalizeStoredQueueDependencies('   '), []);
  assert.equal(serverSource.includes('depends_on: ${value || \'\'}'), false);
  assert.equal(serverSource.includes('depends_on: ${value || ""}'), false);
});

test('cleared stored dependency falls back to a valid content declaration', () => {
  const entry = {
    depends_on: null,
    content: '[Orbit] Prompt #6605 — follow-up\ncomplexity: low\ndepends_on: #5, #6\n\nBody',
  };
  assert.deepEqual(getQueueEntryDependencies(entry), ['5', '6']);
});

test('cleared stored dependency with no content declaration is immediately eligible', () => {
  const entry = {
    id: 10920,
    status: 'retrying',
    depends_on: null,
    content: '[Orbit] Prompt #6599 — restore retries\ncomplexity: high\n\nBody',
  };
  const result = readQueueEntryDependencies(entry);
  assert.equal(result.ok, true);
  assert.deepEqual(result.deps, []);
});

test('valid single, multiple, suffixed, and cross-project stored dependencies still parse', () => {
  assert.deepEqual(normalizeStoredQueueDependencies('5'), ['5']);
  assert.deepEqual(normalizeStoredQueueDependencies('#5, #6'), ['5', '6']);
  assert.deepEqual(normalizeStoredQueueDependencies('5577a'), ['5577a']);
  assert.deepEqual(normalizeStoredQueueDependencies('orbit # 5577'), ['orbit#5577']);
  assert.deepEqual(getQueueEntryDependencies({
    depends_on: '42, orbit#5577',
    content: 'depends_on: 99',
  }), ['42', 'orbit#5577']);
});

test('empty user-authored depends_on, annotated prose, and invalid tokens remain rejected', () => {
  assert.throws(
    () => parseDependsOn('[Orbit] Prompt #8 — Draft\ncomplexity: high\ndepends_on:'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
  assert.throws(
    () => parseDependsOn('[Orbit] Prompt #8 — Draft\ncomplexity: high\ndepends_on: #5 (tenant foundation)'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
  assert.throws(
    () => parseDependsOn('[Orbit] Prompt #8 — Draft\ncomplexity: high\nDepends on Marketing Prompt #5'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION',
  );
  assert.throws(
    () => normalizeStoredQueueDependencies('orbit5577'),
    (error) => error?.code === 'INVALID_DEPENDENCY_DECLARATION'
      && /Invalid depends_on token "orbit5577"/.test(error.message),
  );
  assert.throws(
    () => getQueueEntryDependencies({
      depends_on: 'not-a-prompt',
      content: '[Orbit] Prompt #8 — Draft\ncomplexity: high\n\nBody',
    }),
    /Invalid depends_on token "not-a-prompt"/,
  );
});

test('one malformed legacy row is held while a later valid retrying row stays dispatchable', () => {
  const malformed = {
    id: 1,
    status: 'pending',
    depends_on: 'not-a-prompt',
    content: '[Orbit] Prompt #1 — malformed\ncomplexity: low\n\nBody',
  };
  const retrying = {
    id: 10920,
    status: 'retrying',
    depends_on: null,
    content: '[Orbit] Prompt #6599 — reclaim\ncomplexity: high\n\nBody',
  };
  const { ready, held } = scanQueueRowsForDependencyDispatch([malformed, retrying]);
  assert.equal(held.length, 1);
  assert.equal(held[0].row.id, 1);
  assert.equal(held[0].error.code, 'INVALID_DEPENDENCY_DECLARATION');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].row.id, 10920);
  assert.deepEqual(ready[0].deps, []);
});

test('repeated scans of a q10920-shaped retrying row do not invent extra launch identities', () => {
  const row = {
    id: 10920,
    status: 'retrying',
    depends_on: null,
    content: '[Orbit] Prompt #6599 — reclaim\ncomplexity: high\n\nBody',
  };
  const first = scanQueueRowsForDependencyDispatch([row]);
  const second = scanQueueRowsForDependencyDispatch([row]);
  assert.deepEqual(first.ready.map(({ row: item }) => item.id), [10920]);
  assert.deepEqual(second.ready.map(({ row: item }) => item.id), [10920]);
  assert.match(queueSource, /AND state IN \('claimed', 'settling'\)/);
  assert.match(queueSource, /status IN \('pending', 'retrying'\)/);
});

test('project dispatch tick catches INVALID_DEPENDENCY_DECLARATION and continues the scan', () => {
  const start = serverSource.indexOf('const checkDependencies = (entry) => {');
  const end = serverSource.indexOf('if (countRunningQueueSessions(slug) >= maxParallel)', start);
  const body = serverSource.slice(start, end);
  assert.match(body, /error\?\.code !== 'INVALID_DEPENDENCY_DECLARATION'/);
  assert.match(body, /persistInvalidDependencyHold\(entry\.id, error\)/);
  assert.match(body, /return false;/);
  assert.match(serverSource, /for \(const row of pending\) \{/);
  assert.match(serverSource, /if \(!checkDependencies\(row\)\) continue;/);
  assert.doesNotMatch(body, /depends_on: \$\{value \|\| ''\}/);
});

// Retry-row dependency release and approval preservation are exercised through
// the real native service and route in native-queue-actions-8002.test.mjs.
