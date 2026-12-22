import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeCompletionLogSpine } from '../src/completion-projection-log-merge.js';
import { mergeCompletionLogProjectionOffThread } from '../src/completion-projection-worker-client.js';
import { classifyProjectionInvalidationPath, isCompletionLogFamilyPath } from '../src/projection-backpressure.js';
import { CompletionProjectionDeltaController } from '../src/completion-projection-incremental.js';
import { startWatcher } from '../src/watcher.js';

const tempDirs = new Set();

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-log-spine-6379-'));
  tempDirs.add(dir);
  return dir;
}

test.afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

test('log spine overlays matching local evidence, preserves local-only rows, and exposes number collisions', () => {
  const logs = [
    { number: '1', status: '✅ Shipped', description: 'Real project bootstrap', commit: 'abc0001', date: '2026-07-01', sourceNode: 'ChrisPC' },
    { number: '2', status: '✅ Shipped', description: 'Shared implementation', commit: 'abc0002', date: '2026-07-02', sourceNode: 'ChrisPC' },
    { number: '1417', status: '✅ Shipped', description: 'Newest remote history', commit: 'abc1417', date: '2026-07-16', sourceNode: 'legacy' },
  ];
  const locals = [
    { number: '1', status: 'failed', description: 'Mac bring-up smoke test', queueRowId: 1, source: 'queue-stub', flags: [] },
    { number: '2', status: 'completed', description: 'Shared implementation', commit: 'abc0002', queueRowId: 2, source: 'orbit-prompt', model: 'codex', flags: [] },
    { number: '1595', status: 'failed', description: 'Local-only smoke failure', queueRowId: 3, source: 'queue-stub', flags: [] },
  ];

  const merged = mergeCompletionLogSpine(logs, locals);
  assert.equal(merged.length, 5);
  const ones = merged.filter(entry => entry.number === '1');
  assert.equal(ones.length, 2, 'git truth and local orphan both remain visible');
  assert.equal(ones.find(entry => entry.source === 'completion-log')?.ranOnAnotherNode, true);
  assert.equal(ones.find(entry => entry.queueRowId === 1)?.localQueueOrphan, true);
  assert.ok(ones.find(entry => entry.queueRowId === 1)?.flags.includes('log-number-collision'));

  const two = merged.filter(entry => entry.number === '2');
  assert.equal(two.length, 1, 'matching local row overlays its log spine entry');
  assert.equal(two[0].queueRowId, 2);
  assert.equal(two[0].model, 'codex');
  assert.ok(two[0].flags.includes('completion-log-overlay'));

  assert.equal(merged.find(entry => entry.number === '1417')?.sourceNode, 'another node');
  assert.equal(merged.find(entry => entry.number === '1595')?.queueRowId, 3);
});

test('projection worker parses only the configured shared active/archive family', async () => {
  const dir = tempDir();
  const main = join(dir, 'COMPLETION_LOG.md');
  writeFileSync(main, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '| #10 | ✅ | Legacy active | abc0010 | 2026-08-10 |',
  ].join('\n'));
  writeFileSync(join(dir, 'COMPLETION_LOG.archive.md'), [
    '## PROMPT #9 — Legacy archive',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-08-09',
    '**Commit:** abc0009',
    '**Notes:** Legacy detail.',
  ].join('\n'));
  writeFileSync(join(dir, 'COMPLETION_LOG.Chriss-Mac-mini.md'), [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '| #11 | ✅ | Node active | abc0011 | 2026-08-11 |',
  ].join('\n'));
  writeFileSync(join(dir, 'COMPLETION_LOG.Chriss-Mac-mini.archive.md'), [
    '## PROMPT #8 — Node archive',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-08-08',
    '**Commit:** abc0008',
    '**Source Node:** Chriss-Mac-mini',
    '**Notes:** Node detail.',
  ].join('\n'));

  const merged = await mergeCompletionLogProjectionOffThread([], main);
  assert.deepEqual(new Set(merged.map(entry => entry.number)), new Set(['9', '10']));
  assert.equal(merged.some(entry => ['8', '11'].includes(entry.number)), false, 'retired per-node files are ignored');
  assert.ok(merged.every(entry => entry.ranOnAnotherNode === true));
});

test('completion-log invalidation matches the filename family instead of enumerating nodes', () => {
  for (const name of [
    'COMPLETION_LOG.md',
    'COMPLETION_LOG.archive.md',
    'COMPLETION_LOG.Chriss-Mac-mini.md',
    'COMPLETION_LOG.Chriss-Mac-mini.archive.md',
    'COMPLETION_LOG.FutureNode_42.archive.md',
  ]) assert.equal(isCompletionLogFamilyPath(name), true, name);
  assert.equal(isCompletionLogFamilyPath('COMPLETION_LOG.md.bak'), false);

  const project = { path: 'C:/repo', completion_log: 'COMPLETION_LOG.md' };
  const classification = classifyProjectionInvalidationPath(
    project,
    'C:/repo/COMPLETION_LOG.UnseenNode.archive.md',
  );
  assert.deepEqual(classification, {
    priority: 'low',
    kind: 'completion-log-family',
    pattern: 'COMPLETION_LOG[.<node>][.archive].md',
  });
});

test('re-merging an immutable snapshot does not duplicate prior log-spine rows', () => {
  const logs = [{ number: '5', status: '✅ Shipped', description: 'Remote', commit: 'abc0005', date: '2026-08-05' }];
  const once = mergeCompletionLogSpine(logs, []);
  const twice = mergeCompletionLogSpine(logs, once);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].source, 'completion-log');
});

test('log mtime invalidation can publish a snapshot without auditing queue rows or git history', async () => {
  const batches = [];
  let applyCount = 0;
  const controller = new CompletionProjectionDeltaController({
    coalesceDelayMs: 0,
    derive: async batch => {
      batches.push(batch);
      return { rows: [], commitFacts: [], telemetry: {} };
    },
    currentInputHash: async () => null,
    apply: async () => { applyCount += 1; },
  });
  controller.invalidate({ project: 'orbit', snapshotRefresh: true, reason: 'completion-log-family' });
  await controller.whenIdle();
  controller.stop();

  assert.equal(batches.length, 1);
  assert.equal(batches[0].snapshotRefresh, true);
  assert.equal(batches[0].fullAudit, false);
  assert.deepEqual(batches[0].rowIds, []);
  assert.deepEqual(batches[0].commitHashes, []);
  assert.equal(applyCount, 1);
});

test('project watcher observes the configured shared completion log', async () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'context'));
  writeFileSync(join(dir, 'COMPLETION_LOG.md'), '# Completion Log\n');
  let watcher = null;
  try {
    const observed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('shared completion-log watcher timed out')), 8_000);
      watcher = startWatcher({
        fixture: { path: dir, completion_log: 'COMPLETION_LOG.md', context_dir: 'context' },
      }, (slug, details) => {
        if (!String(details?.changedPath || '').endsWith('COMPLETION_LOG.md')) return;
        clearTimeout(timer);
        resolve({ slug, details });
      });
    });
    watcher = await watcher;
    await new Promise(resolve => watcher.once('ready', resolve));
    writeFileSync(join(dir, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log -->\n');
    const delivered = await observed;
    assert.equal(delivered.slug, 'fixture');
    assert.match(delivered.details.changedPath, /COMPLETION_LOG\.md$/);
  } finally {
    await watcher?.close?.();
  }
});
