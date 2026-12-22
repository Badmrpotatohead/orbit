import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const pipelineStoreSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(pipelineSource);
  assert.ok(match, `production function ${name} exists`);
  const open = pipelineSource.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < pipelineSource.length && depth > 0) {
    if (pipelineSource[cursor] === '{') depth += 1;
    else if (pipelineSource[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return pipelineSource.slice(match.index, cursor);
}

function createRenderer() {
  const dom = new JSDOM('<!doctype html><body><div id="rp-pipeline-content"></div></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window._rpViewportTransactionRequire = () => {};
  window._rpFeelNow = () => 0;
  window._rpShouldFreezeLayout = () => false;
  window._rpLayoutFlushInProgress = false;
  window._rpPinnedLayoutCards = new Set();
  window._rpIsCardInteractionLocked = (card) => card.contains(window.document.activeElement);
  window._rpComparableHtml = (node) => node?.outerHTML || '';
  window._rpFeelLog = () => {};
  window.eval([
    extractFunction('_rpPipelineNodeKey'),
    extractFunction('_rpPatchRunInTargetSelectOptions'),
    extractFunction('_rpPatchPipelineContent'),
  ].join('\n'));
  return { dom, window, container: window.document.getElementById('rp-pipeline-content') };
}

function cardHtml(optionsHtml, text = 'pending') {
  return `<div class="rp-pipeline-card" data-item-id="42"><span>${text}</span><select id="rp-run-target-42" data-current="live"><option value="live" selected>Live</option><option value="new">+ New Sandbox Session...</option><optgroup label="Nodes">${optionsHtml}</optgroup></select></div>`;
}

// #8194 — In Chromium, replacing the options of an open <select> closes its
// menu. jsdom has no native menu, so the gate here is structural: while the
// select is focused its option nodes must be the SAME objects (never replaced);
// the new list lands only after blur, through one forced render.
test('a focused Run-in select keeps its option nodes; the new list applies after blur (#8194)', () => {
  const { dom, window, container } = createRenderer();
  let forcedRenders = 0;
  window.rpPipelineRender = (opts) => { if (opts?.force) forcedRenders += 1; };
  container.innerHTML = cardHtml('<option disabled>Checking other nodes…</option>');
  const select = container.querySelector('#rp-run-target-42');
  const optionNodesBefore = Array.from(select.querySelectorAll('option'));
  select.focus();

  const result = window._rpPatchPipelineContent(
    container,
    cardHtml('<option value="node:mac-1">Mac-mini</option>', 'loaded'),
    true,
  );

  assert.equal(result.changed, false, 'the locked card remains mounted rather than being replaced');
  assert.equal(container.querySelector('#rp-run-target-42'), select, 'the existing select node is preserved');
  assert.deepEqual(Array.from(select.querySelectorAll('option')), optionNodesBefore, 'option nodes of a focused select are never replaced');
  assert.equal(window.document.activeElement, select, 'focus remains on the existing select');
  assert.equal(forcedRenders, 0, 'nothing re-renders while the select is focused');

  select.blur();
  assert.equal(forcedRenders, 1, 'blur forces exactly one render to apply the deferred list');
  select.focus(); select.blur();
  assert.equal(forcedRenders, 1, 'the deferred blur listener fires once');
  dom.window.close();
});

test('a refetch keeps showing the last loaded node list instead of the placeholder (#8194)', () => {
  const window = { _rpMoveTargetsByRow: new Map() };
  const esc = (v) => String(v);
  const fn = new Function('_rpMoveTargetsByRow', 'esc', `${extractFunction('_rpRunInNodeOptionsHtml')}; return _rpRunInNodeOptionsHtml;`)(window._rpMoveTargetsByRow, esc);
  window._rpMoveTargetsByRow.set(42, { loading: true });
  assert.match(fn({ queueRowId: 42 }), /Checking other nodes/, 'first load shows the placeholder');
  const loaded = { loading: false, relayConnected: true, targets: [{ nodeId: 'mac-1', nodeLabel: 'Mac-mini', eligible: true }], loadedAt: 1 };
  window._rpMoveTargetsByRow.set(42, loaded);
  const loadedHtml = fn({ queueRowId: 42 });
  window._rpMoveTargetsByRow.set(42, { ...loaded, loading: true });
  assert.equal(fn({ queueRowId: 42 }), loadedHtml, 'a refetch renders the identical option list');
});

function reducerCardHtml(optionsHtml, text = 'pending') {
  return `<article class="rp-pipeline-card" data-render-key="queue:42" data-rp-reducer-owned="approval" data-history-fingerprint="same" data-fingerprint="stale"><span>${text}</span><select id="rp-run-target-42" data-current="live"><option value="live" selected>Live</option><option value="new">+ New Sandbox Session...</option><optgroup label="Nodes">${optionsHtml}</optgroup></select></article>`;
}

function createReducerRefreshHarness(focused) {
  const dom = new JSDOM('<!doctype html><body><div id="rp-pipeline-content"><section id="rp-approval-reducer-root" data-rp-reducer-owned="approval"><div data-rp-reducer-cards="approval"></div></section></div></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window._rpDensityMode = 'advanced';
  window._rpMoveTargetsByRow = new Map([[42, { loading: true }]]);
  window._rpPipelineSectionForItem = () => 'approval';
  window._rpPipelineSectionIsCollapsed = () => false;
  window._rpRunInNodeOptionsHtml = () => {
    const state = window._rpMoveTargetsByRow.get(42);
    return state?.loading
      ? '<option disabled>Checking other nodes…</option>'
      : '<option value="node:mac-1">Mac-mini</option>';
  };
  // The real production patch, not a stand-in: the earlier stub replaced options
  // unconditionally and so hid the focused-select menu-closing bug (#8194).
  window.rpPipelineRender = () => {};
  window.eval(extractFunction('_rpPatchRunInTargetSelectOptions'));
  window._rpCardFingerprintGate = (node) => ({
    changed: node.dataset.fingerprint !== (window._rpMoveTargetsByRow.get(42)?.loading ? 'loading' : 'loaded'),
  });
  window._rpPipelineReducerCardNode = () => {
    const node = window.document.createElement('article');
    node.className = 'rp-pipeline-card';
    node.dataset.fingerprint = window._rpMoveTargetsByRow.get(42)?.loading ? 'loading' : 'loaded';
    node.dataset.historyFingerprint = 'same';
    node.innerHTML = `<span>loaded</span><select id="rp-run-target-42"><option value="live" selected>Live</option><optgroup label="Nodes">${window._rpRunInNodeOptionsHtml({ queueRowId: 42 })}</optgroup></select>`;
    return node;
  };
  window._rpPipelinePatchOverlayCard = () => false;
  window._rpPipelinePatchRunningCard = () => false;
  window._rpPipelinePatchHistoryCard = () => false;
  window._rpPipelinePatchCardContent = () => false;
  window._rpIsCardInteractionLocked = (node) => node.contains(window.document.activeElement);
  window._rpPipelineViewportTransactionMarkMutation = () => {};
  window.eval(extractFunction('_rpPipelinePatchReducerCard'));
  window.eval(pipelineStoreSource);

    const cardRoot = window.document.querySelector('[data-rp-reducer-cards="approval"]');
  cardRoot.innerHTML = reducerCardHtml('<option disabled>Checking other nodes…</option>');
  const card = cardRoot.firstElementChild;
  card.dataset.fingerprint = 'loading';
  if (focused) card.querySelector('select').focus();
  return { dom, window, cardRoot, card };
}

for (const focused of [false, true]) {
  test(`reducer-owned approval cards refresh loaded move targets ${focused ? 'while focused' : 'when unfocused'} (#7872)`, () => {
    const { dom, window, cardRoot, card } = createReducerRefreshHarness(focused);
    const select = card.querySelector('select');
    const currentValue = select.value;
    window._rpMoveTargetsByRow.set(42, {
      loading: false,
      relayConnected: true,
      targets: [{ nodeId: 'mac-1', nodeLabel: 'Mac-mini', eligible: true }],
      loadedAt: 2,
    });
  const result = window._rpPipelinePatchReducerCard(card, {
      renderKey: 'queue:42',
      item: { queueRowId: 42 },
      visibleFingerprint: 'same',
      presentation: { section: 'approval' },
    });

    assert.equal(result, true, 'the reducer refresh must use the card patch path');
    assert.strictEqual(cardRoot.firstElementChild, card, 'the reducer card node must be preserved');
    assert.equal(select.value, currentValue, 'the current Run in value must be preserved');
    if (focused) {
      assert.strictEqual(window.document.activeElement, select, 'focus must remain on the existing select');
      assert.ok(select.querySelector('option[disabled]'), 'a focused select keeps its current options (#8194)');
      assert.equal(card.dataset.fingerprint, 'loading', 'a deferred patch leaves the fingerprint stale so blur re-applies it');
    } else {
      assert.equal(select.querySelector('option[value="node:mac-1"]')?.disabled, false, 'the eligible node option must be enabled');
      assert.equal(select.querySelector('option[disabled]'), null, 'the loading placeholder must be removed');
      assert.equal(card.dataset.fingerprint, 'loaded', 'an applied patch records the new fingerprint');
    }
    dom.window.close();
  });
}

test('the keyed reducer reconciler asks adapters about external card UI fingerprints (#7872)', () => {
  assert.match(
    pipelineStoreSource,
    /visibleFingerprintChanged\s*\|\|\s*adapterPatchNeeded/,
    'reducer reconciliation must not rely only on the store visible fingerprint',
  );
  assert.match(
    pipelineSource,
    /needsPatch:\s*\(node, model\) => Boolean\([\s\S]*_rpCardFingerprintGate\(node, model\?\.item\)\.changed/,
    'the pipeline reducer adapter must expose external card fingerprint changes',
  );
});

test('a normal keyed reducer refresh invokes the options-only card patch (#7872)', () => {
  const { dom, window, cardRoot, card } = createReducerRefreshHarness(true);
  try {
    const select = card.querySelector('select');
    const currentValue = select.value;
    window._rpMoveTargetsByRow.set(42, {
      loading: false,
      relayConnected: true,
      targets: [{ nodeId: 'mac-1', nodeLabel: 'Mac-mini', eligible: true }],
      loadedAt: 3,
    });
    card.dataset.renderKey = 'queue:42';
    card.dataset.historyFingerprint = 'same';
    card.dataset.structuralFingerprint = 'same';

    window.OrbitPipelineStore.reconcileKeyedSection(cardRoot, [{
      renderKey: 'queue:42',
      item: { queueRowId: 42 },
      visibleFingerprint: 'same',
      structuralFingerprint: 'same',
    }], {
      needsPatch: (node, model) => Boolean(
        node.querySelector('select[id^="rp-run-target-"]')
          && window._rpCardFingerprintGate(node, model.item).changed,
      ),
      patchNode: (node, model) => window._rpPipelinePatchReducerCard(node, model),
      isInteractionLocked: (node) => node.contains(window.document.activeElement),
    });

    assert.equal(select.value, currentValue, 'the normal reducer refresh preserves the current value');
    assert.ok(select.querySelector('option[disabled]'), 'a focused select is not re-optioned mid-interaction (#8194)');
    assert.equal(window.document.activeElement, select, 'the normal reducer refresh preserves focus');
    select.blur();
    window._rpPipelinePatchReducerCard(card, { renderKey: 'queue:42', item: { queueRowId: 42 }, visibleFingerprint: 'same', presentation: { section: 'approval' } });
    assert.equal(select.querySelector('option[value="node:mac-1"]')?.disabled, false, 'after blur the refresh enables the node');
  } finally {
    dom.window.close();
  }
});
