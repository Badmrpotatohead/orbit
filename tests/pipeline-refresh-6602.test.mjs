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
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const queueRouteSource = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
const soakSource = readFileSync(path.join(root, 'scripts/performance-recovery-renderer-soak-electron.mjs'), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

test('Prompt #6602 joins poll, SSE, and manual refresh onto one equivalent in-flight request', async () => {
  const authority = recovery.createPipelineRefreshAuthority();
  const load = deferred();
  let executions = 0;
  const poll = authority.run({ key: 'pipeline:/queue/all', reason: 'poll' }, async () => {
    executions += 1;
    return load.promise;
  });
  const sse = authority.run({ key: 'pipeline:/queue/all', reason: 'sse' }, () => assert.fail('SSE must join'));
  const manual = authority.run({ key: 'pipeline:/queue/all', reason: 'user-refresh' }, () => assert.fail('manual refresh must join'));
  assert.equal(poll.action, 'started');
  assert.equal(sse.action, 'joined');
  assert.equal(manual.action, 'joined');
  assert.strictEqual(sse.promise, poll.promise);
  assert.strictEqual(manual.promise, poll.promise);
  load.resolve({ applied: true, revision: 8 });
  assert.deepEqual(await manual.promise, { applied: true, revision: 8 });
  assert.equal(executions, 1);
  assert.deepEqual([...authority.snapshot().history[0].reasons].sort(), ['poll', 'sse', 'user-refresh']);
});

test('Prompt #6602 cancels a superseded generation and discards its out-of-order completion', async () => {
  const authority = recovery.createPipelineRefreshAuthority();
  const oldLoad = deferred();
  let oldContext = null;
  const old = authority.run({ key: 'pipeline:/queue/all?days=1', reason: 'poll' }, async (context) => {
    oldContext = context;
    return oldLoad.promise;
  });
  await Promise.resolve();
  const current = authority.run({ key: 'pipeline:/queue/all?days=7', reason: 'filter-change' }, async (context) => ({
    applied: context.isCurrent(),
    revision: 9,
  }));
  assert.equal(oldContext.signal.aborted, true);
  assert.deepEqual(await current.promise, { applied: true, revision: 9 });
  oldLoad.resolve({ applied: true, revision: 8 });
  assert.deepEqual(await old.promise, { applied: false, stale: true, generation: old.generation, value: null });
});

test('Prompt #6602 clears failed refresh authority so a later recovery request can succeed', async () => {
  const authority = recovery.createPipelineRefreshAuthority();
  const failed = authority.run({ key: 'pipeline:/queue/all', reason: 'poll' }, async () => {
    throw new Error('injected refresh failure');
  });
  await assert.rejects(failed.promise, /injected refresh failure/);
  assert.equal(authority.snapshot().active, null);
  const recovered = authority.run({ key: 'pipeline:/queue/all', reason: 'recovery' }, async () => ({ applied: true }));
  assert.deepEqual(await recovered.promise, { applied: true });
});

test('Prompt #6602 ranks blocked refresh phases without counting network wait as blocked CPU', () => {
  const ledger = recovery.createPhaseLedger();
  ledger.record({ name: 'pipeline-network-wait', durationMs: 900, waitMs: 900, blockedMs: 0, revision: 3 });
  ledger.record({ name: 'pipeline-json-parsing', durationMs: 12, blockedMs: 12, revision: 3, visibleImpact: true });
  ledger.record({ name: 'pipeline-json-parsing', durationMs: 20, blockedMs: 20, revision: 4, visibleImpact: true });
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.summary['pipeline-network-wait'].totalBlockedMs, 0);
  assert.equal(snapshot.summary['pipeline-network-wait'].totalWaitMs, 900);
  assert.equal(snapshot.ranked[0].name, 'pipeline-json-parsing');
  assert.equal(snapshot.summary['pipeline-json-parsing'].p95Ms, 20);
});

test('Prompt #6602 memory plateau requires warm-up plus enough evenly spaced process samples', () => {
  const memoryBytes = {
    renderer: 100_000_000,
    server: 200_000_000,
    'terminal-helper': 10_000_000,
    'owned-child': 20_000_000,
    aggregate: 330_000_000,
  };
  const retainedResources = { listeners: 20, domNodes: 100, observers: 2, eventSources: 1, documents: 1, timers: 4, workers: 0, terminals: 1 };
  const twoSamples = [0, 60_000].map((elapsedMs) => ({ elapsedMs, memoryBytes, retainedResources }));
  assert.equal(recovery.evaluateMemoryPlateau(twoSamples, { warmupMs: 0, minSamples: 8 }).verdict, 'insufficient-evidence');

  const plateau = Array.from({ length: 10 }, (_, index) => ({
    elapsedMs: index * 60_000,
    memoryBytes: { ...memoryBytes },
    retainedResources: { ...retainedResources },
  }));
  const result = recovery.evaluateMemoryPlateau(plateau, { warmupMs: 120_000, minSamples: 8, maxGrowthPerHourPct: 5 });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.postWarmupSampleCount, 8);
  assert.equal(result.groups.renderer.verdict, 'pass');
  assert.equal(result.groups.server.verdict, 'pass');

  const missingObservers = plateau.map((sample) => ({
    ...sample,
    retainedResources: Object.fromEntries(Object.entries(sample.retainedResources).filter(([name]) => name !== 'observers')),
  }));
  assert.equal(
    recovery.evaluateMemoryPlateau(missingObservers, { warmupMs: 120_000, minSamples: 8 }).verdict,
    'insufficient-evidence',
  );
});

test('Prompt #6602 production seams preserve manual refresh, unchanged bypass, rollout, and UI authority', () => {
  assert.match(queueRouteSource, /X-Queue-Data-Version/);
  assert.match(dashboardSource, /expectedDataVersion[\s\S]*x-queue-data-version[\s\S]*unchanged: true/);
  assert.match(pipelineSource, /pipelineBoundedRefreshAuthority/);
  assert.match(pipelineSource, /createPipelineRefreshAuthority/);
  assert.match(pipelineSource, /refreshUnchangedBypasses/);
  assert.match(pipelineSource, /_rpPipelineNormalizeSnapshotBounded[\s\S]*maxSliceMs = 6/);
  assert.match(pipelineSource, /refreshReason === 'user-refresh'[\s\S]*await rpPipelineRefresh/);
  assert.match(pipelineSource, /pipeline-commit-scheduling/);
  assert.match(pipelineSource, /pipeline-conservation-lifecycle/);
  assert.match(soakSource, /name: 'Vaults'[\s\S]*name: 'Audit'[\s\S]*name: 'Settings'[\s\S]*name: 'Pipeline'[\s\S]*name: 'primary-navigation'/);
});

test('Pipeline refresh rebuilds selector membership for new cards and heals unchanged DOM on demand', () => {
  assert.match(
    pipelineSource,
    /const _rpPollHasAddedRenderKeys = _rpPipelineHasAddedRenderKeys\(_rpPipelinePreviousData, _rpPipelineData\)/,
  );
  assert.match(
    pipelineSource,
    /_rpPollStoreChanged && _rpPipelinePerfFlag\('pipelineDeltaOnlyPolling'\) && mutationOptions\.force !== true && !_rpPollHasAddedRenderKeys/,
  );
  assert.match(
    pipelineSource,
    /if \(refreshContext\s*&& mutationOptions\.force !== true\s*&& \(authoritativeUnchanged \|\| sameVersion\)/,
    'manual refresh must not take the unchanged-version early return',
  );
  assert.match(
    pipelineSource,
    /else if \(mutationOptions\.force === true\) \{[\s\S]{0,500}rpPipelineRender\(\{ force: true/,
    'manual refresh must reconcile the DOM even when the data hash is unchanged',
  );
  assert.match(
    pipelineSource,
    /const refreshResult = await rpPipelineRefresh[\s\S]{0,500}if \(_userInitiatedRefresh\)[\s\S]{0,500}rpPipelineRender\(\{ force: true/,
    'the Refresh button must reconcile after joining a passive in-flight poll',
  );
  assert.match(
    pipelineSource,
    /if \(refreshContext\s*&& mutationOptions\.force !== true\s*&& Number\.isFinite\(Number\(dataVersion\)\)/,
    'manual refresh must recover when the server data-version counter restarted',
  );

  const start = pipelineSource.indexOf('function _rpPipelineHasAddedRenderKeys');
  const end = pipelineSource.indexOf('\nfunction _rpPipelineReducerSectionForItem', start);
  assert.ok(start >= 0 && end > start);
  const factory = new Function(`${pipelineSource.slice(start, end)}; return _rpPipelineHasAddedRenderKeys;`);
  const hasAddedRenderKeys = factory();
  assert.equal(hasAddedRenderKeys([{ renderKey: 'queue:1' }], [{ renderKey: 'queue:1' }]), false);
  assert.equal(hasAddedRenderKeys([{ renderKey: 'queue:1' }], [{ renderKey: 'queue:1' }, { renderKey: 'queue:2' }]), true);
  assert.equal(hasAddedRenderKeys([{ renderKey: 'queue:1' }, { renderKey: 'queue:2' }], [{ renderKey: 'queue:2' }]), false);
});
