import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import '../src/modules/pipeline-item-contract.js';
import '../src/modules/pipeline-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const store = globalThis.OrbitPipelineStore;

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `${name} must exist`);
  const open = pipelineSource.indexOf('{', pipelineSource.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  while (depth > 0 && cursor < pipelineSource.length) {
    const character = pipelineSource[cursor++];
    if (character === '{') depth += 1;
    if (character === '}') depth -= 1;
  }
  return pipelineSource.slice(match.index, cursor);
}

test('#NNN scheduled reconciliation tracks the latest generation and a synchronous commit consumes it', () => {
  const scheduleSource = extractFunction('_rpPipelineScheduleReconcile');
  const build = new Function(`${scheduleSource}
    let _rpPipelineStoreState = { revision: 1 };
    let _rpPipelineOverlayState = { revision: 0 };
    let _rpPipelineReconcileFrame = null;
    let _rpPipelineReconcileLifecycleToken = null;
    let _rpPipelineReconcileScheduledOptions = {};
    let _rpPipelineReconcileScheduledGeneration = null;
    let _rpPipelineLastCommittedGeneration = null;
    let nextFrame = 1;
    let scheduled = null;
    let passes = 0;
    const OrbitRendererPerformanceRecovery = {
      flag: () => true,
      metrics: { increment() {} },
    };
    const requestAnimationFrame = (callback) => { scheduled = callback; return nextFrame++; };
    const _rpViewportTransactionIsActive = () => false;
    const _rpDeferPipelineWorkUntilFocusPaint = () => false;
    const _rpWaitForPipelineFocusPaint = () => null;
    const _rpPipelinePerfFlag = () => false;
    const _rpRunViewportTransaction = (_meta, callback) => callback();
    const _rpPipelineReconcileMigratedSections = () => { passes += 1; };
    return {
      schedule: _rpPipelineScheduleReconcile,
      advance() { _rpPipelineStoreState = { revision: _rpPipelineStoreState.revision + 1 }; },
      commitCurrent() { _rpPipelineLastCommittedGeneration = _rpPipelineStoreState.revision + ':' + _rpPipelineOverlayState.revision; },
      flush() { const callback = scheduled; scheduled = null; callback?.(); },
      passes: () => passes,
      pendingGeneration: () => _rpPipelineReconcileScheduledGeneration,
    };
  `);
  const harness = build();
  harness.schedule({ reason: 'revision-1' });
  harness.advance();
  harness.schedule({ reason: 'revision-2' });
  assert.equal(harness.pendingGeneration(), '2:0');
  harness.commitCurrent();
  harness.flush();
  assert.equal(harness.passes(), 0, 'the queued pass for a synchronously committed generation is consumed');
});

test('#NNN unchanged snapshots preserve state identity and perform no structural work', () => {
  const item = store.normalizeItem({ id: 'fixture', queueRowId: 1, project: 'orbit', status: 'running', revision: 1 });
  const first = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [item] });
  const second = store.reducePipeline(first, { type: 'POLL_SNAPSHOT', items: [item] });
  assert.equal(second, first);
  assert.match(
    pipelineSource,
    /if \(changed && options\.reconcile !== false\) \{[\s\S]*?_rpPipelineScheduleReconcile\(\{[\s\S]*?affectedKeys:/,
  );
});

test('#NNN each migrated section appears once in the atomic reconcile order', () => {
  assert.match(pipelineSource, /for \(const section of _rpPipelineAtomicReconcileOrder\(\)\)/);
  assert.doesNotMatch(
    extractFunction('_rpPipelineReconcileMigratedSections'),
    /for \(const section of _rpPipelineAtomicDestinationSections\(\)\)[\s\S]*for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/,
  );
});
