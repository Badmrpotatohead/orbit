import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8'), context);
vm.runInContext(readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8'), context);
const store = context.OrbitPipelineStore;

test('#7271 one dismissal overlay hides the same failed row from pipeline and Errors selectors', () => {
  const failed = {
    id: 'done-orbit-q7271', queueRowId: 7271, project: 'orbit', promptNumber: 7271,
    status: 'failed', completedAt: '2026-09-07T12:00:00Z', liveSession: false,
  };
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [failed] });
  let overlay = store.createOverlayState();
  overlay = store.reduceOverlay(overlay, { type: 'SET_DISMISSED', renderKey: 'queue:7271', dismissed: true, now: 1 });

  assert.deepEqual(Array.from(store.selectSectionViewModels(state, overlay, 'history')), []);
  assert.deepEqual(Array.from(store.selectHistoryViewModels(state, overlay, { feedFilter: 'errors' })), []);
});
