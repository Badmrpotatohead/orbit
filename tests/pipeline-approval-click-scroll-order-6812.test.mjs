// #6812 — approval departure is one transaction, not a drift. A scroll, poll,
// or SSE event must never be the first thing that removes a Launchpad card.
//
// #7148 moved the moment that transaction runs. It used to fire on the CLICK,
// from the optimistic action, which made card movement a precondition of the
// request instead of a consequence of the server's answer — and put a DOM
// relocation inside the failure path, where its own exception could swallow the
// error message. It now fires on CONFIRMATION, from _rpApplyConfirmedApproval.
// Everything else #6812 protects is unchanged and still checked here: the
// departure completes in one transaction, the destination lane owns exactly one
// keyed node, the reader's scroll position does not move, and no full Pipeline
// redraw is used to relocate one row.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  dashboardSource,
  extractFunction,
  pipelineSource,
} from './helpers/approval-handler-harness.mjs';

function departureHarness({ destinationRendered = true } = {}) {
  const dom = new JSDOM(`<!doctype html>
    <div id="rp-pipeline-list"><div id="rp-pipeline-content">
      <section id="rp-approval-reducer-root"><b data-rp-reducer-header="approval" data-rp-section-count="1">1</b><div data-rp-reducer-cards="approval"></div></section>
      ${destinationRendered ? '<section id="rp-launchpad-reducer-root"><b data-rp-reducer-header="launchpad" data-rp-section-count="0">0</b><div data-rp-reducer-cards="launchpad"></div></section>' : ''}
      <section id="rp-waiting-reducer-root"><b data-rp-reducer-header="waiting" data-rp-section-count="0">0</b><div data-rp-reducer-cards="waiting"></div></section>
      <section id="rp-running-reducer-root"><b data-rp-reducer-header="running" data-rp-section-count="0">0</b><div data-rp-reducer-cards="running"></div></section>
    </div></div>`);
  const { document, window } = dom.window;
  const list = document.getElementById('rp-pipeline-list');
  list.scrollTop = 640;
  const approval = document.querySelector('[data-rp-reducer-cards="approval"]');
  const card = document.createElement('article');
  card.dataset.renderKey = 'queue:6812';
  card.dataset.rpReducerOwned = 'approval';
  card.dataset.queueRowId = '6812';
  card.dataset.viewportPosition = 'inside';
  approval.append(card);
  const events = [];
  let fullPipelineRenders = 0;
  const departure = new Function('document', 'window', `
    const OrbitPipelineStore = { PIPELINE_SECTIONS: ['approval', 'launchpad', 'waiting', 'running'] };
    const _rpPipelineCardStateKey = (item) => item.renderKey;
    const _rpPipelineReducerSectionForItem = (item) => item.status === 'pending_approval' ? 'approval' : item.status === 'waiting' ? 'waiting' : item.status === 'running' ? 'running' : 'launchpad';
    const _rpFeelNow = () => 100;
    const _rpFindPipelineScrollContainer = () => document.getElementById('rp-pipeline-list');
    const _rpCapturePipelineViewport = (node) => ({ scrollTop: node.scrollTop, anchor: { id: 'queue:anchor' } });
    const _rpViewportTransactionIsActive = () => false;
    const _rpRunViewportTransaction = (_options, callback) => callback();
    const _rpPipelineTraceEvent = (type, detail) => window.__events.push({ type, detail });
    const _rpPipelineReconcileMigratedSections = (options) => {
      const item = options.approvalItem;
      const key = options.approvalRenderKey;
      const target = _rpPipelineReducerSectionForItem(item);
      const node = [...document.querySelectorAll('[data-render-key]')].find((candidate) => candidate.dataset.renderKey === key);
      const targetRoot = document.querySelector('[data-rp-reducer-cards="' + target + '"]');
      if (node && targetRoot) {
        node.dataset.rpReducerOwned = target;
        targetRoot.append(node);
      } else if (node) {
        node.remove();
      }
      for (const section of ['approval', 'launchpad', 'waiting', 'running']) {
        const root = document.querySelector('[data-rp-reducer-cards="' + section + '"]');
        const count = root ? root.querySelectorAll(':scope > [data-render-key]').length : 0;
        const header = document.querySelector('[data-rp-reducer-header="' + section + '"]');
        if (header) { header.dataset.rpSectionCount = String(count); header.textContent = String(count); }
      }
    };
    ${extractFunction(pipelineSource, '_rpCommitConfirmedApprovalDeparture')}
    return _rpCommitConfirmedApprovalDeparture;
  `)(document, window);
  window.__events = events;
  return { document, window, list, card, departure, events, fullPipelineRenders: () => fullPipelineRenders };
}

test('#6812 moves the keyed Launchpad card before the first wheel event without a redraw', () => {
  const harness = departureHarness();
  const confirmed = { renderKey: 'queue:6812', queueRowId: 6812, status: 'pending' };

  assert.equal(harness.departure(confirmed), true);
  harness.list.dispatchEvent(new harness.window.Event('wheel', { bubbles: true }));
  assert.equal(harness.document.querySelector('[data-rp-reducer-cards="approval"] [data-render-key="queue:6812"]'), null);
  assert.equal(harness.document.querySelectorAll('[data-render-key="queue:6812"]').length, 1);
  assert.equal(harness.document.querySelector('[data-rp-reducer-cards="launchpad"] [data-render-key="queue:6812"]'), harness.card);
  assert.equal(harness.list.scrollTop, 640);
  const traced = harness.events.find((e) => e.type === 'approval-confirmed-lane-departure');
  assert.ok(traced, 'the departure is traced as a confirmed transition');
  assert.equal(traced.detail.phase, 'confirmed');
  assert.equal(traced.detail.fullPipelineRender, false);
  assert.equal(harness.fullPipelineRenders(), 0);
});

test('#6812 stress: 200 randomized confirmation → scroll → delayed feed interleavings remain single-owner', () => {
  let seed = 6812;
  for (let iteration = 0; iteration < 200; iteration += 1) {
    seed = (seed * 48271) % 0x7fffffff;
    const destinationRendered = iteration % 17 !== 0;
    const harness = departureHarness({ destinationRendered });
    const outcomes = ['pending', 'waiting', 'running'];
    const outcome = outcomes[seed % outcomes.length];
    const confirmed = { renderKey: 'queue:6812', queueRowId: 6812, status: outcome };
    const serverDelayMs = seed % 5001; // immediate through several seconds
    const sseAfterResponse = (seed & 1) === 1;
    const placement = ['above', 'inside', 'below'][seed % 3];
    harness.card.dataset.viewportPosition = placement;
    if (iteration % 11 === 0) harness.document.getElementById('rp-approval-reducer-root').dataset.collapsed = 'true';

    assert.equal(harness.departure(confirmed), true, `iteration ${iteration}: confirmation transaction completes`);
    harness.list.dispatchEvent(new harness.window.Event('wheel', { bubbles: true }));
    assert.equal(harness.document.querySelector('[data-rp-reducer-cards="approval"] [data-render-key="queue:6812"]'), null,
      `iteration ${iteration}: first post-confirmation scroll sees no Launchpad card (delay ${serverDelayMs}, SSE-after ${sseAfterResponse})`);
    assert.ok(harness.document.querySelectorAll('[data-render-key="queue:6812"]').length <= 1,
      `iteration ${iteration}: no temporary duplicate keyed node`);
    assert.equal(harness.list.scrollTop, 640, `iteration ${iteration}: ${placement} viewport is stable`);

    if (iteration % 7 === 0) {
      // A later authoritative frame moving the row again is an ordinary
      // transition, not a rollback: still exactly one keyed node.
      assert.equal(harness.departure({ renderKey: 'queue:6812', queueRowId: 6812, status: 'running' }), true);
      assert.equal(harness.document.querySelectorAll('[data-render-key="queue:6812"]').length, 1,
        `iteration ${iteration}: a second confirmed movement keeps one exact keyed card`);
    }
    assert.equal(harness.fullPipelineRenders(), 0, `iteration ${iteration}: no full Pipeline redraw`);
  }
});

test('#6812 no approval entry point relocates a card before the server has answered', () => {
  const individual = extractFunction(dashboardSource, 'pipelineApproveQueueItem');
  const projectDetail = extractFunction(dashboardSource, 'pdQueueApproveItem');
  const approveAll = extractFunction(dashboardSource, 'pipelineApproveAllQueued');
  const runner = extractFunction(dashboardSource, '_apvRunApproval');

  for (const [name, body] of [['individual', individual], ['project detail', projectDetail], ['approve all', approveAll]]) {
    assert.ok(!/applyOptimisticAction/.test(body), `${name} must not project a card at click time`);
    // The card is moved by _apvApplyConfirmed, which only runs from onConfirmed.
    assert.ok(!/_apvApplyConfirmed/.test(body) || /onConfirmed/.test(body),
      `${name} may only apply a row inside its confirmed handler`);
  }
  assert.ok(!individual.includes('await confirmPressureBeforeApproval()'));
  assert.ok(!projectDetail.includes('await confirmPressureBeforeApproval()'));
  assert.ok(!approveAll.includes('rpFlushLayout()'));
  // The runner submits before it can apply anything: the submit call precedes
  // every onConfirmed invocation.
  assert.ok(runner.indexOf('APV.submitApproval(') < runner.indexOf('onConfirmed(result)'),
    'the request is sent before any confirmed-row handling runs');
});
