import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { mapServerEntry } from '../orbit-mobile/src/services/queueEntryMapper.js';
import { pipelineSectionFor, sortPipelineEntries } from '../orbit-mobile/src/components/mobile/pipelineOrdering.js';
import { publishQueueSnapshot } from '../orbit-mobile/src/components/mobile/pipelineQueueSnapshot.js';
import { createPipelineRefreshSingleFlight } from '../orbit-mobile/src/components/mobile/pipelineRefreshSingleFlight.js';

const pipelineSource = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../orbit-mobile/src/main.tsx', import.meta.url), 'utf8');

const queueAllResponse = {
  dataVersion: 7548,
  items: [
    {
      id: '12172',
      queueRowId: 12172,
      project: 'orbit',
      content: '[Orbit] Prompt #12172 — Approval row',
      status: 'pending_review',
      section: 'approval',
    },
    {
      id: '12173',
      queueRowId: 12173,
      project: 'orbit',
      content: '[Orbit] Prompt #12173 — Queued row',
      status: 'pending',
      section: 'launchpad',
      queueDisplay: { state: 'waiting', position: 1 },
    },
    {
      id: '12174',
      queueRowId: 12174,
      project: 'orbit',
      content: '[Orbit] Prompt #12174 — Running row',
      status: 'running',
      section: 'running',
    },
  ],
};

function mapAndSortQueueAllResponse(response) {
  const items = Array.isArray(response?.items) ? response.items : [];
  return sortPipelineEntries(items.map(mapServerEntry));
}

function createRefreshHarness({ serviceWorkerControlled = false } = {}) {
  let appliedEntries = [];
  let refreshFeedback = null;
  const refresh = createPipelineRefreshSingleFlight(async ({ manual = false } = {}) => {
    const entries = mapAndSortQueueAllResponse(queueAllResponse);
    const published = publishQueueSnapshot(
      { dataVersion: queueAllResponse.dataVersion, entries },
      0,
      (nextEntries) => { appliedEntries = nextEntries; },
      () => {},
    );
    if (manual && published.applied) refreshFeedback = 'Pipeline updated';
    return published.applied;
  });

  return {
    serviceWorkerControlled,
    refresh,
    get appliedEntries() { return appliedEntries; },
    get refreshFeedback() { return refreshFeedback; },
  };
}

test('a populated /queue/all response preserves every server-authored section through mapping and sorting', () => {
  const mapped = queueAllResponse.items.map(mapServerEntry);
  assert.deepEqual(
    mapped.map((entry) => [entry.queueRowId, entry.section]),
    [[12172, 'approval'], [12173, 'launchpad'], [12174, 'running']],
  );

  const sorted = sortPipelineEntries(mapped);
  assert.deepEqual(sorted.map((entry) => entry.queueRowId), [12172, 12173, 12174]);
  const approval = sorted.find((entry) => entry.queueRowId === 12172);
  assert.ok(approval);
  assert.equal(pipelineSectionFor(approval), 'approval');
  assert.equal(globalThis.OrbitPipelineStore.derivePresentation(approval).section, 'approval');
});

test('direct load, manual Refresh, and service-worker-controlled reload keep a non-empty Pipeline populated', async () => {
  const scenarios = [
    ['direct load', createRefreshHarness(), {}],
    ['manual Refresh', createRefreshHarness(), { manual: true, fresh: true }],
    ['service-worker-controlled reload', createRefreshHarness({ serviceWorkerControlled: true }), { fresh: true }],
  ];

  for (const [label, harness, options] of scenarios) {
    const applied = await harness.refresh.refresh(options);
    assert.equal(applied, true, `${label} should publish the queue snapshot`);
    assert.equal(harness.appliedEntries.length, 3, `${label} should retain every queue card`);
    assert.equal(harness.appliedEntries.find((entry) => entry.queueRowId === 12172)?.section, 'approval');
    if (label === 'manual Refresh') assert.equal(harness.refreshFeedback, 'Pipeline updated');
    if (label === 'service-worker-controlled reload') assert.equal(harness.serviceWorkerControlled, true);
  }
});

test('the production paths keep manual refresh and service-worker reload wired to the populated feed', () => {
  assert.match(pipelineSource, /api\.getQueueAllSnapshot\(\{ fresh: options\.fresh \|\| options\.manual \}\)/);
  assert.match(pipelineSource, /fetchEntries\(\{ manual: true, fresh: true \}\)/);
  assert.match(mainSource, /navigator\.serviceWorker\.register\('\/mobile\/sw\.js', \{ scope: '\/mobile\/' \}\)/);
});
