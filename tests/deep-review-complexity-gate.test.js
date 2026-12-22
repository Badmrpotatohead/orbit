// #7292 — Deep Review belongs on Launchpad only.
// These tests exercise the real card-rendering path across density, collapse,
// complexity, Apollo state, and prompt lifecycle.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { installRetainedReviewDock } from './helpers/retained-review-dock.mjs';

function setup() {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', {
    runScripts: 'outside-only', url: 'http://localhost',
  });
  const win = dom.window;
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.fetch = async () => ({ ok: true, json: async () => ({}) });
  win.state = { statuses: [] };
  win._rpPipelineData = [];
  win._pendingApprovals = new Set();
  win._untrackedWarnings = new Map();
  win.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._persistedMsgHtml = () => '';
  win.fmtDate = value => String(value ?? '');
  win.marked = { parse: value => `<p>${String(value ?? '')}</p>` };
  win._dirtyHashes = new Map();
  win._rpNormalizeViewportReason = reason => String(reason || '');
  for (const file of ['pipeline-item-contract.js', 'pipeline-action-policy.cjs', 'pipeline-store.js', 'slot-capacity.js', 'approval-submission.cjs', 'pipeline.js']) {
    win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
  }
  win._rpDensityMode = 'advanced';
  win.rpPipelineRender = () => {};
  return dom;
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
}

function pendingItem(overrides = {}) {
  return {
    id: 'orbit-7274', queueRowId: 7274, project: 'orbit', promptNumber: 7274,
    description: 'Keep Deep Review visible in every card layout',
    status: 'pending_approval', reviewAck: 0, reviewSkipped: 0,
    content: 'Full prompt text for #7274.', time: new Date().toISOString(),
    ...overrides,
  };
}

function cardDom(dom, html) {
  const card = new dom.window.DOMParser().parseFromString(html, 'text/html').body.firstElementChild;
  assert.ok(card, 'the renderer must return a card element');
  return card;
}

// The renderer reads the server-authored section off every item
// (src/modules/pipeline-item-contract.js). These fixtures are built by hand, so
// the section is derived here from the same persisted-status mapping, instead of
// every call site having to repeat it.
const SECTION_BY_STATUS = {
  pending_approval: 'approval', pending_review: 'approval',
  pending: 'launchpad', queued: 'launchpad', retrying: 'launchpad', launching: 'launchpad',
  running: 'running',
  completed: 'history', failed: 'history', superseded: 'history', cancelled: 'history',
};
function sectionForStatus(status) { return SECTION_BY_STATUS[status] || 'approval'; }

function renderCard(win, overrides = {}, layout = {}) {
  const item = { ...pendingItem(), ...overrides };
  const section = item.section || sectionForStatus(item.status);
  item.section = section;
  win._rpDensityMode = layout.density || 'advanced';
  win._rpPipelineSectionCollapsed[section] = layout.collapsed === true;
  if (layout.expanded === true) item._pipelineOverlay = { expanded: true };
  return { item, html: win._rpCardHtml(item) };
}

function assertSingleVisibleDeepReview(dom, html, queueRowId) {
  const card = cardDom(dom, html);
  const buttons = [...card.querySelectorAll(`#rp-deep-review-btn-${queueRowId}`)];
  assert.equal(buttons.length, 1, `exactly one Deep Review control must render for q${queueRowId}`);
  assert.equal(buttons[0].closest('.rp-pipeline-expand'), null, 'Deep Review must remain outside the expandable prompt body');
  assert.equal(buttons[0].closest('.rp-header-actions'), null, 'Deep Review must not be on the top card header row');
  assert.ok(buttons[0].closest('.prompt-review'), 'Deep Review must be part of the review card');
  assert.match(buttons[0].getAttribute('onclick') || '', new RegExp(`rpRunDeepPromptReview\\(${queueRowId}\\)`), 'the action must retain the card queue identity');
  return { card, button: buttons[0] };
}

test('#7292 Deep Review is part of the review card on uncollapsed Launchpad cards and absent from collapsed headers', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    for (const complexity of ['low', 'medium', 'high', 'ludicrous']) {
      for (const reviewState of [
        {},
        { reviewVerdict: 'READY' },
        { reviewVerdict: 'NEEDS_FIX' },
        { reviewVerdict: 'REVIEW_UNAVAILABLE' },
        { reviewAck: 1 },
        { reviewSkipped: 1 },
        { promptReviewMode: 'auto' },
        { promptReviewMode: 'skip' },
      ]) {
        for (const layout of [
          { density: 'basic', collapsed: false },
          { density: 'advanced', collapsed: true },
          { density: 'advanced', collapsed: false, expanded: true },
        ]) {
          const queueRowId = 100 + complexity.length;
          const { html } = renderCard(win, {
            id: `orbit-${complexity}-${layout.density}-${layout.collapsed ? 'collapsed' : 'expanded'}`,
            queueRowId,
            complexity,
            ...reviewState,
          }, layout);
          if (layout.collapsed || layout.density === 'basic') {
            const card = cardDom(dom, html);
            assert.equal(card.querySelectorAll(`#rp-deep-review-btn-${queueRowId}`).length, 0, 'Deep Review must not render on collapsed card top line');
          } else {
            assertSingleVisibleDeepReview(dom, html, queueRowId);
          }
        }
      }
    }
  } finally { await settle(); dom.window.close(); }
});

test('#7292 Deep Review is absent from queued, launching, running, and terminal cards', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    for (const [statusIndex, status] of ['pending', 'launching', 'running', 'completed', 'failed', 'superseded'].entries()) {
      for (const layout of [
        { density: 'basic', collapsed: false },
        { density: 'advanced', collapsed: true },
        { density: 'advanced', collapsed: false, expanded: true },
      ]) {
        const queueRowId = 72920 + statusIndex;
        const { html } = renderCard(win, {
          id: `orbit-7292-${status}-${layout.density}-${layout.collapsed ? 'collapsed' : 'expanded'}`,
          queueRowId,
          promptNumber: queueRowId,
          status,
          complexity: 'high',
          content: `Full prompt text for ${status}.`,
        }, layout);
        const card = cardDom(dom, html);
        assert.equal(card.querySelectorAll(`#rp-deep-review-btn-${queueRowId}`).length, 0, `Deep Review must be absent for ${status}`);
      }
    }
  } finally { await settle(); dom.window.close(); }
});

test('#7292 clicking the Launchpad action opens the docked retained review without starting paid work, then reopens the same session', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    // #7585 — Deep Review opens in the dashboard's right-rail dock instead of a
    // modal, so the harness installs that dock (see the helper for its contract).
    installRetainedReviewDock(win);
    const item = pendingItem({ queueRowId: 7274, promptNumber: 7274 });
    win._rpPipelineData = [item];
    const calls = [];
    let session = null;
    win.fetch = async (url, options = {}) => {
      calls.push({ url, options });
      if (options.method === 'POST') {
        session = { id: 'retained-7274', state: 'awaiting_user_decision', model: 'reviewer-test', authSource: 'byok_api', review: { findings: [] } };
      }
      return { ok: true, json: async () => ({ session, promptStatus: 'pending_approval', readiness: { supported: true } }) };
    };
    win.eval(readFileSync(new URL('../src/modules/retained-review.js', import.meta.url), 'utf8'));

    const { html } = renderCard(win, item);
    const { button } = assertSingleVisibleDeepReview(dom, html, 7274);
    win.event = { stopPropagation() {} };
    await win.eval(button.getAttribute('onclick'));
    const panelRoot = win.document.getElementById('retained-review-root');
    assert.ok(panelRoot, 'the retained review panel must open in the dock');
    assert.equal(panelRoot.closest('#right-panel-grid')?.id, 'right-panel-grid', 'the panel is docked, not modal');
    assert.equal(win.document.querySelectorAll('dialog').length, 0, 'no modal dialog is opened');
    assert.match(win.document.querySelector('[data-review-identity]').textContent, /#7274/);
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 0, 'opening the panel must not start a paid review turn');

    await win.document.querySelector('[data-action="start"]').onclick();
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 1, 'only the explicit Start action may begin the session');
    win.document.querySelector('[data-close]').onclick();
    await win.openRetainedReview(7274);
    assert.equal(win.document.querySelector('[data-action="start"]'), null, 'reopening must reuse the retained session');
    assert.equal(calls.filter(call => call.options.method === 'POST').length, 1, 'reopening must not start a duplicate session');
  } finally { await settle(); dom.window.close(); }
});

test('#7292 acknowledged, skipped, and missing-reviewer Launchpad cards remain reachable without duplicate controls', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    win.state.settings = { deepReview: {} };
    for (const state of [{ reviewAck: 1 }, { reviewSkipped: 1 }, { reviewVerdict: 'REVIEW_UNAVAILABLE' }]) {
      const { html } = renderCard(win, { queueRowId: 72743, ...state }, { density: 'advanced', collapsed: false, expanded: true });
      const { card } = assertSingleVisibleDeepReview(dom, html, 72743);
      assert.equal(card.querySelectorAll('[id^="rp-deep-review-btn-"]').length, 1, 'missing reviewer configuration must not create duplicate controls');
    }
  } finally { await settle(); dom.window.close(); }
});
