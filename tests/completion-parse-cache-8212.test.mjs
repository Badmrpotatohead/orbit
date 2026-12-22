import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parseCompletionEntriesOffThread, mergeCompletionLogProjectionOffThread,
  invalidateCompletionParseCacheOffThread, buildProjectionOffThread,
} from '../src/completion-projection-worker-client.js';
import { prepareCompletionLogProjectionOffThread } from '../src/completion-log-projection-worker-client.js';
import { CompletionOverlayCache } from '../src/completion-overlay-cache.js';
import { getLogPath } from '../src/logger.js';
import {
  createCompletionParseTelemetry, completionParseTelemetrySnapshot,
  flushCompletionParseTelemetry, handleCompletionParseTelemetry,
} from '../src/completion-parse-telemetry.js';

function fixture(t) {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(join(resolve('.orbit/tmp'), '8212-cache-'));
  const path = join(root, 'COMPLETION_LOG.md');
  writeFileSync(path, '| #8212 | ✅ | original | abc8212 | 2026-10-01 |\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, path };
}
function counters(caller) {
  return completionParseTelemetrySnapshot().filter(item => item.caller === caller);
}
function totals(caller) {
  return counters(caller).reduce((sum, item) => ({
    lookups: sum.lookups + item.lookups, parses: sum.parses + item.parses, hits: sum.hits + item.hits,
  }), { lookups: 0, parses: 0, hits: 0 });
}
function parse(path, caller, options = {}, count = 0, number) {
  return parseCompletionEntriesOffThread(path, count, number, { ...options, caller, project: caller });
}

test('worker telemetry reaches the file logger without settling or replacing a result', async t => {
  const f = fixture(t);
  const caller = 'logger-8212';
  assert.equal((await parse(f.path, caller))[0].number, '8212');
  assert.equal((await parse(f.path, caller))[0].number, '8212');
  assert.deepEqual(totals(caller), { lookups: 2, parses: 1, hits: 1 });
  assert.equal(counters(caller)[0].thread, 'worker');
  assert.ok(counters(caller)[0].threadId > 0);
  assert.equal(counters(caller)[0].filesParsed, 1);
  assert.equal(counters(caller)[0].bytesParsed, Buffer.byteLength(readFileSync(f.path, 'utf8')));
  flushCompletionParseTelemetry('test-observation');
  const line = readFileSync(getLogPath(), 'utf8').split('\n').findLast(line => line.includes(`"caller":"${caller}"`));
  const summary = JSON.parse(line.slice(line.indexOf('{')));
  assert.equal(summary.kind, 'summary');
  assert.equal(summary.lookups, 2);
  assert.equal(summary.parses, 1);
  assert.equal(summary.incomplete, true);
  assert.equal(handleCompletionParseTelemetry({ result: ['real-job'] }), false);
  assert.equal(handleCompletionParseTelemetry({ type: 'completion-parse-telemetry', result: ['fake-job'] }), true);
  // Typed messages arriving while a real build is active cannot become its result.
  const built = await buildProjectionOffThread({ slug: 'fixture', commits: [], promptRows: [],
    mergeCompletionLogSpine: true, completionLogPath: f.path });
  assert.equal(built[0].number, '8212');
});

test('minute buckets close on the next event and worker restarts mark incomplete windows', () => {
  let elapsed = 0;
  const lines = [];
  const collector = createCompletionParseTelemetry({ now: () => elapsed, emit: line => lines.push(line) });
  const event = { caller: 'fixture', project: 'orbit', parser: 'markdown-family', pid: 123, threadId: 4, thread: 'worker',
    cache: 'miss', reason: 'cold-worker', parsed: 1, filesParsed: 2, bytesParsed: 400 };
  collector.record(event);
  elapsed = 59_999;
  collector.record({ ...event, cache: 'hit', parsed: 0, filesParsed: 0, bytesParsed: 0 });
  assert.equal(lines.length, 0, 'no timer or per-lookup logging');
  elapsed = 60_000;
  collector.record({ ...event, cache: 'hit', parsed: 0, filesParsed: 0, bytesParsed: 0 });
  const closed = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
  assert.equal(closed.incomplete, false);
  assert.equal(closed.elapsedMs, 60_000);
  assert.equal(closed.lookups, 2);
  assert.equal(closed.parses, 1);
  assert.equal(closed.hits, 1);
  assert.equal(closed.bytesParsed, 400);
  collector.record({ kind: 'worker-stop', pid: 123, threadId: 4 });
  assert.equal(JSON.parse(lines[1].slice(lines[1].indexOf('{'))).incomplete, true);
  collector.record({ kind: 'worker-start', pid: 123, threadId: 5, starts: 2, restarts: 1 });
  assert.equal(JSON.parse(lines.at(-1).slice(lines.at(-1).indexOf('{'))).restarts, 1);
});

test('compatible options, callers, counts and filters reuse one raw AST and return private results', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'COMPLETION_LOG.archive.md'), '## PROMPT #8211 — notes\n**Status:** ✅ Shipped\n**Date:** 2026-09-01\n**Notes:** detailed notes\n');
  const first = await parse(f.path, 'compatible-first', { cache: true, skipNotesSanitize: true });
  first[0].description = 'mutated caller copy';
  const next = await parse(f.path, 'compatible-second', { notesLimit: 3, project: 'different', cache: true }, 1, '8211');
  assert.equal(next.length, 1);
  assert.equal(next[0].number, '8211');
  assert.notEqual(next[0].description, 'mutated caller copy');
  assert.equal(totals('compatible-second').parses, 0);
  assert.equal(totals('compatible-second').hits, 1);
});

test('bounded heads and full families have separate reusable slots', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'COMPLETION_LOG.archive.md'), Array.from({ length: 40 }, (_, i) =>
    `## PROMPT #${8000 - i} — archive\n**Status:** ✅ Shipped\n**Date:** 2026-09-01\n**Notes:** ${'x'.repeat(80)}\n\n`).join(''));
  const bounded = await parse(f.path, 'head-8212', { headBytes: 512 });
  const full = await parse(f.path, 'full-8212');
  assert.ok(full.length > bounded.length);
  assert.deepEqual(await parse(f.path, 'head-8212', { headBytes: 512 }), bounded);
  assert.deepEqual(await parse(f.path, 'full-8212'), full);
  assert.deepEqual(totals('head-8212'), { lookups: 2, parses: 1, hits: 1 });
  assert.deepEqual(totals('full-8212'), { lookups: 2, parses: 1, hits: 1 });
});

test('archive rotation, member addition/removal and changed bytes each reparse once', async t => {
  const f = fixture(t);
  const caller = 'revision-8212';
  const archive = join(f.root, 'COMPLETION_LOG.archive.md');
  const rotated = join(f.root, 'COMPLETION_LOG.001.md');
  const read = () => parse(f.path, caller);
  await read(); await read();
  writeFileSync(archive, '| #8211 | ✅ | archive | abc8211 | 2026-09-01 |\n');
  assert.equal((await read()).length, 2); await read();
  renameSync(archive, rotated);
  assert.equal((await read()).length, 2); await read();
  writeFileSync(rotated, '| #8210 | ✅ | changed content | abc8210 | 2026-08-01 |\n');
  assert.ok((await read()).some(entry => entry.number === '8210')); await read();
  rmSync(rotated);
  assert.equal((await read()).length, 1); await read();
  assert.deepEqual(totals(caller), { lookups: 10, parses: 5, hits: 5 });
  assert.equal(counters(caller)[0].missReasons['revision-changed'], 4);
});

test('explicit invalidation is attributed and confined to the affected family', async t => {
  const a = fixture(t);
  const b = fixture(t);
  await parse(a.path, 'invalidated-8212');
  await parse(b.path, 'unaffected-8212');
  await invalidateCompletionParseCacheOffThread(a.path);
  await parse(a.path, 'invalidated-8212');
  await parse(b.path, 'unaffected-8212');
  assert.equal(counters('invalidated-8212')[0].missReasons.invalidated, 1);
  assert.deepEqual(totals('unaffected-8212'), { lookups: 2, parses: 1, hits: 1 });
  await parse(a.path, 'opt-out-8212', { cache: false });
  assert.equal(counters('opt-out-8212')[0].missReasons['ineligible-options'], 1);
});

test('queue-only corrections overlay unchanged parsed logs with no additional parse', async t => {
  const f = fixture(t);
  flushCompletionParseTelemetry('fresh-test');
  const row = { number: '8212', description: 'original', commit: 'abc8212', status: 'completed', sourceNode: 'NodeA', verificationStatus: 'pending' };
  await mergeCompletionLogProjectionOffThread([row], f.path);
  const corrected = await mergeCompletionLogProjectionOffThread([{ ...row, status: 'partial', sourceNode: 'NodeB', verificationStatus: 'verified' }], f.path);
  assert.equal(corrected[0].status, 'partial');
  assert.equal(corrected[0].sourceNode, 'NodeB');
  assert.equal(corrected[0].verificationStatus, 'verified');
  assert.deepEqual(totals('merge-log-spine'), { lookups: 2, parses: 1, hits: 1 });
});

test('short-lived publication worker telemetry cannot satisfy its result listener', async t => {
  const f = fixture(t);
  const result = await prepareCompletionLogProjectionOffThread({ logPath: f.path, promptLabel: '99999',
    entry: '## PROMPT #99999 — telemetry fixture\n**Status:** ❌ Failed\n**Commit:** none\n**Files changed:** none\n**Date:** 2026-10-01\n**Notes:** failure\n' });
  assert.equal(typeof result.activeHash, 'string');
  assert.equal(result.activeHash.length, 64);
  assert.ok(result.workerMs >= 1);
});

test('nested overlay parser telemetry relays to the main logger without completing an overlay task', async t => {
  const f = fixture(t);
  const cache = new CompletionOverlayCache({ workerCount: 1 });
  t.after(() => cache.close());
  cache._ensureWorkers();
  cache.workers[0].worker.ref(); // a standalone test has no server handle
  const first = await cache.get('fixture', { path: f.root }, 100);
  const second = await cache.get('fixture', { path: f.root }, 100);
  assert.equal(first.entries[0].number, '8212');
  assert.deepEqual(second.entries, first.entries);
  assert.deepEqual(totals('completion-overlay'), { lookups: 2, parses: 1, hits: 1 });
});

test('grouped warnings are emitted once per file revision across workers without hiding parses', () => {
  const lines = [];
  const collector = createCompletionParseTelemetry({ emit: line => lines.push(line) });
  const warning = { kind: 'grouped-header-warning', filePath: 'fixture/archive.md', revision: 'already-computed-1', header: '## PROMPT #1 & #2' };
  collector.record(warning);
  collector.record({ ...warning, threadId: 2 });
  collector.record({ ...warning, revision: 'already-computed-2' });
  assert.equal(lines.length, 2);
});

test('actual parser warns once for an unchanged file even after explicit cache invalidation', async t => {
  const f = fixture(t);
  const grouped = '## PROMPT #10 — legacy (+1 more)\n';
  writeFileSync(f.path, grouped);
  await parse(f.path, 'warning-8212');
  await invalidateCompletionParseCacheOffThread(f.path);
  await parse(f.path, 'warning-8212');
  let warnings = readFileSync(getLogPath(), 'utf8').split('\n').filter(line =>
    line.includes('skipping grouped legacy header') && line.includes(f.path));
  assert.equal(warnings.length, 1);
  writeFileSync(f.path, grouped + '\nnew file revision\n');
  await parse(f.path, 'warning-8212');
  warnings = readFileSync(getLogPath(), 'utf8').split('\n').filter(line =>
    line.includes('skipping grouped legacy header') && line.includes(f.path));
  assert.equal(warnings.length, 2);
  assert.equal(totals('warning-8212').parses, 3, 'warning deduplication does not hide parses');
});

test('server and queue snapshot production callers enable the existing parser cache', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const path = server.slice(server.indexOf('async function _getCompletionEntries('), server.indexOf('async function _getCompletionEntries(') + 2300);
  assert.match(path, /cache: true/);
  assert.match(path, /server-completion-head/);
  assert.doesNotMatch(path, /cache: false/);
  assert.match(readFileSync(new URL('../src/queue-all-worker-snapshots.js', import.meta.url), 'utf8'), /cache: true, caller: 'queue-completion-snapshot'/);
});
