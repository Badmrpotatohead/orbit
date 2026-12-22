// Prompt #5483 — freeze badge must count each structural divergence once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.resolve(__dirname, '../src/modules/pipeline.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Production function ${name} was not found`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth++;
    else if (source[cursor] === '}') depth--;
    cursor++;
  }
  return source.slice(match.index, cursor);
}

function createAccumulator() {
  const runtime = new Function(`
    const RP_FREEZE_APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review', 'awaiting_approval']);
    const RP_FREEZE_WAITING_STATUSES = new Set(['pending', 'waiting', 'staged', 'staged-approved']);
    const RP_FREEZE_RUNNING_STATUSES = new Set(['running', 'executing', 'retrying', 'stuck']);
    const RP_FREEZE_TERMINAL_STATUSES = new Set(['completed', 'done', 'partial', 'failed', 'cancelled', 'superseded', 'archived']);
    ${extractFunction('_rpFreezeNormalizeStatus')}
    ${extractFunction('_rpFreezeStatusBucket')}
    ${extractFunction('_rpFreezeMeaningfulChangeKeys')}
    ${extractFunction('_rpFreezeAccumulateChangeKeys')}
    return { _rpFreezeAccumulateChangeKeys };
  `);
  return runtime();
}

function createProductionAccumulator() {
  let schedules = 0;
  let buttonUpdates = 0;
  const runtime = new Function('onSchedule', 'onButtonUpdate', `
    const RP_FREEZE_APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review', 'awaiting_approval']);
    const RP_FREEZE_WAITING_STATUSES = new Set(['pending', 'waiting', 'staged', 'staged-approved']);
    const RP_FREEZE_RUNNING_STATUSES = new Set(['running', 'executing', 'retrying', 'stuck']);
    const RP_FREEZE_TERMINAL_STATUSES = new Set(['completed', 'done', 'partial', 'failed', 'cancelled', 'superseded', 'archived']);
    const _rpFreezeWindowChangeKeys = new Set();
    let _rpPipelineReconcilePending = false;
    const _rpPipelineScheduleReconcile = onSchedule;
    const _rpFreezeUpdateRefreshButton = onButtonUpdate;
    ${extractFunction('_rpFreezeNormalizeStatus')}
    ${extractFunction('_rpFreezeStatusBucket')}
    ${extractFunction('_rpFreezeMeaningfulChangeKeys')}
    ${extractFunction('_rpFreezeAccumulateChangeKeys')}
    ${extractFunction('_rpFreezeAccumulateChanges')}
    return {
      accumulate: _rpFreezeAccumulateChanges,
      reset: () => _rpFreezeWindowChangeKeys.clear(),
      pending: () => _rpPipelineReconcilePending,
    };
  `)(() => { schedules++; }, () => { buttonUpdates++; });
  return {
    ...runtime,
    schedules: () => schedules,
    buttonUpdates: () => buttonUpdates,
  };
}

test('freeze accumulator counts repeated removals and transitions once per window', () => {
  const { _rpFreezeAccumulateChangeKeys } = createAccumulator();
  const counted = new Set();
  const initial = [
    { id: 'A', status: 'pending' },
    { id: 'B', status: 'running' },
  ];
  const frozenServerState = [{ id: 'B', status: 'completed' }];

  assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, initial, frozenServerState), { added: 2, count: 2 });
  for (let poll = 2; poll <= 10; poll++) {
    assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, initial, frozenServerState), { added: 0, count: 2 });
  }

  const withNewArrival = [...frozenServerState, { id: 'C', status: 'pending' }];
  assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, initial, withNewArrival), { added: 1, count: 3 });

  // Refresh starts a new window. The old server state is the new baseline, so
  // re-observing the same state across later polls remains at zero until an
  // actual later divergence occurs.
  counted.clear();
  const baselineAfterRefresh = withNewArrival;
  assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, baselineAfterRefresh, baselineAfterRefresh), { added: 0, count: 0 });
  for (let poll = 1; poll <= 3; poll++) {
    assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, baselineAfterRefresh, baselineAfterRefresh), { added: 0, count: 0 });
  }
  assert.deepEqual(_rpFreezeAccumulateChangeKeys(counted, baselineAfterRefresh, frozenServerState), { added: 1, count: 1 });
});

test('Prompt #6625 production accumulator keeps one freeze-window Set across repeated polls', () => {
  const runtime = createProductionAccumulator();
  const initial = [
    { id: 'A', status: 'pending' },
    { id: 'B', status: 'running' },
  ];
  const frozenServerState = [{ id: 'B', status: 'completed' }];

  assert.deepEqual(runtime.accumulate(initial, frozenServerState), { added: 2, count: 2 });
  for (let poll = 2; poll <= 10; poll++) {
    assert.deepEqual(runtime.accumulate(initial, frozenServerState), { added: 0, count: 2 });
  }
  assert.equal(runtime.schedules(), 1, 'identical polls must not schedule the same divergence repeatedly');
  assert.equal(runtime.buttonUpdates(), 10);
  assert.equal(runtime.pending(), true);

  runtime.reset();
  assert.deepEqual(runtime.accumulate(frozenServerState, frozenServerState), { added: 0, count: 0 });
});

test('freeze exit schedules one reducer reconciliation without a competing accumulator', () => {
  const exitStart = source.indexOf('function _rpFreezeExit(');
  assert.notEqual(exitStart, -1, 'production freeze exit should exist');
  const exitEnd = source.indexOf('\n}\n', exitStart) + 3;
  const exitSource = source.slice(exitStart, exitEnd);
  assert.match(exitSource, /_rpPipelineReconcilePending/);
  assert.match(exitSource, /_rpFreezeWindowChangeKeys\.clear\(\)/);
  assert.match(exitSource, /_rpPipelineScheduleReconcile\(\{\s*force:\s*true/);
  assert.doesNotMatch(source, /_rpFreezeDirtyCount|_rpFreezeCountedChanges/);
  assert.doesNotMatch(source, /_rpFreezeAccumulateChangeKeys\(new Set\(\)/);
  assert.equal([...source.matchAll(/_rpFreezeAccumulateChanges\(/g)].length, 3,
    'the production function and both frozen poll call sites must remain wired');
  const applyStart = source.indexOf('function _rpApplyFreezeRefreshPayload(');
  const applyEnd = source.indexOf('\n}', applyStart) + 2;
  assert.doesNotMatch(source.slice(applyStart, applyEnd), /_rpPipelineReconcilePending\s*=\s*true/,
    'the frozen payload path must not reassert pending after bounded-plan admission clears it');
});
