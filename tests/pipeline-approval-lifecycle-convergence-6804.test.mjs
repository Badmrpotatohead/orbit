// #6804 — approval must converge from Launchpad to the queued lifecycle lane
// without retaining a second mounted card while the clicked control has focus.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let cursor = open + 1;
  let quote = null;
  let escaped = false;
  while (cursor < source.length && depth > 0) {
    const char = source[cursor++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
  }
  return source.slice(match.index, cursor);
}

function loadStore() {
  const context = vm.createContext({ module: { exports: {} }, exports: {}, globalThis: {}, window: {} });
  context.globalThis.globalThis = context.globalThis;
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  return context.globalThis.OrbitPipelineStore;
}

function approvalFenceHarness() {
  const dom = new JSDOM(`<!doctype html><div data-rp-reducer-owned="approval" data-render-key="queue:11216" data-item-id="11216"><button id="approve-btn-11216">Approve</button><textarea>draft text</textarea></div>`);
  const { document, window } = dom.window;
  const release = new Function('document', 'window', `
    let _rpPointerHeldCardId = '11216';
    const _rpPipelineInteractionRenderHold = { release() {} };
    ${extractFunction(pipelineSource, '_rpReleaseApprovalInteractionFence')}
    return {
      release: _rpReleaseApprovalInteractionFence,
      held: () => _rpPointerHeldCardId,
    };
  `)(document, window);
  return { document, release };
}

test('#6804 focused Approve releases only its action fence before the lane move', () => {
  const { document, release } = approvalFenceHarness();
  const button = document.getElementById('approve-btn-11216');
  const editor = document.querySelector('textarea');
  button.focus();

  assert.equal(release.release({ actionType: 'approve', renderKey: 'queue:11216', queueRowId: 11216 }, button), true);
  assert.notEqual(document.activeElement, button, 'the clicked approval control no longer pins the Launchpad card');
  assert.equal(release.held(), null, 'the action-specific pointer hold is released');

  editor.focus();
  assert.equal(release.release({ actionType: 'approve', renderKey: 'queue:11216', queueRowId: 11216 }, button), false);
  assert.equal(document.activeElement, editor, 'an editor is never blurred by approval cleanup');
});

test('#7275 holds the approval interaction fence through the confirmed viewport transition', () => {
  const events = [];
  const applyConfirmed = new Function('events', `
    const _rpPipelineData = [{ queueRowId: 7275, renderKey: 'queue:7275', status: 'pending_approval' }];
    const state = { pipelineData: [] };
    const OrbitPipelineStore = { normalizeItem: (item) => ({ ...item, renderKey: item.renderKey || 'queue:' + item.queueRowId }) };
    const _rpFindPipelineItemByQueueRowId = () => _rpPipelineData[0];
    const _rpDeepClone = (item) => ({ ...item });
    const _rpPipelineDispatch = () => { events.push('dispatch'); return true; };
    const _rpLatchConfirmedApproval = () => { events.push('latch'); return true; };
    const _rpReanchorFrozenPlacementForConfirmedApproval = () => { events.push('reanchor'); return true; };
    const _rpPipelineCardStateKey = (item) => item.renderKey;
    const _rpCommitConfirmedApprovalDeparture = () => { events.push('commit'); return true; };
    const _rpReleaseApprovalInteractionFence = () => { events.push('release'); return true; };
    const _rpInvalidatePipelineQueueFeedCache = () => { events.push('invalidate'); };
    ${extractFunction(pipelineSource, '_rpApplyConfirmedApproval')}
    return _rpApplyConfirmedApproval;
  `)(events);

  assert.equal(applyConfirmed(7275, { status: 'pending' }, { approvalControl: {} }), true);
  assert.ok(events.indexOf('commit') < events.indexOf('release'), 'the interaction hold survives the confirmed departure transaction');
  assert.ok(events.indexOf('release') < events.indexOf('invalidate'), 'release happens after the targeted transition, before ordinary follow-up work');
});

test('#6804 randomized approval-to-launch transitions retain exactly one keyed node without redraw or scroll loss', () => {
  const store = loadStore();
  const dom = new JSDOM('<!doctype html><div id="approval"></div><div id="launchpad"></div><div id="waiting"></div><div id="running"></div>');
  const { document } = dom.window;
  const roots = Object.fromEntries(['approval', 'launchpad', 'waiting', 'running'].map((section) => [section, document.getElementById(section)]));
  roots.launchpad.scrollTop = 640;
  const renderKey = 'queue:11216';
  let created = 0;
  const card = document.createElement('article');
  card.dataset.renderKey = renderKey;
  card.dataset.queueRowId = '11216';
  card.dataset.rpReducerOwned = 'approval';
  card.dataset.historyFingerprint = 'boot';
  card.dataset.structuralFingerprint = 'stable';
  card.innerHTML = '<button id="approve-btn-11216">Approve</button><textarea>protected selection</textarea>';
  roots.approval.append(card);
  const originalNode = card;
  const adapterFor = (section) => ({
    createNode(model) {
      created += 1;
      const next = document.createElement('article');
      next.dataset.renderKey = model.renderKey;
      next.dataset.queueRowId = '11216';
      next.dataset.rpReducerOwned = section;
      return next;
    },
    findNode(key) {
      return [...document.querySelectorAll('[data-render-key]')].find((node) => node.dataset.renderKey === key) || null;
    },
    relocateNode(node, model) {
      node.dataset.rpReducerOwned = section;
      node.dataset.queueRowId = '11216';
      node.textContent = model.item.status;
      return true;
    },
    patchNode(node, model) { node.textContent = model.item.status; return true; },
    isInteractionLocked() { return false; },
  });
  const statuses = [
    ['pending', 'launchpad'], ['launching', 'launchpad'], ['waiting', 'waiting'], ['retrying', 'launchpad'],
    ['pending', 'launchpad'], ['running', 'running'], ['launching', 'launchpad'], ['pending', 'launchpad'],
  ];
  let seed = 11216;
  for (let iteration = 0; iteration < 240; iteration += 1) {
    seed = (seed * 48271) % 0x7fffffff;
    const [status, section] = statuses[seed % statuses.length];
    const model = { renderKey, item: { status }, visibleFingerprint: `${status}:${iteration}`, structuralFingerprint: 'stable' };
    store.reconcileKeyedSection(roots[section], [model], adapterFor(section));
    for (const [otherSection, rootElement] of Object.entries(roots)) {
      if (otherSection !== section) store.reconcileKeyedSection(rootElement, [], adapterFor(otherSection));
    }
    const mounted = [...document.querySelectorAll(`[data-render-key="${renderKey}"]`)];
    assert.equal(mounted.length, 1, `iteration ${iteration}: one mounted card`);
    assert.equal(mounted[0], originalNode, `iteration ${iteration}: stable node identity`);
    assert.equal(mounted[0].parentElement, roots[section], `iteration ${iteration}: canonical section ownership`);
    assert.equal(roots.launchpad.scrollTop, 640, `iteration ${iteration}: no scroll jump`);
    assert.ok(document.querySelectorAll('[data-render-key]').length <= 25, `iteration ${iteration}: mounted-card cap remains bounded`);
  }
  assert.equal(created, 0, 'a single-row lifecycle transition never redraws the Pipeline');
});

test('#6804 duplicate recovery keeps the protected node, moves it to canonical ownership, and disposes the stale twin', () => {
  const dom = new JSDOM('<!doctype html><div data-rp-reducer-cards="approval" id="approval"></div><div data-rp-reducer-cards="launchpad" id="launchpad"></div>');
  const { document, window } = dom.window;
  const approval = document.getElementById('approval');
  const launchpad = document.getElementById('launchpad');
  const protectedNode = document.createElement('article');
  protectedNode.dataset.renderKey = 'queue:11216';
  protectedNode.dataset.queueRowId = '11216';
  protectedNode.dataset.rpReducerOwned = 'approval';
  protectedNode.innerHTML = '<textarea>unsaved editor</textarea>';
  const staleNode = protectedNode.cloneNode(true);
  approval.append(protectedNode);
  launchpad.append(staleNode);
  protectedNode.querySelector('textarea').focus();
  const repairs = new Function('document', 'window', `
    const _rpPipelinePendingLaneMovements = new Map([['queue:11216', { from: 'approval', to: 'launchpad' }]]);
    const _rpPipelineRelocateReducerCard = (node, model, section) => { node.dataset.rpReducerOwned = section; return true; };
    const _rpPipelineDisposeMountedNode = (node) => { node.dataset.disposed = 'true'; };
    const _rpViewportTransactionMarkMutation = () => {};
    const _rpPipelineDuplicateIncident = (detail) => detail;
    ${extractFunction(pipelineSource, '_rpPipelineConsolidateDuplicateOwnership')}
    return _rpPipelineConsolidateDuplicateOwnership;
  `)(document, window);

  assert.equal(repairs('launchpad', launchpad, [{ renderKey: 'queue:11216', item: { queueRowId: 11216 } }], { reason: 'test' }), 1);
  const mounted = [...document.querySelectorAll('[data-render-key="queue:11216"]')];
  assert.deepEqual(mounted, [protectedNode]);
  assert.equal(protectedNode.parentElement, launchpad);
  assert.equal(protectedNode.dataset.rpReducerOwned, 'launchpad');
  assert.equal(document.activeElement, protectedNode.querySelector('textarea'), 'the editor stays focused on the retained node');
});

test('#6804 duplicate ownership is recorder-visible and the global invariant covers queue-row IDs', () => {
  assert.match(pipelineSource, /function _rpPipelineConsolidateDuplicateOwnership/);
  assert.match(pipelineSource, /actualByQueueRowId/);
  assert.match(pipelineSource, /data-rp-section-count/);
  assert.match(pipelineSource, /recordIncident\?\.\('pipeline-card-duplicate'/);
  assert.match(pipelineSource, /pendingLaneMovement/);
  assert.match(pipelineSource, /interactionFence/);
});
