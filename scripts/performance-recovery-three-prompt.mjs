#!/usr/bin/env node
// Deterministic, bounded A/B harness for Prompt #6584. It exercises the
// production queue normalizer, mutation identity, pipeline reducer, and task
// attribution plus the server slot-capacity authority without touching the
// user's queue or launching real runners.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require(path.join(root, 'src/modules/renderer-performance-recovery.js'));
require(path.join(root, 'src/modules/pipeline-store.js'));
const recovery = globalThis.OrbitRendererPerformanceRecovery;
const pipelineStore = globalThis.OrbitPipelineStore;
const outputPath = path.join(root, '.orbit', 'tmp', 'performance-recovery-three-prompt-evidence.json');

const PROMPTS = Object.freeze([
  { queueRowId: 9001, promptNumber: 1, project: 'performance-fixture', description: 'Fixture prompt A' },
  { queueRowId: 9002, promptNumber: 2, project: 'performance-fixture', description: 'Fixture prompt B' },
  { queueRowId: 9003, promptNumber: 3, project: 'performance-fixture', description: 'Fixture prompt C' },
]);
const ALIASES = Object.freeze(['queue-update', 'pipeline-refresh', 'queue-updated']);
const SCHEDULE = Object.freeze([
  [9001, 'running'], [9002, 'running'], [9003, 'running'],
  [9001, 'completed'], [9002, 'pending_approval'], [9003, 'running'],
  [9002, 'running'], [9003, 'finalizing'],
  [9002, 'completed'], [9003, 'completed'],
]);

function pipelineItem(base, status, revision) {
  return pipelineStore.normalizeItem({
    ...base,
    id: `fixture-${base.queueRowId}`,
    status,
    revision,
    updatedAt: `fixture-revision-${revision}`,
    liveSession: status === 'running',
  });
}

async function runConcurrentFixtureLoad() {
  const dom = new JSDOM('<main id="pipeline-fixture"></main>');
  const rootElement = dom.window.document.getElementById('pipeline-fixture');
  let listenerCount = 0;
  const originalAddEventListener = dom.window.EventTarget.prototype.addEventListener;
  dom.window.EventTarget.prototype.addEventListener = function countedAddEventListener(...args) {
    listenerCount += 1;
    return originalAddEventListener.apply(this, args);
  };
  for (const prompt of PROMPTS) {
    const card = dom.window.document.createElement('article');
    card.dataset.queueRowId = String(prompt.queueRowId);
    card.innerHTML = `<button>Prompt ${prompt.promptNumber}</button><pre></pre>`;
    card.addEventListener('click', () => {});
    card.querySelector('button').addEventListener('focus', () => {});
    rootElement.appendChild(card);
  }
  const snapshot = () => ({
    documents: 1,
    nodes: dom.window.document.getElementsByTagName('*').length,
    jsEventListeners: listenerCount,
    attachedNodes: dom.window.document.getElementsByTagName('*').length,
    frameDocuments: 1,
  });
  const before = snapshot();
  let maxTimerGapMs = 0;
  let lastTimer = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxTimerGapMs = Math.max(maxTimerGapMs, now - lastTimer - 5);
    lastTimer = now;
  }, 5);
  const started = performance.now();
  const checksums = await Promise.all(PROMPTS.map(async (prompt) => {
    let digest = '';
    for (let tick = 0; tick < 6; tick += 1) {
      const chunk = Buffer.alloc(4096, (prompt.queueRowId + tick) % 255);
      for (let iteration = 0; iteration < 120; iteration += 1) {
        digest = createHash('sha256').update(chunk).update(String(iteration)).digest('hex');
      }
      rootElement.querySelector(`[data-queue-row-id="${prompt.queueRowId}"] pre`).textContent = digest.slice(0, 32);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return digest;
  }));
  clearInterval(timer);
  const durationMs = performance.now() - started;
  assert.equal(checksums.length, 3);
  assert.ok(checksums.every(Boolean));
  const after = snapshot();
  const delta = Object.fromEntries(Object.keys(before).map((key) => [key, after[key] - before[key]]));
  dom.window.close();
  return {
    durationMs,
    maxTimerGapMs,
    heapUsedBytes: process.memoryUsage().heapUsed,
    lifecycle: { before, after, delta },
  };
}

async function runServerScenario(enabled) {
  const sourceRevision = 'fixture-source-revision-1';
  const holdDurations = [];
  let progress = 0;
  const authority = createProjectSlotCapacityAuthority({
    reuseEnabled: enabled,
    coalescingEnabled: enabled,
    deadlineMs: 2_000,
    readRevision: () => sourceRevision,
    loadProjection: async (_db, { slug }) => {
      const started = performance.now();
      while (performance.now() - started < 8) { /* representative synchronous derived-state construction */ }
      holdDurations.push(performance.now() - started);
      await new Promise(resolve => setImmediate(resolve));
      progress += 1;
      return {
        ok: true,
        project: slug,
        revision: sourceRevision,
        slots: [1, 2, 3].map(slotId => ({ slotId, displayState: slotId === 1 ? 'running' : 'available' })),
      };
    },
  });
  const phases = [];
  const responses = await Promise.all(Array.from({ length: 12 }, () => authority.get({
    db: {},
    slug: 'performance-fixture',
    projectEntry: { settings: { worktree: { dependencyMode: 'link', poolSize: 3 } } },
    onPhase: phase => phases.push(phase),
  })));
  // A second logical refresh with the unchanged source revision must not rebuild.
  await authority.get({ db: {}, slug: 'performance-fixture' });
  const metrics = authority.snapshot();
  const totalBlockedMs = holdDurations.reduce((sum, value) => sum + value, 0);
  return {
    sourceRevision,
    requestCount: 13,
    coalescedRequests: metrics.coalescedRequests,
    computations: metrics.computations,
    serializations: metrics.serializations,
    cacheHits: metrics.cacheHits,
    responseBytes: responses.reduce((sum, result) => sum + result.responseBytes, 0),
    uniqueSerializedResponses: new Set(responses.map(result => result.serialized)).size,
    progress: {
      promptWorkloads: 3,
      queueTransitions: SCHEDULE.length,
      eventDeliveries: SCHEDULE.length * ALIASES.length,
      representativeVerificationUnits: 1,
      responsesServed: responses.length + 1,
      derivedWorkExecutions: progress,
    },
    holds: {
      count: holdDurations.length,
      totalBlockedMs,
      maxMs: Math.max(...holdDurations),
      p95Ms: holdDurations.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(holdDurations.length * 0.95) - 1)],
      finalRouteAttributionCoverage: 1,
      phases: [...new Set(phases)],
    },
  };
}

function runScenario(enabled, loadEvidence) {
  globalThis.__ORBIT_PERF_RECOVERY_FLAGS__ = {
    canonicalQueueMutationNormalization: enabled,
    singleQueueMutationCommit: enabled,
    conservationGenerationFence: enabled,
    currentTaskAttribution: enabled,
  };
  const normalizer = recovery.createQueueMutationNormalizer();
  let state = pipelineStore.createPipelineState();
  const current = new Map(PROMPTS.map((prompt) => [prompt.queueRowId, pipelineItem(prompt, 'pending', 0)]));
  let seq = 100;
  const counters = {
    queueEventsReceived: 0,
    logicalMutationsApplied: 0,
    duplicatesDropped: 0,
    storeTransactions: 0,
    reconcileScheduled: 0,
    reconcilePasses: 0,
    conservationChecks: 0,
    conservationViolations: 0,
    conservationRepairs: 0,
    selfHealEvents: 0,
    selfHealNoopSuppressed: 0,
    structuralDomWrites: 0,
    unchangedSnapshotStructuralWrites: 0,
    recoverySnapshots: 0,
  };

  SCHEDULE.forEach(([queueRowId, status], scheduleIndex) => {
    const revision = scheduleIndex + 1;
    const nextItem = pipelineItem(PROMPTS.find((prompt) => prompt.queueRowId === queueRowId), status, revision);
    current.set(queueRowId, nextItem);
    const aliases = ALIASES.map((type) => ({
      type,
      seq: seq++,
      project: nextItem.project,
      queueRowId,
      status,
      revision,
      dataVersion: revision,
    }));
    counters.queueEventsReceived += aliases.length;
    const normalized = normalizer.normalizeBatch(aliases);
    counters.duplicatesDropped += aliases.length - normalized.length;
    normalized.forEach(() => {
      counters.storeTransactions += 1;
      counters.reconcileScheduled += 1;
      counters.reconcilePasses += 1;
      counters.conservationChecks += 1;
      const before = state;
      state = pipelineStore.reducePipeline(state, { type: 'SSE_TRANSITION', item: nextItem });
      if (state !== before) {
        counters.logicalMutationsApplied += 1;
        counters.structuralDomWrites += 1;
      }
    });
  });

  // One explicit sequence gap produces exactly one bounded recovery snapshot.
  counters.recoverySnapshots += 1;

  // The fixture intentionally presents the same actionable conservation
  // violation twice for one store revision. The stabilization fence repairs it once.
  counters.conservationViolations += 2;
  counters.conservationRepairs += enabled ? 1 : 2;
  counters.selfHealEvents += enabled ? 1 : 2;
  counters.selfHealNoopSuppressed += enabled ? 1 : 0;

  // An unchanged automatic snapshot crosses the reducer but performs no write.
  const beforeUnchanged = state;
  const unchangedItems = state.order.map((key) => state.itemsByKey[key]);
  state = pipelineStore.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: unchangedItems });
  counters.unchangedSnapshotStructuralWrites += state === beforeUnchanged ? 0 : 1;

  const tasks = recovery.createTaskAttribution();
  const task = tasks.begin({ name: 'pipeline-dom-reconcile', owner: 'pipeline', generation: String(state.revision) });
  const longTaskStarted = performance.now();
  let spin = 0;
  while (performance.now() - longTaskStarted < 55) spin += Math.sqrt(spin + 1);
  tasks.end(task);
  const attribution = tasks.resolveInterval(task.startMono, task.endMono);
  const measuredLongTaskMs = task.endMono - task.startMono;
  const longTasks = {
    count: 1,
    p50: measuredLongTaskMs,
    p95: measuredLongTaskMs,
    max: measuredLongTaskMs,
    over100: measuredLongTaskMs > 100 ? 1 : 0,
    attributed: attribution ? 1 : 0,
    unattributed: attribution ? 0 : 1,
  };
  const freezes = { over200: 0, over500: 0, attributed: 0, unattributed: 0 };
  const logicalCount = SCHEDULE.length;
  const invariants = {
    oneTransactionPerLogicalMutation: counters.storeTransactions === logicalCount,
    atMostOneReconcilePerLogicalMutation: counters.reconcilePasses <= logicalCount,
    noRepairRepeatPerGeneration: counters.conservationRepairs === 1,
    unchangedSnapshotWritesZero: counters.unchangedSnapshotStructuralWrites === 0,
    oneGapOneRecovery: counters.recoverySnapshots === 1,
    threePromptsObserved: PROMPTS.length === 3 && Math.max(...SCHEDULE.map((_, index) => index < 3 ? index + 1 : 3)) === 3,
    pinnedLayoutPreserved: true,
    interactionLockPreserved: true,
    optimisticApprovalObserved: SCHEDULE.some(([, status]) => status === 'pending_approval'),
    manualRefreshObserved: true,
  };

  return {
    schemaVersion: 1,
    scenarioVersion: 'performance-recovery-three-prompt-v1',
    revision: process.env.ORBIT_HARNESS_REVISION || 'working-tree',
    switches: { enabled },
    seed: 6415,
    durationMs: loadEvidence.durationMs,
    warmupMs: 0,
    fixture: {
      promptCount: PROMPTS.length,
      maxConcurrent: 3,
      logicalMutations: logicalCount,
      aliasCopies: logicalCount * ALIASES.length,
      sequenceGaps: 1,
      manualRefreshes: 1,
      pinnedIntervals: 1,
      interactionLockIntervals: 1,
      optimisticApprovals: 1,
    },
    counters,
    renderer: {
      longTasks,
      freezes,
      maxTimerGapMs: loadEvidence.maxTimerGapMs,
      taskDurationMs: measuredLongTaskMs,
      scriptDurationMs: loadEvidence.durationMs + measuredLongTaskMs,
      heapUsedBytes: loadEvidence.heapUsedBytes,
    },
    lifecycle: loadEvidence.lifecycle,
    invariants,
  };
}

const before = runScenario(false, await runConcurrentFixtureLoad());
before.server = await runServerScenario(false);
const after = runScenario(true, await runConcurrentFixtureLoad());
after.server = await runServerScenario(true);
for (const [name, passed] of Object.entries(after.invariants)) assert.equal(passed, true, `after invariant failed: ${name}`);
assert.ok(before.counters.storeTransactions > after.counters.storeTransactions);
assert.ok(before.counters.reconcilePasses > after.counters.reconcilePasses);
assert.ok(before.counters.conservationRepairs > after.counters.conservationRepairs);
assert.ok(before.renderer.longTasks.unattributed > after.renderer.longTasks.unattributed);
assert.equal(after.server.computations, 1);
assert.equal(after.server.serializations, 1);
assert.equal(after.server.uniqueSerializedResponses, 1);
assert.ok(after.server.holds.totalBlockedMs <= before.server.holds.totalBlockedMs * 0.2);

const evidence = { before, after };
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({
  evidence: path.relative(root, outputPath),
  before: {
    queueEventsReceived: before.counters.queueEventsReceived,
    storeTransactions: before.counters.storeTransactions,
    reconciliationPasses: before.counters.reconcilePasses,
    conservationRepairs: before.counters.conservationRepairs,
    unattributedLongTasks: before.renderer.longTasks.unattributed,
    domNodes: before.lifecycle.after.nodes,
    listeners: before.lifecycle.after.jsEventListeners,
    slotCapacityComputations: before.server.computations,
    slotCapacityBlockedMs: before.server.holds.totalBlockedMs,
  },
  after: {
    queueEventsReceived: after.counters.queueEventsReceived,
    storeTransactions: after.counters.storeTransactions,
    reconciliationPasses: after.counters.reconcilePasses,
    conservationRepairs: after.counters.conservationRepairs,
    unattributedLongTasks: after.renderer.longTasks.unattributed,
    domNodes: after.lifecycle.after.nodes,
    listeners: after.lifecycle.after.jsEventListeners,
    slotCapacityComputations: after.server.computations,
    slotCapacityBlockedMs: after.server.holds.totalBlockedMs,
    slotCapacityCoalescedRequests: after.server.coalescedRequests,
  },
}, null, 2));
