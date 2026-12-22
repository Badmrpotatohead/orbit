import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { applyPipelineOutcome } from '../src/pipeline-error-authority.js';
import { buildQueueAllCanonicalPayload, buildQueueAllPayload } from '../src/queue-all-builder.js';

const root = path.resolve(import.meta.dirname, '..');
const NOW = Date.parse('2026-07-12T12:00:00.000Z');
const params = { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 };
const config = { projects: { orbit: { display_name: 'Orbit' } } };

const builderSource = readFileSync(path.join(root, 'src/queue-all-builder.js'), 'utf8');
const routeSource = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const contractSource = readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');

const storeContext = vm.createContext({ console });
storeContext.globalThis = storeContext;
vm.runInContext(contractSource, storeContext, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, storeContext, { filename: 'pipeline-store.js' });
const store = storeContext.OrbitPipelineStore;

const PRODUCTION_ERRORS_PREDICATE = /const _rpIsActionableFailure = \(item\) => item\?\.pipelineOutcome\?\.kind === 'actionable_failure'\s*&& item\?\.pipelineOutcome\?\.actionAvailable === true;/;

function productionIsActionableFailure(item) {
  return item?.pipelineOutcome?.kind === 'actionable_failure'
    && item?.pipelineOutcome?.actionAvailable === true;
}

function representativeRows() {
  return [
    {
      id: 10677,
      project: 'orbit',
      prompt_number: 6439,
      content: '[Orbit] Prompt #6439 — retryable worker failure',
      status: 'failed',
      error: 'worker fixture boom',
      terminal_reason: JSON.stringify({ state: 'FAILED', finalState: 'FAILED', headline: 'retryable worker failure' }),
      verdict: 'failed',
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
    },
    {
      id: 10681,
      project: 'orbit',
      prompt_number: 6446,
      content: '[Orbit] Prompt #6446 — second retryable worker failure',
      status: 'failed',
      error: 'second worker fixture boom',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'second retryable worker failure' }),
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:31:00',
    },
    {
      id: 2001,
      project: 'orbit',
      prompt_number: 7001,
      content: '[Orbit] Prompt #7001 — shipped resolved',
      status: 'completed',
      commit_verified_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      has_verified_owned_task_commit: 1,
      report_status: 'Shipped',
      report_seen_at: '2026-07-12T11:30:00.000Z',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Shipped' }),
      verdict: 'shipped',
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
    },
    {
      id: 2002,
      project: 'orbit',
      prompt_number: 7002,
      content: '[Orbit] Prompt #7002 — completed without commit',
      status: 'completed',
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
    },
    {
      id: 2003,
      project: 'orbit',
      prompt_number: 7003,
      content: '[Orbit] Prompt #7003 — evidence incomplete review',
      status: 'partial',
      terminal_reason: JSON.stringify({ state: 'EVIDENCE_INCOMPLETE', headline: 'evidence incomplete' }),
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
    },
    {
      id: 2004,
      project: 'orbit',
      prompt_number: 7004,
      content: '[Orbit] Prompt #7004 — cancelled resolved',
      status: 'cancelled',
      terminal_reason: JSON.stringify({ state: 'CANCELLED', headline: 'cancelled' }),
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
    },
    {
      id: 2005,
      project: 'orbit',
      prompt_number: 7005,
      content: '[Orbit] Prompt #7005 — non-retryable failed',
      status: 'failed',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'dismissed failure', retryable: false }),
      created_at: '2026-07-12 11:00:00',
      completed_at: '2026-07-12 11:30:00',
      // Worker snapshot rows carry this precomputed token after finalization.
      __queueAllFinalization: {
        finalState: 'FAILED',
        displayStatus: 'failed',
        status: 'failed',
        verdict: 'failed',
        retryable: false,
        terminalReason: { state: 'FAILED', headline: 'dismissed failure', retryable: false },
      },
    },
  ];
}

function emptyOverlays() {
  return {
    completions: new Map(),
    projections: new Map(),
    qa: new Map(),
    counters: {},
  };
}

function buildLegacyPayload(rows) {
  return buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    nowMs: NOW,
    params,
    config,
  });
}

async function buildCanonicalPayload(rows) {
  return buildQueueAllCanonicalPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    readSnapshots: async () => emptyOverlays(),
    nowMs: NOW,
    params,
    config,
  });
}

function parseWorkerBody(result) {
  assert.equal(typeof result.body, 'string');
  return JSON.parse(result.body);
}

function byRowId(items) {
  return new Map(items.map((item) => [item.queueRowId, item]));
}

function errorsView(items) {
  return store.partitionPipelineView(items, {
    feedFilter: 'errors',
    isActionableFailure: productionIsActionableFailure,
  });
}

test('#6450a worker applies shared pipelineOutcome after reconciliation and before sanitize', () => {
  assert.match(builderSource, /import \{ applyPipelineOutcome \} from '\.\/pipeline-error-authority\.js';/);
  const applyAt = builderSource.indexOf('for (const item of items) applyPipelineOutcome(item);');
  const reconcileAt = builderSource.lastIndexOf('reconcileExposedStatusTriple');
  const sanitizeAt = builderSource.indexOf('sanitizeItems(items);');
  assert.ok(applyAt > 0, 'canonical builder must apply the shared authority');
  assert.ok(reconcileAt > 0 && applyAt > reconcileAt, 'outcome must be applied after final-state reconciliation');
  assert.ok(sanitizeAt > applyAt, 'outcome must be applied before sanitization/serialization');
  assert.match(routeSource, /for \(const item of items\) applyPipelineOutcome\(item\);/);
  assert.match(pipelineSource, PRODUCTION_ERRORS_PREDICATE);
  assert.match(
    pipelineSource,
    /const _itemNeedsAttention = \(item\) => \{\s*return _rpIsActionableFailure\(item\);\s*\};/,
  );
});

test('#6450a canonical worker payload crosses the production Errors filter', async () => {
  const rows = representativeRows();
  const canonicalResult = await buildCanonicalPayload(rows);
  const canonical = parseWorkerBody(canonicalResult);
  const items = byRowId(canonical.items);

  const retryableFailed = items.get(10677);
  assert.equal(retryableFailed.status, 'failed');
  assert.equal(retryableFailed.finalState, 'FAILED');
  assert.equal(retryableFailed.retryable, true);
  assert.deepEqual(retryableFailed.pipelineOutcome, {
    kind: 'actionable_failure',
    finalState: 'FAILED',
    actionAvailable: true,
  });

  const secondFailed = items.get(10681);
  assert.deepEqual(secondFailed.pipelineOutcome, {
    kind: 'actionable_failure',
    finalState: 'FAILED',
    actionAvailable: true,
  });

  const shipped = items.get(2001);
  assert.equal(shipped.status, 'completed');
  assert.deepEqual(shipped.pipelineOutcome, {
    kind: 'resolved',
    finalState: 'SHIPPED',
    actionAvailable: false,
  });

  const reviewUncommitted = items.get(2002);
  assert.equal(reviewUncommitted.finalState, 'WORK_NOT_COMMITTED');
  assert.equal(reviewUncommitted.pipelineOutcome.kind, 'review');
  assert.equal(reviewUncommitted.status, 'failed');

  const reviewPartial = items.get(2003);
  assert.equal(reviewPartial.pipelineOutcome.kind, 'review');
  assert.notEqual(reviewPartial.pipelineOutcome.kind, 'actionable_failure');

  const cancelled = items.get(2004);
  assert.deepEqual(cancelled.pipelineOutcome, {
    kind: 'resolved',
    finalState: 'CANCELLED',
    actionAvailable: false,
  });

  const nonRetryable = items.get(2005);
  assert.equal(nonRetryable.finalState, 'FAILED');
  assert.equal(nonRetryable.retryable, false);
  assert.deepEqual(nonRetryable.pipelineOutcome, {
    kind: 'resolved',
    finalState: 'FAILED',
    actionAvailable: false,
  });

  const errors = errorsView(canonical.items);
  assert.deepEqual(
    Array.from(errors.items, (item) => item.queueRowId).sort((a, b) => a - b),
    [10677, 10681],
  );
  assert.equal(errors.items.every(productionIsActionableFailure), true);
  assert.equal(errors.items.some((item) => item.queueRowId === 2001), false);
  assert.equal(errors.items.some((item) => item.queueRowId === 2002), false);
  assert.equal(errors.items.some((item) => item.queueRowId === 2003), false);
  assert.equal(errors.items.some((item) => item.queueRowId === 2004), false);
  assert.equal(errors.items.some((item) => item.queueRowId === 2005), false);

  const all = store.partitionPipelineView(canonical.items, { feedFilter: 'all' });
  assert.equal(all.items.length, canonical.items.length);
  assert.equal(all.hiddenCount, 0);
});

test('#6450a canonical worker and legacy builder emit equivalent pipelineOutcome values', async () => {
  const rows = representativeRows();
  const canonical = parseWorkerBody(await buildCanonicalPayload(rows));
  const legacy = parseWorkerBody(buildLegacyPayload(rows));
  const canonicalById = byRowId(canonical.items);
  const legacyById = byRowId(legacy.items);
  assert.equal(canonical.items.length, legacy.items.length);
  for (const item of canonical.items) {
    assert.deepEqual(legacyById.get(item.queueRowId).pipelineOutcome, item.pipelineOutcome);
  }
  for (const item of canonical.items) {
    assert.deepEqual(
      applyPipelineOutcome({ ...item }).pipelineOutcome,
      canonicalById.get(item.queueRowId).pipelineOutcome,
    );
  }
});

test('#6450a cached and stale-last-good queue/all bodies retain pipelineOutcome', async () => {
  const rows = representativeRows();
  const result = await buildCanonicalPayload(rows);
  const bodyBuffer = Buffer.from(result.body, 'utf8');
  const cacheResult = { ...result, bodyBuffer, cachedAt: NOW };
  const queueAllCache = new Map();
  const queueAllLastGood = new Map();
  const requestKey = 'activeOnly=false&showAll=true';
  queueAllCache.set(requestKey, { result: cacheResult, expires: NOW + 5_000 });
  queueAllLastGood.set(requestKey, cacheResult);

  const cached = JSON.parse(queueAllCache.get(requestKey).result.bodyBuffer.toString('utf8'));
  const stale = JSON.parse(queueAllLastGood.get(requestKey).bodyBuffer.toString('utf8'));
  assert.deepEqual(cached.items.find((item) => item.queueRowId === 10677).pipelineOutcome, {
    kind: 'actionable_failure',
    finalState: 'FAILED',
    actionAvailable: true,
  });
  assert.deepEqual(stale.items.find((item) => item.queueRowId === 10677).pipelineOutcome, {
    kind: 'actionable_failure',
    finalState: 'FAILED',
    actionAvailable: true,
  });
  assert.equal(cached.items.every((item) => item.pipelineOutcome && typeof item.pipelineOutcome.kind === 'string'), true);
  assert.equal(stale.items.every((item) => item.pipelineOutcome && typeof item.pipelineOutcome.kind === 'string'), true);

  assert.match(routeSource, /if \(stale\) \{/);
  assert.match(routeSource, /sendResult\(lastGood, \{ stale: true \}\)/);
  assert.match(routeSource, /const bodyBuffer = result\.bodyBuffer;/);
  assert.doesNotMatch(routeSource, /delete item\.pipelineOutcome/);
  assert.doesNotMatch(builderSource, /delete item\.pipelineOutcome/);
});
