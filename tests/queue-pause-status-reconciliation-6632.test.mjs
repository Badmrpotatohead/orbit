/**
 * Prompt #6632 production specimen
 *
 * Red before: `node --test tests/queue-pause-status-reconciliation-6632.test.mjs`
 * reported 0 passing / 1 failing: the authoritative reconciliation block was
 * absent, so a renderer that missed `queue-unpaused` retained its synthetic card.
 * Green after: the same command reported 12 passing / 0 failing, including the
 * missed-event renderer, idempotent unblock, SSE, fail-closed, and coalescing cases.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.cwd();
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const contractSource = readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist after ${startMarker}`);
  return source.slice(start, end);
}

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const reconciliationSource = sourceSection(
  pipelineSource,
  '// Prompt #6632 — authoritative queue-pause status reconciliation',
  'function _rpPipelineRecordResponseTimings',
);

function createHarness({ statuses, authoritative, statusFailure = null } = {}) {
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    setTimeout,
    clearTimeout,
    state: { statuses: structuredClone(statuses || []) },
    __statusReads: 0,
    __staleWrites: [],
    __statusSetterCalls: 0,
    __authoritative: structuredClone(authoritative),
    __statusFailure: statusFailure,
    OrbitPipelineActionPolicy: {
      isConflictPauseReason: (reason) => reason?.pauseSource !== 'user-pause',
    },
  });
  context.globalThis = context;
  context.window = context;
  context.safeFetch = async (url) => {
    // Reconciliation C1: the authoritative read must bypass the server-side
    // status projection cache — ?fresh=1 is the explicit-authority contract.
    assert.equal(url, '/status?fresh=1');
    context.__statusReads += 1;
    if (context.__statusFailure) return context.__statusFailure;
    return { ok: true, status: 200, data: structuredClone(context.__authoritative) };
  };
  context._setDataSourceStale = (key, stale) => context.__staleWrites.push([key, stale]);
  context._isWorktreeCapacityWait = () => false;
  context._updateSidebarConflictState = () => {};
  context._updateSidebarGlobalActivityDot = () => {};
  context._syncPendingWindowAccents = () => {};
  context._setStatuses = (rows) => {
    context.__statusSetterCalls += 1;
    context.state.statuses = (rows || []).map((row) => ({
      ...row,
      queuePausedReason: context._isWorktreeCapacityWait(row.queuePausedReason) ? null : row.queuePausedReason,
      repositoryPath: row.repositoryPath || row.path || '',
    }));
  };
  vm.runInContext(reconciliationSource, context, { filename: 'pipeline-queue-pause-reconciliation.js' });
  return context;
}

function mergeConflictReason(project = 'orbit') {
  return {
    type: 'merge-conflict',
    headline: 'Merge conflict blocks the queue',
    detail: `${project} has unresolved paths.`,
    pauseSource: 'system-pause',
  };
}

function installRendererStore(context, rows) {
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  vm.runInContext(`
    var _rpPipelineStoreState = OrbitPipelineStore.createPipelineState();
    var _rpPipelineData = [];
    var __removeDispatches = 0;
    function _rpPipelineDispatch(action) {
      if (action.type === 'REMOVE_ITEM') __removeDispatches += 1;
      _rpPipelineStoreState = OrbitPipelineStore.reducePipeline(_rpPipelineStoreState, action);
      _rpPipelineData = _rpPipelineStoreState.order.map(key => _rpPipelineStoreState.itemsByKey[key]).filter(Boolean);
      return true;
    }
  `, context);
  vm.runInContext(extractFunction(pipelineSource, '_rpQueuePausedReasons'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpQueuePausePipelineItems'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpRetireClearedQueuePauseItems'), context);
  context.__rows = structuredClone(rows);
  vm.runInContext(`
    _rpPipelineDispatch({
      type: 'POLL_SNAPSHOT',
      items: [...__rows, ..._rpQueuePausePipelineItems()],
      authoritativeForNonTerminal: false,
    });
  `, context);
}

async function runFullRefresh(context, options = {}) {
  const result = await context._rpReconcileQueuePauseStatuses({ reason: 'user-refresh', ...options });
  assert.equal(result.ok, true);
  vm.runInContext(`
    const livePauseItems = _rpQueuePausePipelineItems();
    _rpRetireClearedQueuePauseItems(livePauseItems);
    _rpPipelineDispatch({
      type: 'POLL_SNAPSHOT',
      items: [...__rows, ...livePauseItems],
      authoritativeForNonTerminal: false,
    });
  `, context);
  return result;
}

test('missed queue-unpaused SSE self-heals on the next full Pipeline refresh', async () => {
  const reason = mergeConflictReason();
  const rows = [{ queue_row_id: 41, project: 'orbit', prompt_number: 6629, status: 'running', live_session: true }];
  const context = createHarness({
    statuses: [{ slug: 'orbit', project: 'Orbit', queuePausedReason: reason, conflictStatus: 'conflict' }],
    authoritative: [{ slug: 'orbit', project: 'Orbit', queuePausedReason: null, conflictStatus: 'clean' }],
  });
  installRendererStore(context, rows);
  assert.ok(context._rpPipelineData.some((item) => item.syntheticType === 'queue-pause'));

  await runFullRefresh(context);

  assert.equal(context.state.statuses[0].queuePausedReason, null);
  assert.equal(context._rpPipelineData.some((item) => item.syntheticType === 'queue-pause'), false);
  assert.equal(context._rpPipelineData.filter((item) => item.queueRowId === 41).length, 1);
  assert.equal(context._rpPipelineData.filter((item) => item.status === 'running').length, 1);
  assert.equal(context.__removeDispatches, 1);
});

test('authoritative null clears a malformed stored reason and unavailable-reason card', async () => {
  const context = createHarness({
    statuses: [{ slug: 'orbit', queuePausedReason: 'paused' }],
    authoritative: [{ slug: 'orbit', queuePausedReason: null }],
  });
  installRendererStore(context, []);
  assert.equal(context._rpQueuePausedReasons()[0]._rpPauseReasonUnavailable, true);
  await runFullRefresh(context);
  assert.equal(context.state.statuses[0].queuePausedReason, null);
  assert.equal(context._rpPipelineData.length, 0);
});

test('one project clears while another project pause remains projected', async () => {
  const orbitReason = mergeConflictReason('orbit');
  const otherReason = mergeConflictReason('worldgen');
  const context = createHarness({
    statuses: [
      { slug: 'orbit', queuePausedReason: orbitReason },
      { slug: 'worldgen', queuePausedReason: otherReason },
    ],
    authoritative: [
      { slug: 'orbit', queuePausedReason: null },
      { slug: 'worldgen', queuePausedReason: otherReason },
    ],
  });
  installRendererStore(context, []);
  await runFullRefresh(context);
  assert.equal(context.state.statuses.find((row) => row.slug === 'orbit').queuePausedReason, null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.state.statuses.find((row) => row.slug === 'worldgen').queuePausedReason)),
    otherReason,
  );
  assert.deepEqual([...context._rpPipelineData].map((item) => item.project), ['worldgen']);
});

test('failed, malformed, incomplete, and invalid status snapshots fail closed', async (t) => {
  const reason = mergeConflictReason();
  const cases = [
    ['failed', null, { ok: false, status: 503, data: null, errorType: 'http' }],
    ['malformed', { statuses: [] }, null],
    ['incomplete', [{ slug: 'worldgen', queuePausedReason: null }], null],
    ['invalid-pause', [{ slug: 'orbit', queuePausedReason: false }], null],
  ];
  for (const [name, authoritative, statusFailure] of cases) {
    await t.test(name, async () => {
      const context = createHarness({
        statuses: [{ slug: 'orbit', queuePausedReason: reason }],
        authoritative,
        statusFailure,
      });
      const result = await context._rpReconcileQueuePauseStatuses({ reason: 'user-refresh' });
      assert.equal(result.ok, false);
      assert.deepEqual(JSON.parse(JSON.stringify(context.state.statuses[0].queuePausedReason)), reason);
      assert.equal(context.__statusSetterCalls, 0);
      assert.deepEqual(context.__staleWrites.at(-1), ['/status?fresh=1', true]); // C3: authority-keyed
    });
  }
});

test('concurrent refresh triggers coalesce to one authoritative status read', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const context = createHarness({
    statuses: [{ slug: 'orbit', queuePausedReason: mergeConflictReason() }],
    authoritative: [{ slug: 'orbit', queuePausedReason: null }],
  });
  context.safeFetch = async () => {
    context.__statusReads += 1;
    await pending;
    return { ok: true, status: 200, data: structuredClone(context.__authoritative) };
  };
  const first = context._rpReconcileQueuePauseStatuses({ reason: 'user-refresh' });
  const second = context._rpReconcileQueuePauseStatuses({ reason: 'sse' });
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(context.__statusReads, 1);
  assert.equal(firstResult.ok, true);
  assert.equal(secondResult.ok, true);
  assert.equal(context.__statusSetterCalls, 1);
});

test('idempotent unblock converges the requesting renderer through the full refresh authority', async () => {
  const functionSource = extractFunction(pipelineSource, 'rpRescanWorkingTree');
  const context = createHarness({
    statuses: [{ slug: 'orbit', queuePausedReason: mergeConflictReason() }],
    authoritative: [{ slug: 'orbit', queuePausedReason: null }],
  });
  installRendererStore(context, []);
  context.CSS = { escape: (value) => value };
  context.document = { querySelector: () => null };
  context.showToast = () => {};
  context._dirtyHashes = new Map();
  context.fetch = async (url) => {
    assert.equal(url, '/queue/unblock');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  context.rpPipelineRefresh = (options) => runFullRefresh(context, options);
  vm.runInContext(functionSource, context);
  await context.rpRescanWorkingTree('orbit');
  assert.equal(context.state.statuses[0].queuePausedReason, null);
  assert.equal(context._rpPipelineData.length, 0);
});

test('delivered queue-unpaused SSE still requests immediate authoritative reconciliation', async () => {
  const block = sourceSection(
    dashboardSource,
    "_sseRouter.on('queue-unpaused'",
    "_sseRouter.on('worktree-isolation-telemetry'",
  );
  let handler = null;
  let reconcileCalls = 0;
  let pipelineSchedules = 0;
  const context = vm.createContext({
    console,
    _sseRouter: { on: (_name, callback) => { handler = callback; } },
    window: {
      rpReconcileQueuePauseStatuses: async (options) => {
        reconcileCalls += 1;
        assert.equal(options.project, 'orbit');
        return { ok: true, changed: true };
      },
      rpRefreshQueuePauseState: () => {},
    },
    _sseScheduleSidebarRender: () => {},
    _sseSchedulePipelineRender: () => { pipelineSchedules += 1; },
    _sseProjectDomAllowed: () => false,
    refreshPdCodeStatusIndicators: () => {},
  });
  vm.runInContext(block, context);
  assert.equal(typeof handler, 'function');
  await handler({ project: 'orbit' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reconcileCalls, 1);
  assert.equal(pipelineSchedules, 1);
});

test('production full-refresh seams reconcile status before pause generation and bypass retirement', () => {
  const refresh = sourceSection(
    pipelineSource,
    'async function rpPipelineRefresh(options = {}, refreshContext = null)',
    '// #6602 regression guard',
  );
  const reconcileAt = refresh.indexOf('_rpReconcileQueuePauseStatuses');
  const bypassAt = refresh.indexOf('pipeline-unchanged-result-bypass');
  const pauseItemsAt = refresh.indexOf('const _rpPauseItems = _rpQueuePausePipelineItems()');
  assert.ok(reconcileAt >= 0, 'full refresh must read authoritative pause status');
  assert.ok(bypassAt > reconcileAt, 'status reconciliation must be accepted before unchanged bypass');
  assert.ok(pauseItemsAt > bypassAt, 'pause cards must be generated after the bypass decision');
  assert.match(refresh, /queuePauseStatusResult\?\.changed/);
  assert.match(refresh, /_rpRetireClearedQueuePauseItems\(_rpPauseItems\)/);
});

test('C4: a capacity-waiting project does not report changed on every reconcile', async () => {
  // _setStatuses normalizes worktree-capacity waits to null; the authoritative
  // /status payload carries the RAW capacity object. Pre-fix the reconciler
  // compared raw vs normalized, so the project mismatched on EVERY tick —
  // permanently defeating the unchanged-result bypass.
  const capacityReason = { type: 'worktree-capacity', headline: 'Waiting for a slot' };
  const context = createHarness({
    statuses: [{ slug: 'orbit', queuePausedReason: null }],
    authoritative: [{ slug: 'orbit', queuePausedReason: capacityReason }],
  });
  context._isWorktreeCapacityWait = (reason) => reason != null
    && typeof reason === 'object' && reason.type === 'worktree-capacity';
  const first = await context._rpReconcileQueuePauseStatuses({ reason: 'user-refresh' });
  assert.equal(first.ok, true);
  assert.equal(first.changed, false, 'normalized-vs-raw capacity wait must not count as a change');
  const second = await context._rpReconcileQueuePauseStatuses({ reason: 'user-refresh' });
  assert.equal(second.changed, false, 'second consecutive reconcile must stay unchanged');
});
