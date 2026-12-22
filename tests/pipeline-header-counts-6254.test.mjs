import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;
const serverStatusSections = Object.fromEntries(Object.entries(context.OrbitPipelineItemContract.PIPELINE_STATUS_CLASSIFICATIONS)
  .map(([status, classification]) => [status, classification.section]));

const item = (status, extra = {}) => ({
  id: `orbit-${status}`,
  queueRowId: status,
  project: 'orbit',
  promptNumber: status,
  status,
  section: extra.section || serverStatusSections[status] || 'needs-attention',
  ...extra,
});

function extractFunction(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`\nfunction ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `${name} must remain discoverable`);
  return source.slice(start, end);
}

test('pending uses the same header bucket as its rendered Queued section', () => {
  const presentation = store.derivePresentation(item('pending'));
  assert.equal(presentation.section, 'launchpad');
  assert.equal(presentation.headerCountBucket, presentation.section);
  assert.equal(presentation.headerCountBucket, 'launchpad');
  assert.notEqual(presentation.headerCountBucket, 'approval', 'pending must not count in the Launchpad approval bucket');
});

test('finalizing and verifying remain countable in Verifying', () => {
  for (const status of ['finalizing', 'verifying']) {
    const presentation = store.derivePresentation(item(status));
    assert.equal(presentation.section, 'verifying');
    assert.equal(presentation.headerCountBucket, 'verifying');
  }
});

test('running without liveSession still counts as Running', () => {
  const presentation = store.derivePresentation(item('running'));
  assert.equal(presentation.section, 'running');
  assert.equal(presentation.live, false, 'liveSession still controls the In flight badge distinction');
  assert.equal(presentation.headerCountBucket, 'running');
  assert.deepEqual({ ...store.selectHeaderCounts(store.reducePipeline(
    store.createPipelineState(),
    { type: 'POLL_SNAPSHOT', items: [item('running')] },
  )) }, { approval: 0, launchpad: 0, waiting: 0, running: 1, verifying: 0, 'needs-attention': 0 });
});

test('header renders exactly three counters and leaves Needs attention to the pinned section', () => {
  assert.deepEqual([...store.PIPELINE_HEADER_DISPLAY_BUCKETS], ['launchpad', 'queued', 'running']);
  assert.deepEqual(
    [...store.PIPELINE_HEADER_DISPLAY_BUCKETS].map((bucket) => store.PIPELINE_HEADER_DISPLAY_LABELS[bucket]),
    ['Launchpad', 'Queued', 'Running'],
  );
  assert.match(pipelineSource, /PIPELINE_HEADER_DISPLAY_BUCKETS\.map/);
  assert.doesNotMatch(pipelineSource, /PIPELINE_HEADER_SECTIONS\.map/);
});

test('approval, queued, waiting, and running statuses each count in exactly one display bucket', () => {
  const expectedByStatus = {
    pending_approval: { launchpad: 1, queued: 0, running: 0 },
    pending: { launchpad: 0, queued: 1, running: 0 },
    waiting: { launchpad: 0, queued: 1, running: 0 },
    running: { launchpad: 0, queued: 0, running: 1 },
  };
  for (const [status, expected] of Object.entries(expectedByStatus)) {
    const statusItem = status === 'waiting' ? item(status, { dependsOn: '123' }) : item(status);
    assert.deepEqual({ ...store.selectHeaderDisplayCounts(null, [statusItem]) }, expected, status);
  }
});

test('finalizing and evidence_incomplete count as Running', () => {
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [item('finalizing')]) },
    { launchpad: 0, queued: 0, running: 1 },
    'finalizing',
  );
  // #7946: a bare evidence_incomplete row is terminal Needs attention. The
  // same status counts as Running only while the server has placed it in
  // Verifying for an active reconciliation.
  const settled = item('evidence_incomplete');
  assert.equal(store.derivePresentation(settled).section, 'needs-attention');
  assert.equal(store.derivePresentation(settled).terminal, true);
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [settled]) },
    { launchpad: 0, queued: 0, running: 0 },
    'evidence_incomplete',
  );
  const reconciling = item('evidence_incomplete', { section: 'verifying' });
  assert.equal(store.derivePresentation(reconciling).terminal, false);
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [reconciling]) },
    { launchpad: 0, queued: 0, running: 1 },
    'evidence_incomplete verifying',
  );
});

test('three displayed numbers exclude Needs attention without double-counting displayed work', () => {
  const liveItems = [
    item('pending_approval'), item('pending'), item('waiting', { dependsOn: '123' }), item('running'),
    item('finalizing'), item('evidence_incomplete'), item('needs_input'), item('unknown'),
    item('completed'),
  ];
  const counts = store.selectHeaderDisplayCounts(null, liveItems);
  const renderedHeaderPopulation = liveItems.filter((entry) => {
    const presentation = store.derivePresentation(entry);
    return !presentation.terminal && presentation.headerDisplayBucket;
  }).length;
  const displayedTotal = Object.values(counts).reduce((total, count) => total + count, 0);
  assert.equal(displayedTotal, renderedHeaderPopulation);
  assert.equal(displayedTotal, 5);
  assert.deepEqual({ ...counts }, { launchpad: 1, queued: 2, running: 2 });
});

test('paused work remains in Needs attention but is omitted from compact header counts', () => {
  const presentation = store.derivePresentation(item('paused'));
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(presentation.headerCountBucket, 'needs-attention');
  assert.equal(presentation.headerDisplayBucket, null);
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [item('paused')]) },
    { launchpad: 0, queued: 0, running: 0 },
  );
});

test('server-authored Needs attention rows do not corrupt active header counts', () => {
  const activeItems = [item('pending'), item('running')];
  const needsAttention = item('finalizing_blocked');
  const presentation = store.derivePresentation(needsAttention);
  assert.equal(presentation.terminal, false);
  assert.equal(presentation.section, 'needs-attention');
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [...activeItems, needsAttention]) },
    { launchpad: 0, queued: 1, running: 1 },
  );
});

test('an unmapped non-terminal display bucket still trips the total-mismatch invariant', () => {
  const brokenSource = storeSource.replace(
    "    running: 'running',",
    "    running: 'unmapped-running',",
  );
  assert.notEqual(brokenSource, storeSource, 'fixture must remove the running row display bucket');
  const brokenContext = vm.createContext({ console });
  brokenContext.globalThis = brokenContext;
  vm.runInContext(brokenSource, brokenContext, { filename: 'pipeline-store-unmapped.js' });
  assert.throws(
    () => brokenContext.OrbitPipelineStore.selectHeaderDisplayCounts(null, [item('running')]),
    /Pipeline header total mismatch: displayed 0, rendered 1/,
  );
});

test('every visible non-terminal section has a matching header bucket', () => {
  const statusBySection = {
    approval: 'pending_approval',
    launchpad: 'pending',
    waiting: item('waiting', { dependsOn: '123' }),
    running: 'running',
    verifying: 'verifying',
    'needs-attention': 'needs_input',
  };
  for (const section of store.PIPELINE_HEADER_SECTIONS) {
    const sectionItem = typeof statusBySection[section] === 'string'
      ? item(statusBySection[section])
      : statusBySection[section];
    const presentation = store.derivePresentation(sectionItem);
    assert.equal(presentation.section, section);
    assert.equal(presentation.headerCountBucket, section, `${section} must not count nowhere`);
    if (section === 'needs-attention') {
      assert.equal(presentation.headerDisplayBucket, null, 'Needs attention is not a compact header bucket');
    } else {
      assert.equal(
        presentation.headerDisplayBucket,
        store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET[section],
        `${section} must map to one display bucket`,
      );
    }
  }
});

test('header counts match the section headings from the same live population', () => {
  // The follower anchor is the function that immediately follows
  // _rpPipelineHeaderCounts in pipeline.js. _rpPipelineObserveTerminalItems was
  // renamed out of existence, and extractFunction's "must remain discoverable"
  // assertion then failed on every run — this cross-surface guard has been dead
  // since, which is how a header count could disagree with its section unnoticed.
  const headerCountsSource = extractFunction(pipelineSource, '_rpPipelineHeaderCounts', '_rpPipelineReconcileTerminalNotifications');
  const liveItems = [
    item('pending_approval'),
    item('pending'),
    item('waiting', { dependsOn: '123' }),
    item('running'),
    item('finalizing'),
    item('verifying'),
    item('needs_input'),
  ];
  context.OrbitPipelineStore = store;
  context._rpPipelineStoreState = store.createPipelineState();
  context._rpPipelineLiveItems = () => liveItems;
  vm.runInContext(`${headerCountsSource}\nthis.readHeaderCounts = _rpPipelineHeaderCounts;`, context, {
    filename: 'pipeline-header-counts.js',
  });
  const counts = context.readHeaderCounts();
  const sectionCounts = store.selectHeaderCounts(null, liveItems);
  const expected = { launchpad: 1, queued: 2, running: 3 };
  assert.deepEqual({ ...counts }, expected);
  assert.deepEqual({ ...counts }, {
    launchpad: sectionCounts.approval,
    queued: sectionCounts.launchpad + sectionCounts.waiting,
    running: sectionCounts.running + sectionCounts.verifying,
  });
  console.log('[PROMPT #6262 live queue section headings + header counts]', JSON.stringify({
    sections: Object.fromEntries(store.PIPELINE_HEADER_SECTIONS.map((section) => [
      store.PIPELINE_SECTION_LABELS[section], sectionCounts[section],
    ])),
    header: Object.fromEntries(store.PIPELINE_HEADER_DISPLAY_BUCKETS.map((bucket) => [
      store.PIPELINE_HEADER_DISPLAY_LABELS[bucket], counts[bucket],
    ])),
  }));
});

test('header rendering uses the shared section labels and the three display bucket labels/titles', () => {
  assert.match(pipelineSource, /PIPELINE_HEADER_DISPLAY_BUCKETS\.map/);
  assert.match(pipelineSource, /PIPELINE_HEADER_DISPLAY_LABELS\[bucket\]/);
  assert.match(pipelineSource, /PIPELINE_HEADER_DISPLAY_TITLES\[bucket\]/);
  for (const bucket of store.PIPELINE_HEADER_DISPLAY_BUCKETS) {
    assert.equal(typeof store.PIPELINE_HEADER_DISPLAY_LABELS[bucket], 'string');
    assert.equal(typeof store.PIPELINE_HEADER_DISPLAY_TITLES[bucket], 'string');
  }
  for (const section of store.PIPELINE_HEADER_SECTIONS) {
    assert.equal(typeof store.PIPELINE_SECTION_LABELS[section], 'string');
    if (section === 'needs-attention') {
      assert.equal(
        Object.prototype.hasOwnProperty.call(store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET, section),
        false,
      );
    } else {
      assert.equal(typeof store.PIPELINE_HEADER_SECTION_TO_DISPLAY_BUCKET[section], 'string');
    }
  }
});

test('every declared non-terminal status keeps a section bucket, while Needs attention is omitted from display buckets', () => {
  const statuses = Object.entries(serverStatusSections)
    .filter(([, section]) => section !== 'history')
    .map(([status]) => status)
    .filter((status) => !store.derivePresentation(item(status)).terminal)
    .concat('unknown_status_for_server_section');
  for (const status of statuses) {
    const statusItem = status === 'waiting' ? item(status, { dependsOn: '123' }) : item(status);
    const presentation = store.derivePresentation(statusItem);
    assert.equal(presentation.terminal, false, status);
    assert.ok(store.PIPELINE_HEADER_SECTIONS.includes(presentation.headerCountBucket), status);
    const counts = store.selectHeaderDisplayCounts(null, [statusItem]);
    if (presentation.section === 'needs-attention') {
      assert.equal(presentation.headerDisplayBucket, null, status);
      assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 0, status);
    } else {
      assert.ok(store.PIPELINE_HEADER_DISPLAY_BUCKETS.includes(presentation.headerDisplayBucket), status);
      assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 1, status);
    }
  }
});

test('a running finish decision shows Needs You and counts in the Launchpad header', () => {
  const row = item('running', {
    liveSession: true,
    startedAt: '2026-10-31T03:25:48.000Z',
    metadata: { idleFinishEscalation: { state: 'decision-required' } },
  });
  const presentation = store.derivePresentation(row);
  assert.equal(presentation.section, 'running');
  assert.equal(presentation.needsOperator, true);
  assert.equal(presentation.badge.label, 'Needs You');
  assert.equal(presentation.badge.className, 'rp-badge-needs_input');
  assert.equal(presentation.headerDisplayBucket, 'launchpad');
  assert.equal(presentation.elapsedLiveEligible, false);
  assert.deepEqual(
    { ...store.selectHeaderDisplayCounts(null, [row]) },
    { launchpad: 1, queued: 0, running: 0 },
  );
  const ordinary = store.derivePresentation(item('running', { liveSession: true, startedAt: '2026-10-31T03:25:48.000Z' }));
  assert.equal(ordinary.needsOperator, false);
  assert.equal(ordinary.badge.label, 'In flight');
  assert.equal(ordinary.headerDisplayBucket, 'running');
  assert.equal(ordinary.elapsedLiveEligible, true);
  assert.match(pipelineSource, /if \(_presentation\.needsOperator\)/);
  assert.match(pipelineSource, /timeStr = 'Needs You'/);
  assert.doesNotMatch(pipelineSource, /needsOperator[\s\S]{0,80}data-prefix="running "/);
});

test('header tooltip copy names the exact sections aggregated by each display bucket', () => {
  assert.deepEqual({ ...store.PIPELINE_HEADER_DISPLAY_TITLES }, {
    launchpad: 'Launchpad — approval section and runs that need the operator',
    queued: 'Queued — Queued + Waiting sections',
    running: 'Running — Running + Verifying sections',
  });
  assert.doesNotMatch(pipelineSource, /'needs-attention': 'var\(--rp-state-needs-you\)'/);
});
