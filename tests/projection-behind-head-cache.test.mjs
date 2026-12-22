// A projection cache built at an older HEAD is BEHIND, not wrong.
//
// readProjectionCacheOnly rejects on `cached.head !== expectedHead`. The cache-only
// overlay used that strict read and, on a miss, returned availability:'warming' with no
// entries — which makes /completions/:project fall to the bounded provisional fast path
// and render every row as "Resolving…".
//
// On a repo taking continuous [orbit-auto] bookkeeping commits, the head moves again
// before the rebuild chasing it has landed, so that state is permanent rather than
// transient. Observed: code-orbit 4 commits ahead of its own projection minutes after a
// rebuild, pinned to "Resolving…", while quieter projects displayed normally.
//
// These tests pin the reader's contract, which is what the overlay's fallback depends on:
// the strict read still rejects a behind-head cache, and the unqualified read still
// returns it.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProjectionCacheOnly } from '../src/completion-projection-cache.js';

const BUILT_AT_HEAD = 'a'.repeat(40);
const MOVED_ON_HEAD = 'b'.repeat(40);

function cacheAt(head, entries) {
  const base = mkdtempSync(join(tmpdir(), 'orbit-behind-head-'));
  mkdirSync(join(base, 'completion-projection'), { recursive: true });
  writeFileSync(join(base, 'completion-projection', 'demo.json'), JSON.stringify({
    schema: 10,
    slug: 'demo',
    head,
    builtAt: new Date(0).toISOString(),
    count: entries.length,
    commits: Array.from({ length: 500 }, (_, i) => ({ hash: String(i).padStart(40, 'c') })),
    entries,
    incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
  }));
  return base;
}

describe('projection cache — HEAD moved on after the build', () => {
  const entries = [{ number: '5860' }, { number: '5859' }];

  test('the strict read rejects a behind-head cache — this is the miss the overlay sees', () => {
    const baseDir = cacheAt(BUILT_AT_HEAD, entries);
    assert.equal(readProjectionCacheOnly('demo', { baseDir, expectedHead: MOVED_ON_HEAD }), null);
  });

  test('the unqualified read returns that same cache, with its entries intact', () => {
    const baseDir = cacheAt(BUILT_AT_HEAD, entries);
    const behind = readProjectionCacheOnly('demo', { baseDir });
    assert.ok(behind, 'a cache is present and structurally valid — only its head is older');
    assert.equal(behind.entries.length, 2);
    assert.equal(behind.head, BUILT_AT_HEAD);
  });

  test('a head-matched read is unaffected', () => {
    const baseDir = cacheAt(BUILT_AT_HEAD, entries);
    assert.equal(readProjectionCacheOnly('demo', { baseDir, expectedHead: BUILT_AT_HEAD })?.entries.length, 2);
  });

  test('the fallback cannot resurrect a structurally invalid cache', () => {
    // Missing commits array — rejected on BOTH paths, so serving-when-behind never
    // becomes a way to smuggle a corrupt cache through.
    const base = mkdtempSync(join(tmpdir(), 'orbit-behind-head-'));
    mkdirSync(join(base, 'completion-projection'), { recursive: true });
    writeFileSync(join(base, 'completion-projection', 'demo.json'), JSON.stringify({
      schema: 10, slug: 'demo', head: BUILT_AT_HEAD, count: 0, entries: [],
      incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
    }));
    assert.equal(readProjectionCacheOnly('demo', { baseDir: base }), null);
    assert.equal(readProjectionCacheOnly('demo', { baseDir: base, expectedHead: BUILT_AT_HEAD }), null);
  });
});
