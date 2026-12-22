import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipelinePath = new URL('../src/modules/pipeline.js', import.meta.url);
const pipelineSource = fs.readFileSync(pipelinePath, 'utf8');

function sectionStateHarness(initialState = {}) {
  const stored = new Map([
    ['orbit_pipeline_section_collapse', JSON.stringify(initialState)],
  ]);
  const context = {
    CSS: { escape: value => String(value) },
    Map,
    JSON,
    Object,
    String,
    localStorage: {
      getItem: key => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value)),
    },
    document: {
      getElementById: () => null,
      querySelector: () => ({}),
    },
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    OrbitPipelineItemContract: {
      isTerminalPipelineStatus: status => ['completed', 'failed', 'cancelled'].includes(String(status || '')),
    },
    OrbitPipelineStore: {
      derivePresentation(item) {
        const status = String(item?.status || '').toLowerCase();
        const terminal = ['completed', 'failed', 'cancelled'].includes(status);
        const section = terminal ? 'history'
          : ['finalizing', 'verifying', 'evidence_incomplete'].includes(status) ? 'verifying'
            : ['needs_input', 'awaiting_input', 'stuck', 'paused'].includes(status) ? 'needs-attention'
              : status === 'waiting' ? 'waiting'
                : ['pending_approval', 'pending_review', 'pending_gate1'].includes(status) ? 'approval'
                  : ['running', 'executing'].includes(status) ? 'running'
                    : 'launchpad';
        return { section, live: section === 'running' && item?.liveSession === true, verifying: section === 'verifying' };
      },
    },
    _rpDensityMode: 'advanced',
    _rpPipelineOverlayState: { entries: {} },
    _rpPipelineData: [],
    _rpPipelineIsHistoryItem: item => ['completed', 'failed', 'cancelled'].includes(String(item?.status || '')),
    _rpViewportTransactionIsActive: () => true,
    _rpRunViewportTransaction: (_options, callback) => callback(),
    _rpUpdateSingleCard: () => {},
    _rpPipelineScheduleReconcile: () => {},
  };
  vm.createContext(context);
  const start = pipelineSource.indexOf("var _rpPipelineSectionCollapseStorageKey = 'orbit_pipeline_section_collapse';");
  const end = pipelineSource.indexOf('function openOrFocusProject', start);
  assert.notEqual(start, -1, 'section collapse state block should exist');
  assert.notEqual(end, -1, 'section collapse state block should have a stable boundary');
  vm.runInContext(pipelineSource.slice(start, end), context);
  return { context, stored };
}

test('section collapse and canonical overlay expansion compose in Advanced mode', () => {
  const { context } = sectionStateHarness({ running: true });
  const launchpad = { id: 'launch', status: 'pending_approval' };
  const queued = { id: 'queued', status: 'pending' };
  const running = { id: 'running', status: 'running', liveSession: true };

  assert.equal(context._rpPipelineCardIsCollapsed(launchpad), false);
  assert.equal(context._rpPipelineCardIsCollapsed(queued), false);
  assert.equal(context._rpPipelineCardIsCollapsed(running), true);
  assert.match(context._rpPipelineSectionCollapseControlHtml('running'), /Expand all/);

  context._rpDensityMode = 'basic';
  assert.equal(context._rpPipelineCardIsCollapsed(launchpad), true);
  assert.equal(context._rpPipelineCardIsCollapsed(running), true);
  assert.equal(context._rpPipelineSectionCollapseControlHtml('running'), '');
});

test('pipeline phases use canonical presentation and reserve verifying rows for VERIFYING', () => {
  const { context } = sectionStateHarness();

  assert.equal(context._rpPipelineSectionForItem({ id: 'live', status: 'running', liveSession: true }), 'running');
  assert.equal(context._rpPipelineSectionForItem({ id: 'stale', status: 'running', liveSession: false }), 'running');
  assert.equal(context._rpPipelineSectionForItem({ id: 'finalizing', status: 'finalizing', liveSession: false }), 'verifying');
  assert.equal(context._rpPipelineSectionForItem({ id: 'verifying', status: 'verifying', liveSession: false }), 'verifying');
  assert.equal(context._rpPipelineSectionForItem({ id: 'incomplete', status: 'evidence_incomplete', liveSession: false }), 'verifying');
});

test('bulk section toggles schedule the keyed renderer and preserve overlay details', () => {
  const { context, stored } = sectionStateHarness();
  const itemsBySection = {
    launchpad: [
      { id: 'launch-approval', status: 'pending_approval' },
      { id: 'launch-review', status: 'pending_review' },
    ],
    'in-queue': [
      { id: 'queue-pending', status: 'pending' },
      { id: 'queue-queued', status: 'queued' },
    ],
    running: [
      { id: 'running-active', status: 'running', liveSession: true },
      { id: 'running-input', status: 'awaiting_input', liveSession: true },
    ],
    history: [
      { id: 'history-complete', status: 'completed' },
      { id: 'history-failed', status: 'failed' },
    ],
  };
  const rerendered = [];
  context._rpPipelineData = Object.values(itemsBySection).flat();
  context._rpPipelineOverlayState.entries['running-active'] = { expanded: true };
  context._rpPipelineScheduleReconcile = options => rerendered.push(options.reason);

  for (const section of Object.keys(itemsBySection)) {
    context.rpPipelineToggleSectionCollapse(section);
    assert.equal(context._rpPipelineSectionCollapsed[section], true);
    assert.equal(rerendered.at(-1), `${section}-section-collapse`);
    assert.equal(JSON.parse(stored.get('orbit_pipeline_section_collapse'))[section], true);
  }

  assert.equal(context._rpPipelineOverlayState.entries['running-active'].expanded, true);
});

function detailToggleHarness(densityMode, sectionCollapsed) {
  const item = { id: 'prompt-1', renderKey: 'prompt-1', status: 'running', content: 'Full prompt' };
  const overlay = { entries: {} };
  const context = {
    window: { getSelection: () => ({ toString: () => '' }) },
    String,
    _rpDensityMode: densityMode,
    _rpPipelineSectionCollapsed: { running: sectionCollapsed },
    _rpPipelineData: [item],
    _rpPipelineOverlayState: overlay,
    _rpPipelineCardStateKey: value => String(value?.id ?? value ?? ''),
    _rpPromptContentLoading: new Set(),
    _rpFetchPromptContent: () => {},
    _rpPipelineDispatchOverlay(action) {
      overlay.entries[action.renderKey] = { ...(overlay.entries[action.renderKey] || {}), ...action };
    },
  };
  vm.createContext(context);
  const start = pipelineSource.indexOf('function rpPipelineToggleExpand(id)');
  const endMarker = 'window.rpPipelineToggleFullPrompt = rpPipelineToggleFullPrompt;';
  const end = pipelineSource.indexOf(endMarker, start) + endMarker.length;
  assert.notEqual(start, -1, 'detail toggle block should exist');
  assert.ok(end >= endMarker.length, 'detail toggle block should have a stable boundary');
  vm.runInContext(pipelineSource.slice(start, end), context);
  return { context, overlay };
}

test('card clicks toggle prompt details in every density and section layout state', () => {
  for (const [densityMode, sectionCollapsed] of [
    ['basic', false],
    ['basic', true],
    ['advanced', false],
    ['advanced', true],
  ]) {
    const { context, overlay } = detailToggleHarness(densityMode, sectionCollapsed);
    context.rpPipelineToggleExpand('prompt-1');
    assert.equal(overlay.entries['prompt-1'].expanded, true, `${densityMode}/${sectionCollapsed} should open details`);

    context.rpPipelineToggleExpand('prompt-1');
    assert.equal(overlay.entries['prompt-1'].expanded, false, `${densityMode}/${sectionCollapsed} should close details`);
  }
});

test('section collapse state invalidates every section card fingerprint', () => {
  const collapsed = { launchpad: false, 'in-queue': false, running: false, history: false };
  const context = {
    window: { _rpDensityMode: 'advanced' },
    _rpDensityMode: 'advanced',
    _rpPipelineSectionForItem: item => item.section,
    _rpPipelineSectionIsCollapsed: section => collapsed[section] === true,
    _rpPipelineCardIsExpanded: item => item._pipelineOverlay?.expanded === true,
    _rpItemTimestampMs: () => 0,
  };
  vm.createContext(context);
  const start = pipelineSource.indexOf('function _rpCardFingerprint(item)');
  const end = pipelineSource.indexOf('function _rpCardFingerprintGate', start);
  vm.runInContext(pipelineSource.slice(start, end), context);

  for (const section of Object.keys(collapsed)) {
    const item = { id: `${section}-card`, queueRowId: `${section}-row`, status: 'running', section };
    const expandedFingerprint = context._rpCardFingerprint(item);
    collapsed[section] = true;
    const collapsedFingerprint = context._rpCardFingerprint(item);
    assert.notEqual(collapsedFingerprint, expandedFingerprint, `${section} collapse should invalidate its card`);
  }
});

test('all active cards route through the canonical keyed section order', () => {
  assert.match(pipelineSource, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
  assert.match(pipelineSource, /OrbitPipelineStore\.selectSectionViewModels/);
  assert.match(pipelineSource, /OrbitPipelineStore\.reconcileKeyedSection/);
  assert.doesNotMatch(pipelineSource, /PhaseInserted/);
});

test('pipeline cards share the compact branch and expose prompt-detail actions only', () => {
  assert.equal((pipelineSource.match(/if \(isCardCollapsed\) \{/g) || []).length, 2);
  assert.match(pipelineSource, /sectionCollapsed \? 'section-collapsed' : 'section-expanded'/);
  assert.doesNotMatch(pipelineSource, /const isExpanded = !isCardCollapsed/);
  assert.match(pipelineSource, /rpPipelineToggleFullPrompt/);
  assert.match(pipelineSource, /View full prompt/);
  assert.match(pipelineSource, /_rpRetrySupersededCompactHtml[\s\S]*id="rp-pl-expand-\$\{item\.id\}"/);
  assert.doesNotMatch(pipelineSource, /_rpPipelineCardCollapseOverrides/);
  assert.doesNotMatch(pipelineSource, /title="Expand card"/);
  assert.doesNotMatch(pipelineSource, /onclick="rpPipelineCollapseAll\(\)"/);
  assert.match(pipelineSource, /_rpPipelineSectionCollapseControlHtml\(section\)/);
  assert.doesNotMatch(pipelineSource, /_rpPipelineExpanded|_savePipelineExpandState|_restorePipelineExpandState/);
});
