import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { MemtraceProxy } from '../src/memtrace-proxy.js';
import {
  evaluateMemtraceStoreHealth,
  loadMemtraceStoreHealthMetadata,
  readMemtraceWalWarningTail,
  saveMemtraceStoreHealthMetadata,
  updateMemtraceStoreBaseline,
} from '../src/memtrace-store-health.js';

test('synthetic corrupt store quarantines and blocks queries', async () => {
  const verdict = evaluateMemtraceStoreHealth({
    storeId: 'C:\\Sivants Projects\\.memdb',
    size: 400,
    baselineSize: 100,
    nodeCount: 0,
    edgeCount: 0,
    indexedRepoCount: 1,
    walSkipWarningCount: 4,
  });

  assert.equal(verdict.quarantined, true);
  assert.deepEqual(verdict.reasons, ['Size anomaly detected', 'Persistent WAL corruption']);

  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ results: [{ file_path: 'src/server.js', name: 'createApp' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;
    proxy.setStoreQuarantine(verdict.storeId, verdict);

    const result = await proxy.search({
      query: 'create app',
      repo_id: 'Orbit',
      scope_source: 'explicit_repo_id',
    });

    assert.equal(result.quarantined, true);
    assert.equal(result.reason, 'store-quarantined');
    assert.equal(requests.some((url) => url.includes('/api/search')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('healthy recovering zero-coverage store remains active', () => {
  const verdict = evaluateMemtraceStoreHealth({
    storeId: 'store',
    size: 400,
    baselineSize: 100,
    nodeCount: 0,
    edgeCount: 0,
    indexedRepoCount: 1,
    loading: true,
    walSkipWarningCount: 4,
  });

  assert.equal(verdict.quarantined, false);
  assert.equal(verdict.recovering, true);
});

test('baseline metadata persists across restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-memtrace-health-'));
  const metadataPath = join(root, 'health.json');
  try {
    const metadata = updateMemtraceStoreBaseline({ version: 1, stores: {} }, 'store-a', {
      size: 123,
      nodeCount: 10,
      edgeCount: 1,
    });
    await saveMemtraceStoreHealthMetadata(metadataPath, metadata);
    const loaded = await loadMemtraceStoreHealthMetadata(metadataPath);
    assert.equal(loaded.stores['store-a'].baselineSize, 123);
    assert.match(loaded.stores['store-a'].lastHealthyAt, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('log tail counts rotated WAL skip warnings without throwing on missing files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-memtrace-log-'));
  try {
    const current = join(root, 'memcore-server.log');
    const rotated = join(root, 'memcore-server.log.1');
    await writeFile(current, 'ok\nwarning: WAL skip detected\nskipping WAL segment\n', 'utf8');
    await writeFile(rotated, 'skip old WAL frame\n', 'utf8');

    const result = await readMemtraceWalWarningTail([current, rotated, join(root, 'missing.log')], { tailBytes: 1024 });
    assert.equal(result.warningCount, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
