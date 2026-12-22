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

function boundedFrameHarness({ virtualWindowOnly }) {
  const calls = [];
  let activePlan;
  const state = { section: 'history', prepared: null, models: ['one'], prebuiltNodes: new Map() };
  const plan = {
    phase: 'committing', options: { virtualWindowOnly }, sectionStates: new Map([['history', state]]),
    sectionOrder: ['history'], commitSectionIndex: 0, logicalPlanId: 'history-window', generation: '1:1', mutationId: 'mutation',
    sectionOwners: new Map(),
  };
  activePlan = plan;
  const context = vm.createContext({
    _RP_PIPELINE_RECONCILE_FRAME_BUDGET_MS: 10,
    _RP_HISTORY_MAX_MOUNTED: 100,
    _RP_PIPELINE_RECONCILE_SLICE_MAX_OPERATIONS: 25,
    _rpPipelineReleaseBoundedFrame: () => {},
    _rpPipelineReconcileAuthority: {
      active: () => activePlan,
      beginSlice: () => ({ physicalSlice: 7 }),
    },
    _rpWaitForPipelineFocusPaint: () => null,
    _rpPipelineValidateBoundedPlan: () => ({ ok: true }),
    _rpPipelineMonotonicNow: () => 1,
    _rpPipelinePerfIncrement: () => {},
    _rpPipelineReconcileSectionDom: (section, options) => {
      calls.push({ section, options });
      return options.boundedPrepare ? { keyedPlan: { rows: 17 } } : { done: true };
    },
    _rpPipelineCaptureVirtualizationFence: () => 'fence',
    _rpPipelineFinalizeBoundedPlan: committedPlan => {
      committedPlan.finalized = true;
      activePlan = null;
    },
    _rpPipelineScheduleBoundedFrame: () => {},
    _rpPipelineFailBoundedPlan: error => { throw error; },
    _rpViewportTransactionIsActive: () => true,
    document: { getElementById: id => ({ id }) },
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineRunBoundedFrame'), context);
  return { calls, context, plan };
}

test('a virtual history window atomically prepares spacers and keyed rows in one bounded frame', () => {
  const { calls, context, plan } = boundedFrameHarness({ virtualWindowOnly: true });
  context._rpPipelineRunBoundedFrame();
  assert.equal(calls.length, 2, 'the preplanned history window must prepare and commit in the same frame');
  assert.equal(calls[0].section, 'history');
  assert.equal(calls[0].options.boundedPrepare, true);
  assert.equal(calls[1].options.boundedSectionPlan.keyedPlan.rows, 17);
  assert.equal(calls[1].options.maxOperations, 300,
    'the atomic history commit has capacity for spacer writes and all bounded rows');
  assert.equal(plan.commitSectionIndex, 1, 'the history section commits exactly once');
  assert.equal(plan.finalized, true);
});

test('ordinary nonvirtual plans remain sliced after their prepare pass', () => {
  const { calls, context, plan } = boundedFrameHarness({ virtualWindowOnly: false });
  context._rpPipelineRunBoundedFrame();
  assert.equal(calls.length, 1, 'nonvirtual plans keep their normal prepare-then-slice cadence');
  assert.equal(calls[0].options.boundedPrepare, true);
  assert.equal(plan.commitSectionIndex, 0, 'the later physical slice remains responsible for committing the keyed plan');
  assert.equal(plan.finalized, undefined);
});

function scheduleHarness() {
  const reconciles = [];
  const callbacks = [];
  const context = vm.createContext({
    _rpHistoryWindowFrame: null,
    _rpHistoryWindowLifecycleToken: null,
    _rpHistoryWindowRange: { start: 26, end: 43 },
    _rpHistoryAllModels: [{ renderKey: 'history:26' }],
    _rpIsScrolling: true,
    _rpPipelinePerfFlag: name => name === 'pipelineHistoryVirtualization' || name === 'pipelineBoundedDomReconciliation',
    _rpHistoryVirtualizer: { calculateWindow: () => ({ start: 26, end: 43 }) },
    _rpReadPipelineHistoryViewportGeometry: () => ({ sectionTop: 100, viewportHeight: 400, scrollTop: 1_000 }),
    _rpPipelineScheduleReconcile: options => reconciles.push(options),
    requestAnimationFrame: callback => { callbacks.push(callback); return callbacks.length; },
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineScheduleHistoryWindow'), context);
  const runFrame = () => callbacks.shift()();
  return { callbacks, context, reconciles, runFrame };
}

test('history window scheduling ignores repeated scrolls with the same calculated range', () => {
  const h = scheduleHarness();
  h.context._rpPipelineScheduleHistoryWindow('scroll');
  h.runFrame();
  assert.equal(h.reconciles.length, 0, 'same-range scroll work does not reconcile an unchanged virtual window');

  h.context._rpHistoryVirtualizer.calculateWindow = () => ({ start: 27, end: 44 });
  h.context._rpPipelineScheduleHistoryWindow('scroll');
  h.runFrame();
  assert.equal(h.reconciles.length, 1, 'a changed range schedules its bounded reconciliation');
  assert.equal(h.reconciles[0].reason, 'virtual-window-scroll');
  assert.equal(h.reconciles[0].preserveViewport, false);
});

test('a changed history height schedules reconciliation even when its window range is unchanged', () => {
  const h = scheduleHarness();
  h.context._rpPipelineScheduleHistoryWindow('height-correction');
  h.runFrame();
  assert.equal(h.reconciles.length, 1);
  assert.equal(h.reconciles[0].reason, 'virtual-window-height-correction');
  assert.equal(h.reconciles[0].preserveViewport, false, 'active scrolling keeps numeric scroll position authoritative');
});
