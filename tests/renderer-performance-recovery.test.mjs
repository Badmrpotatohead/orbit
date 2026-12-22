import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require(path.join(root, 'src/modules/renderer-performance-recovery.js'));
const recovery = globalThis.OrbitRendererPerformanceRecovery;
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function alias(type, seq, revision = 7) {
  return { type, seq, project: 'orbit', queueRowId: 42, revision, status: 'running' };
}

test('#6848 legacy queue aliases normalize to one logical mutation per batch', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: true };
  const normalizer = recovery.createQueueMutationNormalizer();
  const output = normalizer.normalizeBatch([
    alias('queue-update', 100),
    alias('pipeline-refresh', 101),
    alias('queue-updated', 102),
  ]);
  assert.equal(output.length, 1);
  assert.equal(output[0].type, 'queue:mutation');
  assert.deepEqual([...output[0].legacyTypes].sort(), ['pipeline-refresh', 'queue-update', 'queue-updated']);
  assert.equal(output[0].mutationIdentitySource, 'revision');
});

test('#6848 canonical queue delta suppresses matching legacy aliases', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: true };
  const normalizer = recovery.createQueueMutationNormalizer();
  const canonical = {
    type: 'queue:changed',
    seq: 90,
    project: 'orbit',
    queueRowId: 42,
    dataVersion: 9,
    status: 'running',
    mutationId: 'queue:process:90',
    causalId: 'queue:process:90',
  };
  const output = normalizer.normalizeBatch([
    { ...alias('queue-update', 91, 9), mutationId: 'legacy-publication:91' },
    canonical,
    { ...alias('queue-updated', 92, 9), mutationId: 'legacy-publication:92' },
  ].map((event) => ({ ...event, dataVersion: 9 })));
  assert.deepEqual(output, [canonical]);
  assert.equal(output[0].causalId, 'queue:process:90');
  assert.equal(normalizer.normalizeBatch([{ ...alias('pipeline-refresh', 93, 9), dataVersion: 9 }]).length, 0);
});

test('#6848 shared revision outranks publication mutation ids for canonical alias equivalence', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: true };
  const normalizer = recovery.createQueueMutationNormalizer();
  const canonical = {
    ...alias('queue:changed', 200, 14),
    mutationId: 'queue:process:200',
    causalId: 'queue:process:200',
  };
  const legacy = {
    ...alias('queue-updated', 201, 14),
    mutationId: 'legacy-publication:201',
  };

  assert.deepEqual(normalizer.normalizeBatch([legacy, canonical]), [canonical]);
  assert.equal(recovery.queueMutationIdentity(canonical).source, 'revision');
  assert.equal(canonical.causalId, 'queue:process:200');
});

test('#6848 durable identities deduplicate replays but transport-only aliases do not suppress later batches', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: true };
  const normalizer = recovery.createQueueMutationNormalizer();
  assert.equal(normalizer.normalizeBatch([alias('queue-updated', 1, 11)]).length, 1);
  assert.equal(normalizer.normalizeBatch([alias('queue-update', 2, 11)]).length, 0);
  assert.equal(normalizer.normalizeBatch([alias('queue-updated', 3, 12)]).length, 1);

  const identityPoor = recovery.createQueueMutationNormalizer();
  const first = { type: 'queue-update', seq: 20, project: 'orbit', queueRowId: 7 };
  const second = { type: 'queue-update', seq: 21, project: 'orbit', queueRowId: 7 };
  assert.equal(identityPoor.normalizeBatch([first]).length, 1);
  assert.equal(identityPoor.normalizeBatch([second]).length, 1);
});

test('#6848 reversible switch restores legacy event delivery', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: false };
  const events = [alias('queue-update', 1), alias('queue-updated', 2)];
  assert.deepEqual(recovery.createQueueMutationNormalizer().normalizeBatch(events), events);
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { canonicalQueueMutationNormalization: true };
});

test('#6848 current-task attribution uses overlap and never a stale completed task', () => {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = { currentTaskAttribution: true };
  const tasks = recovery.createTaskAttribution({ historyLimit: 4, retentionMs: 60_000 });
  const outer = tasks.begin({ name: 'queue-mutation', owner: 'sse-router', mutationId: 'revision:12' });
  const inner = tasks.begin({ name: 'pipeline-dom-reconcile', owner: 'pipeline' });
  for (let spin = 0; spin < 100_000; spin += 1) Math.sqrt(spin);
  tasks.end(inner);
  tasks.end(outer);
  const overlap = tasks.resolveInterval(inner.startMono, inner.endMono);
  assert.equal(overlap.name, 'pipeline-dom-reconcile');
  assert.equal(overlap.nestedOperationStack[0].name, 'queue-mutation');
  assert.equal(tasks.resolveInterval(inner.endMono + 100, inner.endMono + 200), null);

  for (let index = 0; index < 8; index += 1) tasks.end(tasks.begin({ name: `bounded-${index}` }));
  assert.ok(tasks.snapshot().history.length <= 4);
});

test('#6848 causality ledger connects publication, renderer receipt, bounded batches, and phases', () => {
  let epoch = 1_500;
  let mono = 50;
  const ledger = recovery.createCausalityLedger({
    historyLimit: 2,
    phaseHistoryLimit: 2,
    maxBatchIds: 2,
    nowEpoch: () => epoch,
    nowMono: () => mono,
  });
  const first = {
    type: 'queue:changed',
    eventId: 'sse:instance:1',
    mutationId: 'queue:instance:1',
    causalId: 'queue:instance:1',
    causalStartedAtMs: 1_000,
    ts: 1_400,
    queueRowId: 42,
    __orbitQueuedMono: 45,
  };
  assert.deepEqual(ledger.observeEvent(first), {
    causalId: 'queue:instance:1',
    eventId: 'sse:instance:1',
    mutationId: 'queue:instance:1',
    eventType: 'queue:changed',
    project: null,
    queueRowId: 42,
    serverStartedAtMs: 1_000,
    publishedAtMs: 1_400,
    receivedAtMs: 1_500,
    receivedMono: 50,
    transportLatencyMs: 100,
    endToRendererMs: 500,
  });
  const batch = ledger.batch([
    first,
    { causalId: 'queue:instance:2', __orbitQueuedMono: 48 },
    { causalId: 'queue:instance:3', __orbitQueuedMono: 49 },
  ]);
  assert.deepEqual(batch.causalIds, ['queue:instance:1', 'queue:instance:2']);
  assert.equal(batch.primaryCausalId, 'queue:instance:1');
  assert.equal(batch.queuedMono, 45);
  assert.equal(batch.overflow, 1);

  const phase = ledger.beginPhase({ causalId: batch.primaryCausalId, name: 'pipeline-sse-reconciliation' });
  mono = 83;
  const completed = ledger.endPhase(phase, 'complete', { affectedCount: 2, revision: '7' });
  assert.equal(completed.durationMs, 33);
  assert.equal(completed.causalId, 'queue:instance:1');
  assert.equal(completed.affectedCount, 2);
  assert.equal(ledger.snapshot().activePhases.length, 0);
});

test('#6848 active causal phase eviction remains bounded when callers leak phase handles', () => {
  let mono = 0;
  const ledger = recovery.createCausalityLedger({
    phaseHistoryLimit: 2,
    activePhaseLimit: 1,
    nowMono: () => ++mono,
  });
  for (let index = 0; index < 1_000; index += 1) {
    ledger.beginPhase({ causalId: `queue:${index}`, name: 'leaked-phase' });
  }
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.activePhases.length, 1);
  assert.equal(snapshot.phases.length, 2);
  assert.equal(snapshot.phases.every(phase => phase.outcome === 'evicted-active-phase'), true);
});

test('#6848 phase and task ledgers retain causal identity without changing their grouping keys', () => {
  const phases = recovery.createPhaseLedger({ historyLimit: 2 });
  phases.record({ name: 'pipeline-selector', blockedMs: 12, mutationId: 'queue:one' });
  const phase = phases.snapshot().records[0];
  assert.equal(phase.mutationId, 'queue:one');
  assert.equal(phase.causalId, 'queue:one');

  const tasks = recovery.createTaskAttribution({ historyLimit: 2 });
  const task = tasks.begin({ name: 'pipeline-selector', causalId: 'queue:two' });
  tasks.end(task);
  assert.equal(tasks.snapshot().history[0].causalId, 'queue:two');
});

test('#6848 renderer integration has one store commit path and explicit unavailable freeze attribution', () => {
  assert.match(dashboardSource, /storeAlreadyApplied: true/);
  assert.match(dashboardSource, /attributionAvailable: currentTask != null/);
  assert.match(dashboardSource, /no-overlapping-instrumented-renderer-task/);
  assert.doesNotMatch(dashboardSource, /lastHeavyOp: __orbitLastHeavyOp/);
  assert.match(pipelineSource, /scheduledGeneration === _rpPipelineLastCommittedGeneration/);
  assert.match(pipelineSource, /_rpPipelineLastConservationRepairRevision === storeRevision/);
  assert.match(pipelineSource, /for \(const section of _rpPipelineAtomicReconcileOrder\(\)\)/);
  assert.match(dashboardSource, /_RP_PIPELINE_SSE_BATCH_EVENT_EVIDENCE_MAX = 64/);
  assert.match(dashboardSource, /_rpPipelineSseCausalOptions\(batch, 'sse'\)/);
});
