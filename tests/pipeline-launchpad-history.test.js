// Regression for Orbit #4336 after the shared reducer/keyed-renderer migration:
// Launchpad statuses remain active and only canonical terminal statuses enter History.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const projectRoot = process.cwd();
const pipelineSrc = readFileSync(join(projectRoot, 'src', 'modules', 'pipeline.js'), 'utf8');
const contractSrc = readFileSync(join(projectRoot, 'src', 'modules', 'pipeline-item-contract.js'), 'utf8');
const storeSrc = readFileSync(join(projectRoot, 'src', 'modules', 'pipeline-store.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSrc, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSrc, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;
const serverStatusSections = Object.fromEntries(Object.entries(context.OrbitPipelineItemContract.PIPELINE_STATUS_CLASSIFICATIONS)
  .map(([status, classification]) => [status, classification.section]));

const item = (queueRowId, status) => ({
  id: `orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  section: serverStatusSections[status] || 'needs-attention',
});

test('pipeline presentation keeps active and actionable states out of History', () => {
  for (const status of ['launching', 'awaiting_approval', 'pending', 'running', 'pending_approval']) {
    assert.notEqual(store.derivePresentation(item(1, status)).section, 'history', `${status} must remain active`);
  }
  assert.equal(store.derivePresentation(item(1, 'partial')).section, 'history');

  for (const status of ['completed', 'failed', 'cancelled', 'canceled', 'superseded', 'error']) {
    assert.equal(store.derivePresentation(item(2, status)).section, 'history', `${status} must remain terminal`);
  }
});

test('paused is canonically Needs Attention, never Running, Approval, or History', () => {
  assert.equal(store.derivePresentation(item(3, 'paused')).section, 'needs-attention');
});

test('active placement routes through shared section selectors and the keyed reconciler', () => {
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(4, 'pending'), item(5, 'running'), item(6, 'completed')],
  });
  const overlay = store.createOverlayState();
  assert.deepEqual(
    Array.from(store.selectSectionViewModels(state, overlay, 'launchpad'), model => model.renderKey),
    ['queue:4'],
  );
  assert.deepEqual(
    Array.from(store.selectSectionViewModels(state, overlay, 'running'), model => model.renderKey),
    ['queue:5'],
  );
  assert.deepEqual(
    Array.from(store.selectSectionViewModels(state, overlay, 'history'), model => model.renderKey),
    ['queue:6'],
  );
  assert.match(pipelineSrc, /OrbitPipelineStore\.reconcileKeyedSection/);
  assert.doesNotMatch(pipelineSrc, /function _rpInsertNewCardInCorrectPosition/);
});
