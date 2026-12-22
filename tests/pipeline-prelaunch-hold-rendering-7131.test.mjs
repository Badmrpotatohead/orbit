import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must remain a standalone renderer invariant`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`${name} must have a closing brace`);
}

function preLaunchHoldRenderer() {
  const invariant = extractFunction(pipelineSource, '_rpPreLaunchHoldRenderState');
  return vm.runInNewContext(`${invariant}; _rpPreLaunchHoldRenderState;`, {});
}

function storeContract() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  return context.OrbitPipelineStore;
}

test('launched cards never render a pre-launch hold from stale launch fields', () => {
  const renderState = preLaunchHoldRenderer();
  const staleLaunchFailure = 'Project orbit launch q11596 exceeded the 180000ms deadline during worktree-provisioning-and-process-registration:orbit#11596.';
  const staleFields = [
    { error: staleLaunchFailure },
    { metadata: { preLaunchHold: { reason: 'hard_lock', message: staleLaunchFailure } } },
    { launch_stage_reason: staleLaunchFailure },
    {
      error: staleLaunchFailure,
      metadata: { preLaunchHold: { reason: 'pre_pull_failed', message: staleLaunchFailure, files: ['src/modules/pipeline.js'] } },
      launch_stage_reason: staleLaunchFailure,
    },
  ];

  for (const status of ['running', 'finalizing', 'awaiting_input', 'completed']) {
    for (const stale of staleFields) {
      const state = renderState({ status, ...stale });
      assert.equal(state.render, false, `${status} must not render a pre-launch hold`);
      assert.equal(state.reason, '', `${status} must not render a Waiting badge from the pre-launch block`);
      assert.equal(state.message, '', `${status} must not present a launch failure as current state`);
    }
  }
});

test('a pending pre_pull_failed hold remains actionable', () => {
  const renderState = preLaunchHoldRenderer();
  const state = renderState({
    status: 'pending',
    project: 'orbit',
    metadata: {
      preLaunchHold: {
        reason: 'pre_pull_failed',
        message: 'Working tree has files that must be committed or ignored.',
        files: ['src/modules/pipeline.js'],
      },
    },
  });
  assert.equal(state.render, true);
  assert.equal(state.reason, 'pre_pull_failed');
  assert.deepEqual([...state.files], ['src/modules/pipeline.js']);
  assert.equal(state.action, 'rescan');
  assert.match(pipelineSource, /_preLaunchHoldRender\.action === 'rescan'[\s\S]{0,700}data-rp-rescan-project/,
    'the render-state action must continue to produce the card re-scan button');
});

test('the first live update replaces startup-snapshot-only fields', () => {
  const store = storeContract();
  const staleLaunchFailure = 'Project orbit launch q11596 exceeded the 180000ms deadline.';
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    startupSnapshot: true,
    provisional: true,
    items: [{
      id: 'orbit-7130', queueRowId: 7130, project: 'orbit', promptNumber: 7130,
      status: 'pending', error: staleLaunchFailure, launch_stage_reason: staleLaunchFailure,
      metadata: { preLaunchHold: { reason: 'hard_lock', message: staleLaunchFailure } },
    }],
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [{
      id: 'orbit-7130', queueRowId: 7130, project: 'orbit', promptNumber: 7130,
      status: 'running', launch_state: 'accepted', launch_stage: 'registered_running', liveSession: true,
    }],
  });
  const live = state.itemsByKey['queue:7130'];
  assert.equal(live.status, 'running');
  assert.equal(live.error, undefined);
  assert.equal(live.launch_stage_reason, undefined);
  assert.equal(live.metadata, undefined);
});
