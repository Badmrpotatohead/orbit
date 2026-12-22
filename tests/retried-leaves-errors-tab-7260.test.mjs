import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { buildQueueAllCanonicalPayload } from '../src/queue-all-builder.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';

const root = path.resolve(import.meta.dirname, '..');
const NOW = Date.parse('2026-09-07T12:00:00.000Z');
const params = { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 };
const config = { projects: { orbit: { display_name: 'Orbit' } } };
const pipelineRendererSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

const contractSource = readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const storeContext = vm.createContext({ console });
storeContext.globalThis = storeContext;
vm.runInContext(contractSource, storeContext, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, storeContext, { filename: 'pipeline-store.js' });
const store = storeContext.OrbitPipelineStore;

function productionIsActionableFailure(item) {
  return item?.pipelineOutcome?.kind === 'actionable_failure'
    && item?.pipelineOutcome?.actionAvailable === true;
}

function productionIsRetried(item) {
  return item?.pipelineOutcome?.kind === 'resolved'
    && item?.pipelineOutcome?.replacedByQueueId != null;
}

// q11779 -> q11822 shape from the #7260 bug report: the predecessor's DB
// `verdict` column is never touched by createRetrySuccessorWithDb (only
// `status`/`terminal_reason`/`replaced_by_queue_id` are), so it stays at
// whatever it was before the retry — here 'failed', from the original run.
function retriedRows() {
  return [
    {
      id: 11779,
      project: 'orbit',
      prompt_number: 7258,
      authoritative_prompt_number: 7258,
      content: '[Orbit] Prompt #7258 — unify dependency slot status wording',
      status: 'superseded',
      verdict: 'failed',
      root_queue_row_id: 11779,
      replaced_by_queue_id: 11822,
      terminal_reason: JSON.stringify({
        state: 'RETRY_SUPERSEDED',
        headline: 'Superseded — retried as q11822',
        evidence: { source: 'fresh-successor', retryQueueRowId: 11822, predecessorQueueRowId: 11779 },
      }),
      created_at: '2026-09-06 11:00:00',
      completed_at: '2026-09-06 11:30:00',
    },
    {
      id: 11822,
      project: 'orbit',
      prompt_number: 7258,
      authoritative_prompt_number: 7258,
      content: '[Orbit] Prompt #7258 — unify dependency slot status wording',
      status: 'pending_approval',
      root_queue_row_id: 11779,
      parent_queue_row_id: 11779,
      retry_of_queue_id: 11779,
      created_at: '2026-09-07 09:00:00',
    },
    {
      id: 11900,
      project: 'orbit',
      prompt_number: 7300,
      content: '[Orbit] Prompt #7300 — never retried failure',
      status: 'failed',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'still broken, no successor yet' }),
      verdict: 'failed',
      created_at: '2026-09-06 11:00:00',
      completed_at: '2026-09-06 11:30:00',
    },
  ];
}

async function buildCanonicalPayload(rows) {
  return buildQueueAllCanonicalPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    readSnapshots: async () => ({
      completions: new Map(),
      projections: new Map(),
      qa: new Map(),
      counters: {},
    }),
    nowMs: NOW,
    params,
    config,
  });
}

function byRowId(items) {
  return new Map(items.map((item) => [item.queueRowId, item]));
}

test('#7260 a retried predecessor is resolved off the Errors projection even with a stale FAILED verdict', async () => {
  const result = await buildCanonicalPayload(retriedRows());
  const payload = JSON.parse(result.body);
  const items = byRowId(payload.items);

  const predecessor = items.get(11779);
  assert.equal(predecessor.replacedByQueueId, 11822);
  assert.equal(predecessor.retryOfQueueId, null);
  // The successor is present in this snapshot, so the predecessor's card can
  // name the prompt number it was retried as rather than only the queue id.
  assert.equal(predecessor.replacedByPromptNumber, 7258);
  // The legacy `verdict` column is never touched by createRetrySuccessorWithDb,
  // so it still says FAILED here — exactly the q11779 shape from the bug
  // report. The fix must not depend on that stale value ever changing.
  assert.equal(predecessor.finalState, 'SUPERSEDED');
  assert.equal(productionIsActionableFailure(predecessor), false);
  assert.equal(productionIsRetried(predecessor), true);

  const successor = items.get(11822);
  assert.equal(successor.retryOfQueueId, 11779);
  assert.equal(successor.replacedByQueueId, null);

  const neverRetried = items.get(11900);
  assert.equal(productionIsActionableFailure(neverRetried), true);
  assert.equal(productionIsRetried(neverRetried), false);
});

test('#7279a the Errors store filter excludes a retried predecessor', async () => {
  const result = await buildCanonicalPayload(retriedRows());
  const payload = JSON.parse(result.body);

  const errorsView = store.partitionPipelineView(payload.items, {
    feedFilter: 'errors',
    isActionableFailure: productionIsActionableFailure,
  });
  const errorsKeys = Array.from(errorsView.items, (item) => item.queueRowId);
  assert.ok(errorsKeys.includes(11900), 'a failed row with no successor stays in Errors');
  assert.ok(!errorsKeys.includes(11779), 'the retried predecessor must not remain in Errors');
});

test('#7281 the History selector omits retried predecessors without mutating the rows', async () => {
  const result = await buildCanonicalPayload(retriedRows());
  const payload = JSON.parse(result.body);
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: payload.items,
  });
  const overlay = store.createOverlayState();
  const historyBefore = store.selectHistoryViewModels(state, overlay);
  const historyAfter = store.selectHistoryViewModels(state, overlay, {
    includeItem: (item) => !productionIsRetried(item),
  });

  assert.equal(historyBefore.length, 2, 'the fixture starts with two History rows');
  assert.deepEqual(Array.from(historyAfter, (model) => model.item.queueRowId), [11900]);
  assert.deepEqual(
    Array.from(store.selectSectionViewModels(state, overlay, 'approval'), (model) => model.item.queueRowId),
    [11822],
  );
  assert.equal(state.itemsByKey['queue:11779'].replacedByQueueId, 11822);
  assert.equal(state.itemsByKey['queue:11779'].pipelineOutcome.kind, 'resolved');
});

test('#7281 the History renderer uses the existing retried resolver on every render', () => {
  assert.match(
    pipelineRendererSource,
    /function _rpPipelineItemEligibleForWindow\(item\) \{[\s\S]*?return _rpPipelineReducerSectionForItem\(item\) !== 'history' \|\| !_rpIsRetriedItem\(item\);[\s\S]*?\}/,
  );
  assert.equal(
    (pipelineRendererSource.match(/return _rpPipelineItemEligibleForWindow\(item\);/g) || []).length,
    2,
    'full renders and fast filter switches share the same History inclusion predicate',
  );
  assert.doesNotMatch(pipelineRendererSource, /history.*replacedByQueueId|replacedByQueueId.*history/);
});

test('#7281 an automatic supersession also leaves History while an ordinary failure remains', async () => {
  const rows = retriedRows();
  rows.push({
    id: 11901,
    project: 'orbit',
    prompt_number: 7301,
    content: '[Orbit] Prompt #7301 — automatic retry predecessor',
    status: 'superseded',
    verdict: 'launch_failed',
    replaced_by_queue_id: 11902,
    terminal_reason: JSON.stringify({ state: 'RETRY_SUPERSEDED', headline: 'Superseded by automatic retry' }),
    created_at: '2026-09-06 10:00:00',
    completed_at: '2026-09-06 10:30:00',
  });
  const result = await buildCanonicalPayload(rows);
  const payload = JSON.parse(result.body);
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: payload.items });
  const history = store.selectHistoryViewModels(state, store.createOverlayState(), {
    includeItem: (item) => !productionIsRetried(item),
  });

  assert.deepEqual(Array.from(history, (model) => model.item.queueRowId), [11900]);
  assert.equal(payload.items.find((item) => item.queueRowId === 11901).replacedByQueueId, 11902);
  assert.equal(payload.items.find((item) => item.queueRowId === 11900).status, 'failed');
});

test('#7260 projectPipelineOutcome reads replaced_by_queue_id regardless of manual vs automatic retry origin', () => {
  const manual = projectPipelineOutcome({
    status: 'superseded',
    verdict: 'failed',
    finalState: 'RETRY_SUPERSEDED',
    replacedByQueueId: 11822,
    replacedByPromptNumber: 7258,
  });
  assert.equal(manual.kind, 'resolved');
  assert.equal(manual.actionAvailable, false);
  assert.equal(manual.replacedByQueueId, 11822);
  assert.equal(manual.replacedByPromptNumber, 7258);

  // #6863 automatic maintenance retry (runAutoRelaunchRecoveryCycle) goes
  // through the same createRetrySuccessorWithDb lineage columns, so the same
  // check must resolve it identically without inspecting how the successor
  // was created.
  const automatic = projectPipelineOutcome({
    status: 'superseded',
    verdict: 'launch_failed',
    finalState: 'RETRY_SUPERSEDED',
    replaced_by_queue_id: 22001,
  });
  assert.equal(automatic.kind, 'resolved');
  assert.equal(automatic.actionAvailable, false);
  assert.equal(automatic.replacedByQueueId, 22001);
});
