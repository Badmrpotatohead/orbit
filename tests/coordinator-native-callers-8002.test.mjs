// #8002: execute the shipped Coordinator handlers against a deferred native bridge.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { extractFunction, root } from './helpers/approval-handler-harness.mjs';
import path from 'node:path';

const source = fs.readFileSync(path.join(root, 'src/modules/coordinator.js'), 'utf8');
const coreSource = fs.readFileSync(path.join(root, 'src/modules/approval-submission.cjs'), 'utf8');
const handlerSource = ['coordDetailApproveGate1', '_coordModeApproveGate1']
  .map(name => extractFunction(source, name)).join('\n');
const approved = { refresh: true, ok: true, result: { status: 'approved_gate1' } };

function harness({ dirty = false, valid = true, native } = {}) {
  const calls = [];
  const btn = { disabled: false, innerHTML: 'Original start control' };
  const prompts = new Map(dirty ? [[7, 'Edited prompt']] : []);
  const complexities = new Map(dirty ? [[7, 'high']] : []);
  const models = new Map(dirty ? [[7, 'sol']] : []);
  let resolve, reject;
  const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
  const context = vm.createContext({
    orbit: { approval: { requestNative(request) {
      calls.push(['native', JSON.parse(JSON.stringify(request))]);
      return native ? native(request) : pending;
    } } },
    event: { target: { closest: () => btn } },
    document: { getElementById: () => btn },
    state: { coordinatorData: [{ id: 42, title: 'Job', project: 'Orbit' }] },
    _coordModeJobId: 42,
    _coordModeData: { id: 42, status: 'awaiting_gate1', shared_context: 'Shared',
      subtasks: [{ id: 7, title: 'Subtask', prompt: 'Original prompt', phase: 1,
        files_touched: ['a.js'], depends_on: [6], complexity: 'low', model: null }] },
    _coordPanelData: [{ id: 42, status: 'awaiting_gate1' }],
    _coordModeCliBuffer: 'Existing output',
    _coordGate1EditedPrompts: prompts,
    _coordGate1EditedComplexity: complexities,
    _coordGate1EditedModel: models,
    _coordGate1AutoSaveDirty: () => { calls.push(['capture-edits']); return valid; },
    _coordGate1EffectiveComplexity: st => complexities.get(st.id) || st.complexity,
    _coordGate1EffectiveModel: st => models.get(st.id) || st.model,
    fetch: () => { throw new Error('Renderer must not fetch approval or plan routes'); },
    showToast: (...args) => calls.push(['toast', ...args]),
    _coordModeShowApprovedImmediate: (...args) => calls.push(['mode-start', ...args]),
    _setPersistedMsg: (...args) => calls.push(['persist', ...args]),
    coordPanelRefresh: () => calls.push(['refresh']),
    _coordModeRender: () => calls.push(['render']),
    coordPanelRender: () => calls.push(['panel-render']),
    _coordModeLoadAndRender: async id => calls.push(['load', id]),
  });
  vm.runInContext(coreSource + '\n' + handlerSource, context);
  return { context, btn, calls, prompts, complexities, models, resolve, reject };
}

test('detail captures exact native intent synchronously and starts only after success', async () => {
  const h = harness();
  const result = h.context.coordDetailApproveGate1(42);
  assert.deepEqual(h.calls, [['native', { action: 'prepared-approval', kind: 'coordinator', id: 42 }]]);
  assert.equal(h.btn.disabled, true);
  h.resolve(approved);
  assert.equal((await result).status, 'approved_gate1');
  assert.equal(h.calls.filter(call => call[0] === 'mode-start').length, 1);
  assert.equal(h.calls.filter(call => call[0] === 'persist').length, 1);
});

test('detail false settlement restores control and never announces a started job', async () => {
  const h = harness();
  const result = h.context.coordDetailApproveGate1(42);
  h.resolve({ refresh: true, ok: false, result: { error: 'Approval refused' } });
  assert.equal(await result, null);
  assert.deepEqual(h.btn, { disabled: false, innerHTML: 'Original start control' });
  assert.equal(h.calls.some(call => ['mode-start', 'persist', 'refresh'].includes(call[0])), false);
  assert.deepEqual(h.calls.at(-1), ['toast', 'Approval refused', 'error']);
});

test('detail rejected native request restores control without raw fallback', async () => {
  const h = harness();
  const result = h.context.coordDetailApproveGate1(42);
  h.reject(new Error('Trusted click required'));
  assert.equal(await result, null);
  assert.equal(h.btn.disabled, false);
  assert.equal(h.calls.some(call => call[0] === 'mode-start'), false);
});

for (const handler of ['coordDetailApproveGate1', '_coordModeApproveGate1']) test(`#8006 ${handler} retains saved approval without claiming a launch`, async () => {
  const h = harness({ dirty: true });
  const pending = h.context[handler](42);
  h.resolve({ ok: false, approved: true, result: { error: 'Execution response lost.' } });
  const result = await pending;
  assert.equal(result.approved, true); assert.equal(result.launchUnknown, true);
  assert.equal(h.btn.disabled, true); assert.equal(h.btn.innerHTML, 'Approved');
  assert.equal(h.calls.some(call => ['mode-start', 'persist', 'render', 'panel-render'].includes(call[0])), false);
  assert.ok(h.calls.some(call => call[0] === 'refresh'));
  assert.ok(h.calls.some(call => call[0] === 'toast' && /^Approved\./.test(call[1]) && call[2] === 'warning'));
  assert.equal(h.prompts.size, 1);
});

test('dirty mode captures full edited plan in the same synchronous native request', async () => {
  const h = harness({ dirty: true });
  const result = h.context._coordModeApproveGate1();
  assert.deepEqual(h.calls, [['capture-edits'], ['native', {
    action: 'prepared-approval', kind: 'coordinator', id: 42,
    planEdits: { sharedContext: 'Shared', subtasks: [{ id: 7, title: 'Subtask', prompt: 'Edited prompt',
      phase: 1, files_touched: ['a.js'], depends_on: [6], complexity: 'high', model: 'sol' }] },
  }]]);
  assert.equal(h.prompts.size, 1);
  assert.equal(h.context._coordModeData.status, 'awaiting_gate1');
  h.resolve(approved);
  await result;
  assert.equal(h.prompts.size + h.complexities.size + h.models.size, 0);
  assert.equal(h.context._coordModeData.status, 'executing_starting');
  assert.equal(h.context._coordPanelData[0].status, 'executing_starting');
  assert.ok(h.calls.some(call => call[0] === 'load' && call[1] === 42));
});

test('dirty mode refusal preserves edits, original state, output, and control', async () => {
  const h = harness({ dirty: true });
  const result = h.context._coordModeApproveGate1();
  h.resolve({ refresh: true, ok: true, result: { success: false, error: 'Plan changed' } });
  assert.equal(await result, null);
  assert.deepEqual(h.btn, { disabled: false, innerHTML: 'Original start control' });
  assert.equal(h.prompts.get(7), 'Edited prompt');
  assert.equal(h.complexities.get(7), 'high');
  assert.equal(h.models.get(7), 'sol');
  assert.equal(h.context._coordModeData.status, 'awaiting_gate1');
  assert.equal(h.context._coordPanelData[0].status, 'awaiting_gate1');
  assert.equal(h.context._coordModeCliBuffer, 'Existing output');
  assert.equal(h.calls.some(call => ['render', 'panel-render', 'load', 'refresh'].includes(call[0])), false);
});

test('dirty mode route rejection retains edits even if main already saved the plan', async () => {
  const h = harness({ dirty: true });
  const result = h.context._coordModeApproveGate1();
  h.reject(new Error('Prepared subject no longer matches'));
  assert.equal(await result, null);
  assert.equal(h.prompts.size + h.complexities.size + h.models.size, 3);
  assert.equal(h.context._coordModeData.status, 'awaiting_gate1');
  assert.equal(h.btn.disabled, false);
});

test('clean mode omits plan edits and refuses refresh-only settlement', async () => {
  const h = harness();
  const result = h.context._coordModeApproveGate1();
  assert.deepEqual(h.calls[1], ['native', { action: 'prepared-approval', kind: 'coordinator', id: 42 }]);
  h.resolve({ refresh: true });
  assert.equal(await result, null);
  assert.equal(h.btn.innerHTML, 'Original start control');
  assert.equal(h.context._coordModeData.status, 'awaiting_gate1');
});

test('empty dirty prompts refuse before native dispatch', async () => {
  const h = harness({ valid: false });
  await h.context._coordModeApproveGate1();
  assert.equal(h.calls.some(call => call[0] === 'native'), false);
  assert.equal(h.btn.disabled, false);
});

test('both rendered start controls declare the exact prepared entity capture attributes', () => {
  for (const control of ['coord-detail-btn primary', 'coord-mode-btn-primary']) {
    const tag = source.match(new RegExp(`<button class="${control}"[^>]+>`))?.[0];
    assert.ok(tag, control);
    assert.ok(tag.includes('data-orbit-native-action="prepared-approval"'));
    assert.ok(tag.includes('data-orbit-native-kind="coordinator"'));
    assert.ok(tag.includes('data-orbit-native-id="${data.id}"'));
  }
});
