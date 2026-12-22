import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { parseCompletionEntriesAsync } from './parser.js';

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))] || 0;
}

function completionLog(seed, count = 3_000) {
  return Array.from({ length: count }, (_, index) => [
    `## PROMPT #${seed + index} — Worker parse ${index}`,
    '**Status:** ✅ Shipped',
    `**Date:** 2026-08-${String((index % 28) + 1).padStart(2, '0')}`,
    `**Commit:** ${'a'.repeat(7)}`,
    '**Notes:** completion parsing stays off the request event loop.',
    '',
  ].join('\n')).join('\n');
}

test('concurrent cold completion parses keep main-loop lag p95 below 30ms', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-completion-cache-'));
  try {
    const paths = await Promise.all([0, 1, 2, 3].map(async (offset) => {
      const path = join(directory, `project-${offset}-COMPLETION_LOG.md`);
      await writeFile(path, completionLog(10_000 + (offset * 4_000)), 'utf8');
      return path;
    }));
    // Start the reusable worker before measuring its request-serving phase.
    await parseCompletionEntriesAsync(paths[0], 1);

    const gaps = [];
    let previous = performance.now();
    const heartbeat = setInterval(() => {
      const current = performance.now();
      gaps.push(current - previous - 2);
      previous = current;
    }, 2);
    await Promise.all(paths.map(path => parseCompletionEntriesAsync(path, 100)));
    clearInterval(heartbeat);

    assert.ok(gaps.length > 10, 'the main-loop heartbeat should continue while cold parses run');
    assert.ok(percentile(gaps, 0.95) < 30, `p95 event-loop lag was ${percentile(gaps, 0.95).toFixed(1)}ms`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
