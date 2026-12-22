import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');
const dashboardSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf-8');
// #7414 moved the /queue/all item projection from routes/queue.js into the
// worker's builder; rowToItem there is the only place row metadata is exposed.
const queueAllBuilderSrc = readFileSync(path.join(projectRoot, 'src/queue-all-builder.js'), 'utf-8');

function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const m = re.exec(src);
  if (!m) return null;
  const openIdx = src.indexOf('{', m.index);
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return src.slice(m.index, i);
}

const coordinatorFreezeSupportSrc = [
  '_rpParseJsonMaybe',
  '_rpCoordinatorMetadataFromItem',
  '_rpItemIsCoordinatorPrompt',
  '_rpFindPipelineItemByQueueRowId',
  '_rpEventTargetsCoordinatorPrompt',
  '_rpApproveOptimisticPendingDelete',
  '_rpSseGetPendingCount',
  '_rpSseShouldFreezeMutations',
].map(name => extractFn(pipelineSrc, name)).join('\n');
const queuePipelineCardPatchSrc = extractFn(dashboardSrc, '_queuePipelineCardPatch');

function setupWindow() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="rp-pipeline-content"></div></body></html>', {
    runScripts: 'outside-only',
  });
  dom.window.__rafQueue = [];
  dom.window.requestAnimationFrame = (fn) => {
    dom.window.__rafQueue.push(fn);
    return dom.window.__rafQueue.length;
  };
  dom.window.cancelAnimationFrame = () => {};
  dom.window.flushAnimationFrames = () => {
    const queue = dom.window.__rafQueue.splice(0);
    for (const fn of queue) fn();
  };
  return dom.window;
}

test('busy approval telemetry never authorizes SSE card suppression', () => {
  assert.ok(coordinatorFreezeSupportSrc, 'coordinator freeze helper source must be extractable');
  assert.ok(queuePipelineCardPatchSrc, 'production _queuePipelineCardPatch source must be extractable');
  assert.ok(queueAllBuilderSrc.includes('metadata: metadata && !Array.isArray(metadata) ? metadata : null'), 'queue feed must expose row metadata to the dashboard');

  const win = setupWindow();
  win._rpRunViewportTransaction = (_options, mutate) => mutate();
  win.eval(`
    const RP_FREEZE_THRESHOLD = 4;
    const RP_FREEZE_APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review', 'awaiting_approval']);
    var _rpPipelineData = [
      { id: 'queued-orbit-1', queueRowId: 1, status: 'pending_approval', metadata: { type: 'prompt' } },
      { id: 'queued-orbit-2', queueRowId: 2, status: 'pending' },
      { id: 'queued-orbit-3', queueRowId: 3, status: 'pending_approval' },
      { id: 'queued-orbit-4', queueRowId: 4, status: 'pending_approval', metadata: { type: 'coordinator' } },
    ];
    const _rpApproveOptimisticPending = new Set([1, '1', 4, '4']);
    ${coordinatorFreezeSupportSrc}
    window.__freezeCoordinator = _rpSseShouldFreezeMutations({ queueRowId: 4 });
    window.__freezeNormal = _rpSseShouldFreezeMutations({ queueRowId: 1 });
    _rpApproveOptimisticPendingDelete(4);
    window.__guardValues = Array.from(_rpApproveOptimisticPending).map(String).sort();

    const PIPELINE_PATCH_QUEUE_MAX = 500;
    const _pipelinePatchQueue = new Map();
    const _pipelinePatchReducerOwnedRows = new Set();
    const _pipelinePatchMovementRows = new Set();
    var _pipelinePatchTimer = null;
    var _rpIsScrolling = false;
    window.__patchCalls = [];
    window._dashState = { pipeline: { items: new Map([[1, _rpPipelineData[0]], [4, _rpPipelineData[3]]]) } };
    window.rpPipelinePatchSingleCard = function(promptNumber, item) { window.__patchCalls.push(item.queueRowId); };
    ${queuePipelineCardPatchSrc}
    _queuePipelineCardPatch(_rpPipelineData[0]);
    _queuePipelineCardPatch(_rpPipelineData[3]);
    window.flushAnimationFrames();
    window.__queuedPatchCount = _pipelinePatchQueue.size;
  `);

  assert.equal(win.__freezeCoordinator, false, 'coordinator row bypasses SSE freeze suppression');
  assert.equal(win.__freezeNormal, false, 'ordinary rows also remain drawable while the threshold is active');
  assert.equal(JSON.stringify(win.__guardValues), JSON.stringify(['1', '1']), 'only the approved coordinator row is cleared from optimistic pending');
  assert.equal(JSON.stringify(win.__patchCalls), JSON.stringify([4]), 'only coordinator card is patched while ordinary guarded row stays untouched');
  assert.equal(win.__queuedPatchCount, 0, 'patch queue drains without a full pipeline render fallback');
});
