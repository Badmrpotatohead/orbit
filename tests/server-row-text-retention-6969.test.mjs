import assert from 'node:assert/strict';
import test from 'node:test';

import { BoundedTtlCache } from '../src/bounded-ttl-cache.js';
import { ByteBudgetLruCache } from '../src/byte-budget-lru.js';
import {
  createCompletionsResponseCache,
  COMPLETIONS_RESPONSE_CACHE_MAX_BYTES,
} from '../src/completions-projection-cache.js';
import {
  boundQueueRowWorkingMemory,
  createQueueAllRowBuildToken,
} from '../src/queue-all-builder.js';
import {
  diagnosticStringPoolSnapshot,
  internDiagnosticString,
  resetDiagnosticStringPoolForTests,
} from '../src/diagnostic-string-pool.js';
import { createServerMemoryGuard } from '../src/server-memory-guard.js';
import {
  AGENT_METADATA_MAX_BYTES,
  compactAgentPromptReference,
  measureAgentMetadataBytes,
} from '../src/agent-retained-metadata.js';

const MB = 1024 * 1024;
const ROW_CACHE_BYTES = 4 * MB;
const RESPONSE_CACHE_BYTES = 8 * MB;

test('6000 large queue rows cannot warm text caches past the documented byte budgets', () => {
  const rows = Array.from({ length: 6_000 }, (_, index) => ({
    id: index + 1,
    project: `project-${index % 3}`,
    status: 'completed',
    updated_at: `revision-${index}`,
    content: `Prompt ${index} ${'p'.repeat(8 * 1024)}`,
    review_text: JSON.stringify({ verdict: 'NEEDS_FIX', evidence: 'r'.repeat(4 * 1024) }),
    terminal_reason: JSON.stringify({
      state: 'FAILED',
      headline: 'Guard binary is healthy, but this runner\'s internally spawned tool shells do not pass through Orbit\'s process APIs.',
      evidence: { diagnostic: 'e'.repeat(16 * 1024) },
    }),
    metadata: { title: `Synthetic ${index}`, retainedBlob: 'm'.repeat(4 * 1024) },
  }));

  const rowSnapshots = new ByteBudgetLruCache({ maxBytes: ROW_CACHE_BYTES, maxEntries: 6_000 });
  const routeResponses = new BoundedTtlCache({ maxBytes: RESPONSE_CACHE_BYTES, maxEntries: 32, now: () => 1 });
  const completions = createCompletionsResponseCache();
  for (const row of rows) {
    const token = createQueueAllRowBuildToken(row);
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(token.includes(row.review_text), false);
    const compact = boundQueueRowWorkingMemory({ ...row, metadata: { ...row.metadata } }, { idle: true });
    assert.equal(compact.review_text, null);
    assert.ok(compact.content.length <= 160);
    assert.ok(Buffer.byteLength(compact.terminal_reason, 'utf8') <= 8 * 1024 + 256);
    rowSnapshots.set(row.id, compact);
    routeResponses.set(String(indexKey(row.id)), JSON.stringify(compact), { ttlMs: 60_000, now: () => 1 });
    completions.set(row.project, `shape-${row.id % 8}`, `revision-${row.id}`, JSON.stringify(compact));
  }

  assert.ok(rowSnapshots.retainedBytes <= ROW_CACHE_BYTES);
  assert.ok(routeResponses.snapshotMetrics().retainedBytes <= RESPONSE_CACHE_BYTES);
  assert.ok(completions.diagnostics().retainedBytes <= COMPLETIONS_RESPONSE_CACHE_MAX_BYTES);
  assert.ok(
    rowSnapshots.retainedBytes + routeResponses.snapshotMetrics().retainedBytes + completions.diagnostics().retainedBytes
      <= ROW_CACHE_BYTES + RESPONSE_CACHE_BYTES + COMPLETIONS_RESPONSE_CACHE_MAX_BYTES,
  );
});

function indexKey(id) {
  return `queue-all:${id % 64}`;
}

test('repeated guard diagnostics are interned once', () => {
  resetDiagnosticStringPoolForTests();
  const sentence = 'Guard binary is healthy, but this runner\'s internally spawned tool shells do not pass through Orbit\'s process APIs.';
  const copies = Array.from({ length: 6_000 }, () => internDiagnosticString(`${sentence}`));
  assert.equal(new Set(copies).size, 1);
  assert.equal(diagnosticStringPoolSnapshot().entries, 1);
});

test('live-agent metadata excludes transport buffers and remains capped across nine agents', () => {
  const records = Array.from({ length: 9 }, (_, index) => ({
    sessionId: `session-${index}`,
    queueRowId: index + 1,
    promptDesc: `Synthetic agent ${index}`,
    _promptContent: compactAgentPromptReference(`Prompt ${index} ${'p'.repeat(8 * 1024)}`),
    _observedLiveness: { lastSignal: 'output', sequence: index },
    _child: { retainedPtyOutput: 'o'.repeat(4 * MB) },
    _codexStreamContext: { buffer: 's'.repeat(MB) },
  }));
  const measured = records.map(measureAgentMetadataBytes);
  assert.ok(records.every(record => record._promptContent.length <= 160));
  assert.ok(measured.every(bytes => bytes <= AGENT_METADATA_MAX_BYTES));
  assert.ok(measured.reduce((sum, bytes) => sum + bytes, 0) <= AGENT_METADATA_MAX_BYTES * records.length);
});

test('critical deferred restart keeps snapshots opt-in and logs one category line', () => {
  const snapshots = [];
  const logs = [];
  const guard = createServerMemoryGuard({
    snapshotDir: 'fixture',
    diagnosticsPath: null,
    memoryUsage: () => ({ heapUsed: 200 * MB, rss: 200 * MB, external: 0, arrayBuffers: 0 }),
    ensureDir: () => {},
    writeHeapSnapshot: path => { snapshots.push(path); return path; },
    captureDiagnostics: () => ({ owners: { liveProcessRecords: 5, cliStreams: { retainedTailBytes: 1024 } } }),
    canRestart: () => ({ safe: false, reason: 'live-processes:5' }),
    log: line => logs.push(line),
    snapshotHeapMb: 100,
    restartHeapMb: 150,
    consecutiveCriticalSamples: 1,
    consecutiveRestartSamples: 1,
    heapSnapshotEnabled: false,
  });
  guard.sample();
  guard.sample();
  assert.equal(snapshots.length, 0);
  assert.equal(logs.filter(line => line.includes('critical retention inventory:')).length, 1);
});
