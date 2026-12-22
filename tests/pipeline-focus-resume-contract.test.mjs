import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function span(start, end) {
  const startIndex = source.indexOf(start);
  assert.notEqual(startIndex, -1, `missing ${start}`);
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.notEqual(endIndex, -1, `missing ${end}`);
  return source.slice(startIndex, endIndex);
}

test('all automatic pipeline entry points honor the focus paint barrier', () => {
  const barrier = span('function _rpDeferPipelineWorkUntilFocusPaint(', 'function _rpPipelineTask(');
  const refresh = span('async function rpPipelineRefresh(', 'const _rpPipelineRefreshImpl =');
  const reconcile = span('function _rpPipelineScheduleReconcile(', 'function _rpPipelineEffectiveSelectorOptions(');
  const render = span('function rpPipelineRender(', 'function _rpPipelineRenderInTransaction(');

  assert.match(refresh, /_rpDeferPipelineWorkUntilFocusPaint\(\s*'pipeline-refresh'/);
  assert.match(reconcile, /_rpDeferPipelineWorkUntilFocusPaint\(\s*'pipeline-reconcile'/);
  assert.match(render, /_rpDeferPipelineWorkUntilFocusPaint\(\s*'pipeline-render'/);
  assert.match(refresh, /focusResumeReleased:\s*true/);
  assert.match(reconcile, /focusResumeReleased:\s*true/);
  assert.match(render, /focusResumeReleased:\s*true/);
  assert.doesNotMatch(barrier, /userInitiated\s*=\s*mutationOptions\.force/,
    'force is also used by automatic SSE reconciliation and cannot bypass first paint');
});

test('refresh mutation identity survives force refresh, phases, rendering, and reconciliation', () => {
  const forceRefresh = span('async function rpPipelineForceRefresh(', '// ─── Freeze-mode data-only refresh');
  const refresh = span('async function rpPipelineRefresh(', 'const _rpPipelineRefreshImpl =');
  const boundedRefresh = span('async function _rpPipelineRefreshBoundedEntry(', 'function rpPipelineToggleAll(');
  const reconcile = span('function _rpPipelineScheduleReconcile(', 'function _rpPipelineEffectiveSelectorOptions(');

  assert.match(forceRefresh, /reasonOrOptions/);
  assert.match(forceRefresh, /mutationId:\s*requestedOptions\.mutationId/);
  assert.match(forceRefresh, /queuedMono:\s*Number\.isFinite/);
  assert.match(refresh, /name:\s*'pipeline-refresh'[\s\S]*mutationId:\s*mutationOptions\.mutationId/);
  assert.match(refresh, /rpPipelineRender\(\{[\s\S]*mutationId:\s*mutationOptions\.mutationId/);
  assert.match(boundedRefresh, /pipeline-refresh-scheduling-wait[\s\S]*mutationId:\s*mutationOptions\.mutationId/);
  assert.match(reconcile, /mutationId:\s*scheduledOptions\.mutationId/);
});

test('already-admitted passive work rechecks the focus barrier at every expensive commit boundary', () => {
  const waitHelper = span('function _rpWaitForPipelineFocusPaint(', 'function _rpPipelineTask(');
  const refresh = span('async function rpPipelineRefresh(', 'const _rpPipelineRefreshImpl =');
  const boundedFrame = span('function _rpPipelineRunBoundedFrame(', 'function _rpPipelineScheduleBoundedFrame(');
  const reconcile = span('function _rpPipelineScheduleReconcile(', 'function _rpPipelineEffectiveSelectorOptions(');
  const pauseStatus = span('async function _rpReconcileQueuePauseStatuses(', 'window.rpReconcileQueuePauseStatuses =');

  assert.match(waitHelper, /while \(_rpFocusResumePerformance\?\.isAwaitingPaint\?\.\(\)\)/,
    'a new focus cycle arriving before continuation commit must be observed');
  assert.match(waitHelper, /waitUntilPaint\?\.\(key/,
    'in-flight work must use the wait-only, non-dropping barrier');
  assert.match(waitHelper, /mutationOptions\.userInitiated === true[\s\S]*reason\.startsWith\('user-'\)/,
    'explicit foreground work must bypass the passive barrier');
  assert.match(refresh, /pipeline-refresh-inflight-normalize[\s\S]*pipeline-refresh-inflight-commit/,
    'fetch and bounded normalization can each cross a native focus event');
  assert.match(boundedFrame, /pipeline-reconcile-inflight-frame[\s\S]*_rpPipelineScheduleBoundedFrame\(\)/,
    'an admitted bounded plan must be retained and rescheduled after paint');
  assert.match(reconcile, /pipeline-reconcile-inflight-frame[\s\S]*_rpPipelineScheduleReconcile/,
    'a legacy reconcile frame must re-enter scheduling after paint');
  assert.match(pauseStatus, /pipeline-pause-status-inflight-commit[\s\S]*_setStatuses\(mergedStatuses\)/,
    'the concurrent pause-status read must not commit during the paint barrier');
});
