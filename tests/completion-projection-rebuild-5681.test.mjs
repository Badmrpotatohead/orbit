import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import {
  normalizeProjectionRebuildFingerprint,
  projectionRebuildFingerprintMatches,
} from '../src/completion-projection-cache.js';
import { formatCompletionRebuildSummary } from '../src/completion-fast-path.js';
import { buildProjectionOffThread } from '../src/completion-projection-worker-client.js';

test('#5681 persisted rebuild fingerprint requires row state and HEAD to match', () => {
  const base = normalizeProjectionRebuildFingerprint({
    rowCount: 12,
    maxUpdatedAt: '2026-07-22 10:00:00',
    head: 'a'.repeat(40),
  });
  assert.equal(projectionRebuildFingerprintMatches(base, { ...base }), true);
  assert.equal(projectionRebuildFingerprintMatches(base, { ...base, rowCount: 13 }), false);
  assert.equal(projectionRebuildFingerprintMatches(base, { ...base, maxUpdatedAt: '2026-07-22 10:00:01' }), false);
  assert.equal(projectionRebuildFingerprintMatches(base, { ...base, head: 'b'.repeat(40) }), false);
  assert.equal(projectionRebuildFingerprintMatches(base, { ...base, head: null }), false);
});

test('#5681 rebuild summary names its trigger', () => {
  const line = formatCompletionRebuildSummary({
    project: 'orbit',
    rebuildReason: 'external head poll',
    totalMs: 120,
    entryCount: 5,
    gitVerdictMs: 20,
    workerBuildMs: 4,
  });
  assert.match(line, /rebuild_reason=external_head_poll/);
  assert.match(line, /worker_build_ms=4/);
});

test('#5681 a genuine projection build reports non-zero worker time', async () => {
  const entries = await buildProjectionOffThread({
    slug: 'orbit',
    commits: [{
      hash: 'c'.repeat(40),
      shortHash: 'c'.repeat(8),
      committedAt: '2026-07-22T10:00:00.000Z',
      author: 'Orbit Test',
      message: '[Orbit] Prompt #5681 — projection rebuild policy',
      body: '',
      files: ['src/server.js'],
    }],
    promptRows: [{
      id: 5681,
      prompt_number: '5681',
      status: 'completed',
      content: '[Orbit] Prompt #5681 — projection rebuild policy',
      updated_at: '2026-07-22 10:00:00',
    }],
  });
  assert.ok(entries._workerStats?.workerMs > 0, `worker stats were ${JSON.stringify(entries._workerStats)}`);
});

test('#5681 server serializes all project rebuilds and caches commit verdicts by sha', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const runStart = server.indexOf('function _runProjectionRebuildNow');
  const runEnd = server.indexOf('function _scheduleProjectionRebuild', runStart);
  const runBody = server.slice(runStart, runEnd);
  assert.match(runBody, /_ioGovernor\.run\(\s*['"]completionProjection\.rebuild['"]/);
  assert.match(server, /commitVerdictCache\.get\(key\)/);
  assert.match(server, /commitVerdictCache\.set\(fullHash/);
  assert.match(server, /skip_unchanged project=/);
});
