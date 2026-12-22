import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Missing production helper ${name}`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

function flushHarness() {
  const calls = { clears: [], renders: [], patchFlushes: [], settles: [], traces: [] };
  const context = vm.createContext({
    Date: { now: () => 1_000 },
    RP_PIPELINE_MAX_DEFER_MS: 2_000,
    _rpIsScrolling: true,
    _rpScrollSequenceStartedAt: 500,
    _rpScrollIdleTimer: 'idle-timer',
    _rpScrollForceTimer: 'force-timer',
    _rpScrollIdleWaiters: new Set([reason => calls.settles.push(reason)]),
    _rpPendingFlush: true,
    _rpPendingFullRender: true,
    _rpClearScrollTimers: () => {
      calls.clears.push(true);
      context._rpScrollIdleTimer = null;
      context._rpScrollForceTimer = null;
    },
    _rpPipelineTraceEvent: (...args) => calls.traces.push(args),
    rpPipelineRender: options => calls.renders.push(options),
    window: { _rpFlushPipelinePatchQueueAfterScroll: options => calls.patchFlushes.push(options) },
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpFlushDeferredPipelineMutations'), context);
  return { calls, context };
}

test('max-defer never flushes pending pipeline work while a continuous gesture remains active', () => {
  const { calls, context } = flushHarness();
  context._rpFlushDeferredPipelineMutations('max');
  assert.equal(context._rpIsScrolling, true, 'the active gesture retains scroll ownership after its original max timer fires');
  assert.equal(context._rpPendingFlush, true, 'pending work remains deferred until an actual idle flush');
  assert.equal(context._rpPendingFullRender, true, 'the full render request is retained');
  assert.equal(context._rpScrollIdleTimer, 'idle-timer', 'the current idle timer remains armed');
  assert.equal(context._rpScrollForceTimer, null, 'only the expired max timer is released');
  assert.deepEqual(calls.clears, [], 'an active max timer must not clear the scroll timers');
  assert.deepEqual(calls.settles, [], 'idle waiters are not released during an active gesture');
  assert.deepEqual(calls.renders, [], 'no full render may run during an active gesture');
  assert.deepEqual(calls.patchFlushes, [], 'no patch queue flush may run during an active gesture');
});

test('the idle flush applies deferred pipeline work after movement ends', () => {
  const { calls, context } = flushHarness();
  context._rpIsScrolling = false;
  context._rpFlushDeferredPipelineMutations('idle');
  assert.equal(context._rpPendingFlush, false);
  assert.equal(context._rpPendingFullRender, false);
  assert.deepEqual(calls.settles, ['idle']);
  assert.equal(calls.renders.length, 1);
  assert.equal(calls.renders[0].force, true);
  assert.equal(calls.renders[0].flushReason, 'idle');
  assert.equal(calls.patchFlushes.length, 1);
  assert.equal(calls.patchFlushes[0].fullRender, true);
});

test('wheel intent at a clamped bottom renews the scroll hold without a scroll event', () => {
  const scheduled = [];
  const timers = [];
  const context = vm.createContext({
    Date: { now: () => 8_000 },
    RP_PIPELINE_SCROLL_IDLE_MS: 150,
    RP_PIPELINE_MAX_DEFER_MS: 2_000,
    _rpProgrammaticScrollUntil: 0,
    _rpUserScrollIntentUntil: 0,
    _rpUserScrollRevision: 41,
    _rpIsScrolling: false,
    _rpScrollSequenceStartedAt: 0,
    _rpScrollIdleTimer: null,
    _rpScrollForceTimer: null,
    _rpScrollContainer: { id: 'pipeline-list' },
    _rpPipelineScheduleHistoryWindow: reason => scheduled.push(reason),
    _rpFlushDeferredPipelineMutations: reason => timers.push(`flush:${reason}`),
    clearTimeout: timer => timers.push(`clear:${timer}`),
    setTimeout: (_callback, delay) => {
      const id = `timer:${delay}`;
      timers.push(id);
      return id;
    },
  });
  vm.runInContext([
    extractFunction(pipelineSource, '_rpHandlePipelineScroll'),
    extractFunction(pipelineSource, '_rpHandlePipelineScrollIntent'),
  ].join('\n'), context);
  // The list is already clamped at its bottom, so the browser emits wheel input
  // but no subsequent scroll event. Intent itself must keep the idle hold alive.
  context._rpHandlePipelineScrollIntent({ type: 'wheel', target: { id: 'bottom-card' } });
  assert.equal(context._rpUserScrollRevision, 42);
  assert.equal(context._rpIsScrolling, true, 'wheel input renews scrolling even when scrollTop cannot change');
  assert.equal(context._rpScrollSequenceStartedAt, 8_000);
  assert.equal(context._rpScrollIdleTimer, 'timer:150');
  assert.equal(context._rpScrollForceTimer, 'timer:2000');
  assert.deepEqual(scheduled, ['scroll']);
});
