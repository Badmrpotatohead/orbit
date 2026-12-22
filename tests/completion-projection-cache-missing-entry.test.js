import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { readProjectionCache, readProjectionCacheAsync } from '../src/completion-projection-cache.js';

test('missing projection cache returns null instead of dereferencing an absent parse-cache entry', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'orbit-projection-missing-'));
  try {
    assert.equal(readProjectionCache('never-built', cacheRoot), null);
    assert.equal(await readProjectionCacheAsync('never-built', cacheRoot), null);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});
