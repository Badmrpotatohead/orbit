// readProjectionCacheOnly must not treat "git commits but zero DB-derived entries" as
// corruption on the v11 incremental path.
//
// Why: entries come from THIS NODE's queue.db while commits come from git. On a
// multi-node setup, a node that did not run the work legitimately has hundreds of
// commits and zero rows. Rejecting that shape returns null, the Completions route falls
// to the bounded provisional fast path, and every row renders "Resolving…" for as long
// as the work lives on the other machine.
//
// Observed live: ~/.orbit/completion-projection/blc.json at
// count=0, commits=500, incrementalProjection.source='queue.db'.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProjectionCacheOnly } from '../src/completion-projection-cache.js';

const HEAD = 'a'.repeat(40);

function cacheDir(payload, slug = 'demo') {
  const base = mkdtempSync(join(tmpdir(), 'orbit-projection-'));
  mkdirSync(join(base, 'completion-projection'), { recursive: true });
  writeFileSync(
    join(base, 'completion-projection', `${slug}.json`),
    JSON.stringify({ schema: 10, slug, head: HEAD, builtAt: new Date(0).toISOString(), ...payload }),
  );
  return base;
}

const commits = Array.from({ length: 500 }, (_, i) => ({ hash: String(i).padStart(40, 'b') }));

describe('readProjectionCacheOnly — empty entries', () => {
  test('incremental queue.db projection with commits and ZERO entries is served, not rejected', () => {
    const baseDir = cacheDir({
      count: 0,
      commits,
      entries: [],
      incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
    });
    const cached = readProjectionCacheOnly('demo', { baseDir });
    assert.ok(cached, 'a node that did not run the work has no rows — that is not corruption');
    assert.equal(cached.entries.length, 0);
  });

  test('the same shape on the FULL projection path is still rejected as corrupt', () => {
    const baseDir = cacheDir({ count: 0, commits, entries: [] }); // no incrementalProjection
    assert.equal(
      readProjectionCacheOnly('demo', { baseDir }), null,
      'full projections derive entries from git, so commits-without-entries remains a corruption signal',
    );
  });

  test('a populated incremental projection is unaffected', () => {
    const baseDir = cacheDir({
      count: 2,
      commits,
      entries: [{ number: '1' }, { number: '2' }],
      incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
    });
    assert.equal(readProjectionCacheOnly('demo', { baseDir })?.entries.length, 2);
  });

  test('a head mismatch still rejects, on either path', () => {
    const baseDir = cacheDir({
      count: 0,
      commits,
      entries: [],
      incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
    });
    assert.equal(readProjectionCacheOnly('demo', { baseDir, expectedHead: 'c'.repeat(40) }), null);
    assert.ok(readProjectionCacheOnly('demo', { baseDir, expectedHead: HEAD }));
  });

  test('a missing commits array is still rejected', () => {
    const baseDir = cacheDir({
      count: 0,
      entries: [],
      incrementalProjection: { algorithmVersion: 11, source: 'queue.db' },
    });
    assert.equal(readProjectionCacheOnly('demo', { baseDir }), null);
  });
});
