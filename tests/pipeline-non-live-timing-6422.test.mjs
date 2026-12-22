import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });

test('a non-live running row renders state age, never process elapsed time', () => {
  const presentation = context.OrbitPipelineStore.derivePresentation({
    id: 'q6422',
    queueRowId: 6422,
    status: 'running',
    liveSession: false,
    startedAt: '2026-08-15T20:00:00.000Z',
    updatedAt: '2026-08-15T20:55:00.000Z',
  });

  assert.equal(presentation.inFlight, false);
  assert.equal(presentation.elapsedLiveEligible, false);
  assert.match(pipelineSource, /const isRunning = _isInFlight \|\| _isSettling \|\| _isNeedsAttention;/);
  assert.match(pipelineSource, /const showLiveTimer = _presentation\.elapsedLiveEligible === true/);
  assert.match(
    pipelineSource,
    /timeStr = rpPipelineRelativeTime\(\s*item\.time \|\| item\.updatedAt \|\| item\.updated_at \|\| item\.queuedAt \|\| item\.createdAt\s*\)/,
  );
});
