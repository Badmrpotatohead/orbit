// Prompt #5511 — behavioral viewport, SSE, terminal, and fingerprint boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const transactionSource = readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const dashboardCssSource = readFileSync(path.join(root, 'src/dashboard.css'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Missing production helper ${name}`);
  let parens = 0;
  let signatureEnd = match.index;
  for (; signatureEnd < source.length; signatureEnd++) {
    if (source[signatureEnd] === '(') parens++;
    else if (source[signatureEnd] === ')' && --parens === 0) break;
  }
  const open = source.indexOf('{', signatureEnd);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth++;
    else if (source[cursor] === '}') depth--;
    cursor++;
  }
  return source.slice(match.index, cursor);
}

function installTransactionHarness() {
  const dom = new JSDOM('<!doctype html><div id="rp-pipeline-list"></div>', { runScripts: 'outside-only' });
  const { window } = dom;
  const calls = { capture: 0, restore: 0, resetValues: [] };
  window._rpFindPipelineScrollContainer = () => window.document.getElementById('rp-pipeline-list');
  window._rpCapturePipelineViewport = (_list, options) => {
    calls.capture++;
    calls.resetValues.push(options.resetScroll);
    return { scrollTop: 120, resetScroll: options.resetScroll, anchor: null };
  };
  window._rpRestorePipelineViewport = () => { calls.restore++; };
  window.eval(transactionSource);
  return { window, calls };
}

test('mixed structural batch and nested calls capture and restore exactly once', () => {
  const { window, calls } = installTransactionHarness();
  window._rpRunViewportTransaction({ reason: 'sse', resetScroll: true }, () => {
    for (const helper of ['replace', 'insert', 'remove', 'divider', 'freeze-button']) {
      window._rpViewportTransactionMarkMutation(helper);
    }
    window._rpRunViewportTransaction({ reason: 'poll' }, () => {
      window._rpViewportTransactionMarkMutation('nested-replace');
    });
  });
  assert.equal(calls.capture, 1);
  assert.equal(calls.restore, 1);
  assert.deepEqual(calls.resetValues, [false], 'automatic resetScroll input is ignored');
});

test('no-op transaction skips restore and thrown mutation restores then releases active state', () => {
  const { window, calls } = installTransactionHarness();
  window._rpRunViewportTransaction({ reason: 'poll' }, () => {});
  assert.equal(calls.restore, 0);
  assert.throws(() => window._rpRunViewportTransaction({ reason: 'sse' }, () => {
    window._rpViewportTransactionMarkMutation('throwing-structural-helper');
    throw new Error('boom');
  }), /boom/);
  assert.equal(calls.restore, 1);
  assert.equal(window._rpViewportTransactionIsActive(), false);
  window._rpRunViewportTransaction({ reason: 'poll' }, () => window._rpViewportTransactionMarkMutation('future'));
  assert.equal(calls.capture, 3, 'future mutation is outermost, not poisoned as nested');
  assert.equal(calls.restore, 2);
});

test('only enumerated user navigation reasons can reset scroll', () => {
  for (const reason of ['sse', 'freeze-refresh', 'poll', 'filter', 'render', undefined]) {
    const { window, calls } = installTransactionHarness();
    window._rpRunViewportTransaction({ reason, resetScroll: true }, () => window._rpViewportTransactionMarkMutation('automatic'));
    assert.deepEqual(calls.resetValues, [false], `${reason || 'missing'} must preserve scroll`);
  }
  for (const reason of ['user-refresh', 'jump-to-top']) {
    const { window, calls } = installTransactionHarness();
    window._rpRunViewportTransaction({ reason }, () => window._rpViewportTransactionMarkMutation('navigation'));
    assert.deepEqual(calls.resetValues, [true]);
  }
  assert.doesNotMatch(dashboardSource, /rpPipelineForceRefresh\(\)/);
  assert.match(dashboardSource, /rpPipelineForceRefresh\('user-refresh'\)/);
  // #6848 replaced the direct rpPipelineForceRefresh('sse') call with
  // _rpSseThrottledForceRefresh, which coalesces/retries SSE-driven refreshes
  // and forwards an options object (still carrying reason: 'sse') instead of
  // the bare string literal.
  const throttled = extractFunction(dashboardSource, '_rpSseThrottledForceRefresh');
  assert.match(throttled, /reason:\s*'sse'/, 'the throttled SSE path still tags its refresh with reason: sse');
  assert.match(throttled, /rpPipelineForceRefresh\(/, 'the throttled SSE path still calls through to rpPipelineForceRefresh');
});

test('structural helpers are transaction-guarded and the keyed patcher has no private restore', () => {
  for (const name of ['_rpPipelineReconcileSectionDom', '_rpPatchPipelineContent']) {
    assert.match(extractFunction(pipelineSource, name), /_rpViewportTransaction(?:Require|MarkMutation)/, name);
  }
  assert.doesNotMatch(pipelineSource, /function _rp(?:ReplaceObservedCard|NormalizePipelineSections|InsertNewCardInCorrectPosition)/);
  const patcher = extractFunction(pipelineSource, '_rpPatchPipelineContent');
  assert.doesNotMatch(patcher, /scrollTop\s*=/);
  assert.doesNotMatch(patcher, /_rpRestorePipelineViewport/);
});

test('single-card inputs dispatch and cannot replace DOM directly', () => {
  const updateSingle = extractFunction(pipelineSource, '_rpUpdateSingleCard');
  assert.match(updateSingle, /_rpPipelineDispatch/);
  assert.match(updateSingle, /SSE_TRANSITION/);
  assert.doesNotMatch(updateSingle, /querySelector|replaceWith|innerHTML|scrollTop\s*=/);
  assert.doesNotMatch(pipelineSource, /function _rpReplaceObservedCard/);
});

test('terminal transitions update reducer truth and perform no frozen DOM patch', () => {
  const terminalWriter = extractFunction(pipelineSource, '_rpFreezeMarkTerminalInPlace');
  assert.match(terminalWriter, /_rpPipelineDispatch/);
  assert.match(terminalWriter, /SSE_TRANSITION/);
  assert.doesNotMatch(terminalWriter, /querySelector|replaceWith|innerHTML|classList|scrollTop\s*=/);
});

function installSseHarness() {
  const start = dashboardSource.indexOf("const _PIPELINE_SSE_STRUCTURAL_TYPES");
  const end = dashboardSource.indexOf('function _queuePipelineCardPatch', start);
  if (start < 0 || end < 0) throw new Error('SSE coalescer source block missing');
  const dashState = { pipeline: { items: new Map() } };
  const harnessWindow = {};
  const factory = new Function('_dashState', 'window', '_isPipelineTerminalStatus', `${dashboardSource.slice(start, end)}; return window.__rpPipelineSse5511;`);
  return { api: factory(dashState, harnessWindow, status => ['completed', 'failed', 'cancelled'].includes(status)), dashState };
}

test('SSE coalescer merges a trailing batch and recovers after rejection', async () => {
  const { api } = installSseHarness();
  const batches = [];
  let release;
  api.setExecutor(batch => {
    batches.push(batch);
    if (batches.length === 1) return new Promise(resolve => { release = resolve; });
    return Promise.resolve();
  });
  const draining = api.queue({ rowId: 1, structural: true });
  await Promise.resolve();
  api.queue({ rowId: 2, terminalSafety: true });
  api.queue({ rowId: 3, structural: true });
  release();
  await draining;
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].rowIds].sort(), ['2', '3']);
  assert.equal(batches[1].structural, true);
  assert.equal(batches[1].terminalSafety, true);

  let attempts = 0;
  api.setExecutor(() => {
    attempts++;
    return attempts === 1 ? Promise.reject(new Error('refresh failed')) : Promise.resolve();
  });
  await api.queue({ rowId: 4, structural: true });
  assert.equal(api.state.inFlight, null);
  await api.queue({ rowId: 5, structural: true });
  assert.equal(attempts, 2, 'later event is not suppressed after rejection');
});

test('SSE relevance preserves absent new rows and drops absent stale removals', async () => {
  const { api, dashState } = installSseHarness();
  assert.equal(api.classify('queue:completed', { queueRowId: 99 }).droppable, true);
  const newRow = api.classify('queue-updated', { queueRowId: 100, operation: 'created' });
  assert.equal(newRow.droppable, false);
  assert.equal(newRow.structural, true);
  api.setExecutor(batch => {
    for (const id of batch.rowIds) dashState.pipeline.items.set(Number(id), { queueRowId: Number(id) });
  });
  await api.queue({ rowId: 100, structural: true });
  assert.equal(dashState.pipeline.items.get(100).queueRowId, 100, 'structural reconciliation materializes the absent new row');
});

test('scroll-idle deferral is bounded to the required window and audit instrumentation remains loaded', () => {
  assert.match(pipelineSource, /RP_PIPELINE_SCROLL_IDLE_MS\s*=\s*150/);
  assert.match(pipelineSource, /RP_PIPELINE_MAX_DEFER_MS\s*=\s*2000/);
  assert.match(dashboardSource, /modules\/pipeline-viewport-audit\.js/);
  assert.match(dashboardCssSource, /scrollbar-gutter\s*:\s*stable/);
});
