import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('queue pause and conflict-state endpoint share the byte-level conflict evaluator', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const detector = server.slice(server.indexOf('async function detectConflictState'), server.indexOf('async function getConflictState'));
  const pauseScan = server.slice(server.indexOf('async function scanQueueMergeMarkers'), server.indexOf('async function safePrePullStashPop'));
  assert.match(detector, /evaluateTrackedWorkingTreeConflictState/);
  assert.match(pauseScan, /_evaluateTrackedWorkingTreeConflictState/);
  assert.doesNotMatch(detector, /diff['"],\s*['"]--check/);
  assert.doesNotMatch(pauseScan, /diff['"],\s*['"]--check/);
});

test('conflict banner describes actual evidence and never claims git diff --check found markers', async () => {
  const pipeline = await readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.doesNotMatch(pipeline, /git diff --check reports unresolved conflict markers/);
  assert.match(pipeline, /Real conflict markers found in:/);
  assert.match(pipeline, /Unmerged index entries found in:/);
});
