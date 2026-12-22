// #7585 — Deep Review opens as a docked side panel in the dashboard's right-rail
// dock (the same dock the QA/Apollo panel lives in), gains Copy review, and
// loses the duplicate Reconcile action.
//
// These are headless jsdom tests. The real dock lives in dashboard.html's inline
// script, so the harness below mirrors the parts the review panel depends on:
// membership in _rightPanels, the #retained-review-root mount point that
// panelHtml('review') renders, the keep-alive cache renderRightPanels preserves
// DOM state with, and the mount/unmount hooks the dock calls on the module.
// The dashboard wiring itself is asserted against the real source at the end.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installRetainedReviewDock } from './helpers/retained-review-dock.mjs';

const moduleSource = readFileSync(new URL('../src/modules/retained-review.js', import.meta.url), 'utf8');

const FINDINGS = [
  { id: 'f1', message: 'Missing verification step', evidence: 'Task omits a check', correction: 'Add verification' },
  { id: 'f2', message: 'Ambiguous target file', evidence: 'No path given', correction: 'Name the file' },
];

function decisionSession(overrides = {}) {
  return { id: 'review-42', state: 'awaiting_user_decision', model: 'claude-test', authSource: 'byok_api',
    review: { verdict: 'NEEDS_CHANGES', findings: FINDINGS.map(finding => ({ ...finding })) }, ...overrides };
}

function setup({
  session = null, promptStatus = 'pending_approval', readiness = { supported: true },
  standard = null, onAction = null,
} = {}) {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', { runScripts: 'outside-only', url: 'http://localhost' });
  const win = dom.window;
  const calls = [];
  const copied = [];
  const toasts = [];
  const dialogs = [];
  const state = { session, promptStatus, readiness, standard };

  win.esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  win.showToast = (message, type) => toasts.push({ message, type });
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { copied.push(text); } },
  });
  win.HTMLDialogElement.prototype.showModal = function showModal() { dialogs.push(this); this.open = true; };
  win.fetch = async (url, options = {}) => {
    const call = { url, options, body: options?.body ? JSON.parse(options.body) : null };
    calls.push(call);
    if (options?.method === 'POST') {
      state.session = onAction ? onAction(call.body, state) : state.session;
    }
    return { ok: true, json: async () => ({ session: state.session, standard: state.standard,
      readiness: state.readiness, promptStatus: state.promptStatus }) };
  };

  installRetainedReviewDock(win);
  win.eval(moduleSource);
  return { dom, win, calls, copied, toasts, dialogs, state };
}

function tick() { return new Promise(resolve => setTimeout(resolve, 0)); }

function root(win) { return win.document.getElementById('retained-review-root'); }

function startSession(win) {
  return win.document.querySelector('[data-action="start"]').onclick();
}

test('#7585 the Deep Review panel opens docked inside the right-rail dock, and never as a modal dialog', async () => {
  const harness = setup();
  const { win, dom, dialogs } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    const panelRoot = root(win);
    assert.ok(panelRoot, 'the panel renders into the dock mount point');
    assert.equal(panelRoot.closest('#right-panel-grid')?.id, 'right-panel-grid', 'the panel lives inside the dock grid');
    assert.equal(panelRoot.parentElement.dataset.panel, 'review', 'the dock owns the panel item, the module only fills it');
    assert.deepEqual(win._rightPanels, ['review'], 'the panel is a member of the dock, not a separate overlay');
    assert.equal(win.document.querySelectorAll('dialog').length, 0, 'no dialog element is created');
    assert.equal(win.document.querySelectorAll('[aria-modal="true"]').length, 0, 'nothing claims to be modal');
    assert.equal(dialogs.length, 0, 'showModal is never called');
    assert.equal(panelRoot.getAttribute('aria-label'), 'Deep Review');
    assert.match(win.document.querySelector('[data-review-identity]').textContent, /#42/);
  } finally { dom.window.close(); }
});

// FAILURE CONDITION — the most likely thing to skip: with a review open in any
// state, the rest of the dashboard must stay usable.
test('#7585 FAILURE CONDITION: while a review is open the rest of the dashboard stays usable — no backdrop, no focus trap, other cards still click', async () => {
  let clicks = 0;
  const harness = setup({
    onAction: (body, state) => (body?.action === 'start' ? decisionSession() : state.session),
  });
  const { win, dom, calls, toasts } = harness;
  try {
    win._rpPipelineData = [{ queueRowId: 42, promptNumber: 42, title: 'Docked review', project: 'orbit' }];
    win.toggleRightPanel('pipeline');
    win.renderRightPanels();
    const cardButton = win.document.querySelector('.card-approve[data-card="pipeline"]');
    cardButton.addEventListener('click', () => { clicks++; });
    const outsideButton = win.document.createElement('button');
    outsideButton.id = 'canvas-action';
    outsideButton.textContent = 'Edit another prompt';
    outsideButton.addEventListener('click', () => { clicks++; });
    win.document.body.appendChild(outsideButton);

    await win.openRetainedReview(42);
    await tick();
    await startSession(win);
    const postsBeforeClicks = calls.filter(call => call.options?.method === 'POST').length;

    for (const state of ['reviewing', 'awaiting_user_decision', 'integrating']) {
      harness.state.session = decisionSession({ state });
      await tick();
      await win.eval('(async () => {})()'); // let pending renders settle
      // A control in the dock beside the panel, and a control outside the dock.
      cardButton.click();
      outsideButton.click();
      assert.equal(clicks >= 2, true, `both outside controls must still receive clicks while the review is ${state}`);
      const panelRoot = root(win);
      assert.ok(panelRoot && panelRoot.isConnected, `the panel stays mounted while the review is ${state}`);
      assert.ok(win.document.querySelector('[data-review-content]'), 'the panel body is still rendered');
      // Focus is not held by the panel: an outside control can take it, which is
      // what a modal's top-layer focus trap prevents.
      outsideButton.focus();
      assert.equal(win.document.activeElement, outsideButton, `focus is not trapped in the panel while the review is ${state}`);
      assert.equal(panelRoot.contains(win.document.activeElement), false);
    }
    assert.equal(calls.filter(call => call.options?.method === 'POST').length, postsBeforeClicks,
      'clicking elsewhere sends no review action');

    // Nothing swallows keyboard navigation either: the panel installs no trap.
    const tab = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    win.document.body.dispatchEvent(tab);
    assert.equal(tab.defaultPrevented, false, 'Tab is not intercepted while the panel is open');
    const escape = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    win.document.body.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, false, 'Escape is not intercepted while the panel is open');
  } finally { dom.window.close(); }
});

test('#7585 the panel survives a pipeline re-render and a dock re-render, keeping its state', async () => {
  const harness = setup({ session: decisionSession() });
  const { win, dom } = harness;
  try {
    win._rpPipelineData = [{ queueRowId: 42, promptNumber: 42, title: 'Docked review', project: 'orbit' }];
    win.toggleRightPanel('pipeline');
    win.renderRightPanels();
    await win.openRetainedReview(42);
    await tick();
    const panelRoot = root(win);
    const replyBox = win.document.querySelector('[data-reply-text]');
    replyBox.value = 'I agree with 1, not 2';
    replyBox.dispatchEvent(new win.Event('input'));

    // A pipeline refresh re-renders the feed's cards; another panel opening
    // re-renders the dock itself (detach to cache, re-attach).
    win.document.querySelector('.right-panel-item[data-panel="pipeline"]').innerHTML =
      '<button type="button" class="card-approve" data-card="pipeline">Approve</button>';
    win.toggleRightPanel('cli');
    win.closeRightPanel('cli');

    assert.equal(root(win), panelRoot, 'the dock re-attaches the same panel node');
    assert.ok(panelRoot.isConnected, 'the panel is still in the document');
    assert.match(win.document.body.textContent, /Missing verification step/, 'findings survived the re-render');
    assert.equal(win.document.querySelector('[data-reply-text]').value, 'I agree with 1, not 2',
      'the draft reply survives a card re-render');
    assert.match(win.document.querySelector('[data-review-identity]').textContent, /#42 — Docked review · orbit/);
  } finally { dom.window.close(); }
});

test('#7585 Copy review writes markdown with verdict, evidence, suggestion and the operator checkbox state, and shows a toast', async () => {
  const harness = setup({ session: decisionSession() });
  const { win, dom, copied, toasts } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    const copyButton = win.document.querySelector('[data-copy-review]');
    assert.equal(copyButton.hidden, false, 'findings exist, so Copy review is available');

    const boxes = [...win.document.querySelectorAll('[data-finding-id]')];
    assert.equal(boxes.length, 2);
    const second = boxes.find(box => box.dataset.findingId === 'f2');
    second.checked = false;
    second.dispatchEvent(new win.Event('change'));

    await copyButton.onclick();
    assert.equal(copied.length, 1, 'the markdown reached the clipboard');
    const text = copied[0];
    assert.equal(text, [
      'Deep Review — #42',
      'Verdict: NEEDS_CHANGES',
      '- [x] 1. Missing verification step',
      '  Evidence: Task omits a check',
      '  Suggestion: Add verification',
      '- [ ] 2. Ambiguous target file',
      '  Evidence: No path given',
      '  Suggestion: Name the file',
    ].join('\n'));
    assert.deepEqual(toasts.at(-1), { message: 'Review copied to clipboard', type: 'success' });
  } finally { dom.window.close(); }
});

test('#7585 Copy review is unavailable until findings exist, and a clipboard refusal is reported', async () => {
  const empty = setup({ session: decisionSession({ review: null }) });
  try {
    await empty.win.openRetainedReview(42);
    await tick();
    assert.equal(empty.win.document.querySelector('[data-copy-review]').hidden, true, 'no findings means no copy affordance');
  } finally { empty.dom.window.close(); }

  const harness = setup({ session: decisionSession() });
  const { win, dom, toasts } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    const copyButton = win.document.querySelector('[data-copy-review]');
    assert.equal(copyButton.hidden, false);
    // The host has no async clipboard and refuses the selection fallback.
    Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: undefined });
    win.document.execCommand = () => false;
    await copyButton.onclick();
    assert.match(toasts.at(-1).message, /Copy failed/);
    assert.equal(toasts.at(-1).type, 'error');
    assert.match(win.document.querySelector('[data-copy-status]').textContent, /Copy failed/);
  } finally { dom.window.close(); }
});

test('#7585 no Reconcile control exists in any session state', async () => {
  for (const state of ['reviewing', 'awaiting_user_decision', 'integrating', 'awaiting_prompt_approval', 'format_error', 'closed']) {
    const session = state === 'closed'
      ? decisionSession({ state: 'closed' })
      : decisionSession({ state });
    const harness = setup({ session });
    const { win, dom } = harness;
    try {
      await win.openRetainedReview(42);
      await tick();
      const panelRoot = root(win);
      assert.equal(panelRoot.querySelectorAll('[data-action="reconcile"]').length, 0, `no reconcile action in ${state}`);
      assert.doesNotMatch(panelRoot.textContent, /Reconcile/i, `no Reconcile control in ${state}`);
      assert.equal(win.document.body.textContent.includes('Reconcile with current prompt'), false,
        `the removed button never renders in ${state}`);
    } finally { dom.window.close(); }
  }
});

test('#7585 closing the panel keeps the reviewer session, and reopening from the card reuses it', async () => {
  const harness = setup({
    // The start POST carries an empty body; every later action carries a kind.
    onAction: (body, state) => (body && Object.keys(body).length === 0 ? decisionSession() : state.session),
  });
  const { win, dom, calls } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    await startSession(win);
    const postsAfterStart = calls.filter(call => call.options?.method === 'POST').length;

    win.document.querySelector('[data-close]').onclick();
    await tick();
    assert.equal(root(win), null, 'the panel is closed out of the dock');
    assert.equal(win._rightPanels.includes('review'), false, 'the dock no longer holds the panel');
    assert.equal(calls.filter(call => call.options?.method === 'POST').length, postsAfterStart,
      'closing the panel sends no session action — the reviewer keeps running');

    await win.openRetainedReview(42);
    await tick();
    assert.equal(win.document.querySelector('[data-action="start"]'), null, 'reopening reuses the retained session');
    assert.equal(calls.filter(call => call.options?.method === 'POST').length, postsAfterStart,
      'reopening issues no new POST');
    assert.equal(win.document.querySelectorAll('[data-finding-id]').length, 2, 'findings are back after reopen');
  } finally { dom.window.close(); }
});

test('#7585 the dock can mount the panel with nothing requested, and the panel explains itself instead of rendering blank', async () => {
  const harness = setup();
  const { win, dom } = harness;
  try {
    win.toggleRightPanel('review');
    await tick();
    assert.ok(root(win), 'the dock mount point is filled');
    assert.match(win.document.body.textContent, /choose “Deep Review — new review” on a prompt card/i);
  } finally { dom.window.close(); }
});

test('#7585 the panel shows a loading state and surfaces a fetch failure as an error, not a crash', async () => {
  const harness = setup();
  const { win, dom } = harness;
  try {
    let failNext = false;
    win.fetch = async () => {
      if (failNext) throw new Error('Deep Review is unavailable in this build.');
      return { ok: true, json: async () => ({ session: null, readiness: { supported: true } }) };
    };
    await win.openRetainedReview(42);
    await tick();
    assert.match(win.document.body.textContent, /Start Deep Review/);
    failNext = true;
    await win.document.querySelector('[data-action="start"]').onclick();
    assert.match(win.document.querySelector('[data-review-error]').textContent, /Deep Review is unavailable in this build\./);
  } finally { dom.window.close(); }
});

test('#7585 a missing reviewer offers a direct route to Settings → Reviews, and a settled prompt explains itself', async () => {
  const noReviewer = setup({ readiness: { supported: false, reason: 'Choose a reviewer in Settings → Reviews to run Deep Review.' } });
  try {
    let opened = 0;
    noReviewer.win.openSettingsToReviews = () => { opened++; };
    await noReviewer.win.openRetainedReview(42);
    await tick();
    assert.equal(noReviewer.win.document.querySelector('[data-action="start"]'), null);
    assert.match(noReviewer.win.document.body.textContent, /Choose a reviewer in Settings → Reviews/);
    noReviewer.win.document.querySelector('[data-open-review-settings]').onclick();
    assert.equal(opened, 1, 'the link opens Settings → Reviews rather than describing it');
  } finally { noReviewer.dom.window.close(); }

  const settled = setup({ promptStatus: 'completed' });
  try {
    await settled.win.openRetainedReview(42);
    await tick();
    assert.equal(settled.win.document.querySelector('[data-action="start"]'), null);
    assert.match(settled.win.document.body.textContent, /awaiting approval/i);
    assert.match(settled.win.document.body.textContent, /completed/);
  } finally { settled.dom.window.close(); }
});

test('#7585 selecting individual findings and discussing before applying never applies on reply alone', async () => {
  const harness = setup({
    onAction: (body, state) => {
      if (body && Object.keys(body).length === 0) return decisionSession();
      if (body?.action === 'discuss') return { ...state.session, state: 'awaiting_user_decision' };
      if (body?.action === 'integration') {
        const selected = new Set(body.selectedFindingIds || []);
        const all = state.session.review.findings.map(finding => finding.id);
        return { ...state.session, state: 'awaiting_prompt_approval',
          integration: { baseContentHash: 'hash', integrationNonce: 'nonce',
            finalPrompt: '[Orbit] Prompt #42 — Docked review\ncomplexity: high\n\n## Task\nDo the work.\nAdd verification.',
            integratedFindingIds: all.filter(id => selected.has(id)),
            unresolvedFindingIds: all.filter(id => !selected.has(id)),
            summary: 'Added the requested verification step.' } };
      }
      return state.session;
    },
  });
  const { win, dom, calls, toasts } = harness;
  try {
    win._rpPipelineData = [{ queueRowId: 42, promptNumber: 42, title: 'Docked review', project: 'orbit' }];
    await win.openRetainedReview(42);
    await tick();
    await startSession(win);

    const boxes = [...win.document.querySelectorAll('[data-finding-id]')];
    assert.equal(boxes.length, 2);
    assert.ok(boxes.every(box => box.checked), 'both findings start selected (accept-all default)');
    const second = boxes.find(box => box.dataset.findingId === 'f2');
    second.checked = false;
    second.dispatchEvent(new win.Event('change'));

    const replyBox = win.document.querySelector('[data-reply-text]');
    replyBox.value = 'I agree with 1, not 2';
    replyBox.dispatchEvent(new win.Event('input'));
    await win.document.querySelector('[data-action="reply"]').onclick();

    const discuss = calls.find(call => call.body?.action === 'discuss');
    assert.ok(discuss, 'a discuss action was sent');
    assert.equal(discuss.body.message, 'I agree with 1, not 2');
    assert.deepEqual(discuss.body.selectedFindingIds, ['f1']);
    assert.equal(calls.some(call => call.body?.action === 'integration'), false, 'the reply alone never applies findings');
    assert.match(win.document.body.textContent, /I agree with 1, not 2/, 'the sent reply is visible in the transcript');

    await win.document.querySelector('[data-action="integration"]').onclick();
    const integration = calls.find(call => call.body?.action === 'integration');
    assert.deepEqual(integration.body.selectedFindingIds, ['f1']);
    assert.equal(harness.state.session.state, 'awaiting_prompt_approval');
    assert.equal(win._rightPanels.includes('review'), false, 'successful integration closes only the review panel');
    assert.match(toasts.at(-1).message, /Review the revised prompt, then approve it for launch/);
    assert.equal(calls.some(call => call.url.includes('/approve')), false, 'applying never calls approval');
  } finally { dom.window.close(); }
});

test('keeping the current prompt closes the reviewer and panel while leaving the review unchanged', async () => {
  const harness = setup({ onAction: (body, state) => body?.action === 'keep_findings'
    ? { ...state.session, state: 'closed', disposition: 'keep_findings' }
    : decisionSession() });
  const { win, dom, calls, toasts } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    await startSession(win);
    await win.document.querySelector('[data-action="keep_findings"]').onclick();
    assert.equal(win._rightPanels.includes('review'), false);
    assert.equal(calls.filter(call => call.body?.action === 'integration').length, 0);
    assert.match(toasts.at(-1).message, /current prompt and its Luna review remain active/);
    await win.openRetainedReview(42);
    await tick();
    assert.match(win.document.body.textContent, /No changes were applied/);
  } finally { dom.window.close(); }
});

test('a failed terminal action leaves the review panel open and shows no success receipt', async () => {
  const harness = setup({ session: decisionSession() });
  const { win, dom, toasts } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    const originalFetch = win.fetch;
    win.fetch = (url, options) => options?.method === 'POST'
      ? Promise.resolve({ ok: false, json: async () => ({ error: 'Review action failed.' }) })
      : originalFetch(url, options);
    await win.document.querySelector('[data-action="keep_findings"]').onclick();
    assert.equal(win._rightPanels.includes('review'), true);
    assert.match(win.document.querySelector('[data-review-error]').textContent, /Retry this action/);
    assert.equal(toasts.some(toast => toast.type === 'success'), false);
  } finally { dom.window.close(); }
});

test('three open, review, keep/apply, return, and reload cycles reuse one pending row cleanly', async () => {
  let persistedSession = null;
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const applied = cycle === 2;
    const harness = setup({ session: persistedSession, onAction: (body, state) => {
      if (body && Object.keys(body).length === 0) return decisionSession({ id: `review-${cycle}` });
      if (body?.action === 'keep_findings') return { ...state.session, state: 'closed', disposition: 'keep_findings' };
      if (body?.action === 'integration') return { ...state.session, state: 'awaiting_prompt_approval',
        integration: { finalPrompt: 'Changed prompt', integratedFindingIds: ['f1'], unresolvedFindingIds: ['f2'] } };
      return state.session;
    } });
    const { win, dom, calls, toasts } = harness;
    try {
      win._rpPipelineData = [{ queueRowId: 42, promptNumber: 42, title: 'Repeated review', project: 'orbit' }];
      await win.openRetainedReview(42);
      await tick();
      await startSession(win);
      assert.equal(win.document.querySelectorAll('[data-action="integration"]').length, 1);
      await win.document.querySelector(applied ? '[data-action="integration"]' : '[data-action="keep_findings"]').onclick();
      assert.equal(win._rightPanels.includes('review'), false);
      assert.equal(calls.filter(call => call.body?.action === 'integration').length, applied ? 1 : 0);
      assert.equal(calls.some(call => call.url.includes('/approve')), false);
      assert.match(toasts.at(-1).message, applied ? /approve it for launch/ : /No changes were applied/);
      persistedSession = harness.state.session;
    } finally { dom.window.close(); }
  }
  assert.equal(persistedSession.state, 'awaiting_prompt_approval');
});

test('#7585 the discussion transcript survives closing and reopening the panel', async () => {
  const harness = setup({
    onAction: (body, state) => (body && Object.keys(body).length === 0 ? decisionSession()
      : (body?.action === 'discuss' ? decisionSession() : state.session)),
  });
  const { win, dom, calls } = harness;
  try {
    await win.openRetainedReview(42);
    await tick();
    await startSession(win);
    const replyBox = win.document.querySelector('[data-reply-text]');
    replyBox.value = 'Keep an eye on finding 2';
    replyBox.dispatchEvent(new win.Event('input'));
    await win.document.querySelector('[data-action="reply"]').onclick();
    const postsBeforeClose = calls.filter(call => call.options?.method === 'POST').length;

    win.document.querySelector('[data-close]').onclick();
    await tick();
    await win.openRetainedReview(42);
    await tick();
    assert.equal(calls.filter(call => call.options?.method === 'POST').length, postsBeforeClose,
      'reopening issues no new POST (only a status GET)');
    assert.match(win.document.body.textContent, /Keep an eye on finding 2/, 'the transcript survived close/reopen');
  } finally { dom.window.close(); }
});

// The dock wiring itself is dashboard.html's, so it is asserted against the real
// source: a future edit that drops the mount point, the hooks, or re-introduces a
// modal would otherwise go unnoticed by the headless harness above.
test('#7585 the dashboard wires Deep Review into the existing right-rail dock, and the module owns no dialog', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  // Comments explain what this module replaced; only executable code counts.
  const code = moduleSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(dashboard, /review:\s*\{ label: 'Deep Review'/, 'the dock knows the review panel');
  assert.match(dashboard, /name === 'review'[\s\S]{0,400}id="retained-review-root"|id="retained-review-root"[\s\S]{0,400}name === 'review'/,
    'the dock renders the review mount point');
  assert.match(dashboard, /if \(name === 'review'\)[\s\S]{0,400}window\.retainedReviewMount\?\.\(\)/,
    'opening the panel calls retainedReviewMount');
  assert.match(dashboard, /if \(name === 'review'\) window\.retainedReviewUnmount\?\.\(\)/,
    'closing the panel calls retainedReviewUnmount');
  assert.doesNotMatch(dashboard, /retained-review-dialog/, 'the old modal element is gone from the dashboard');
  assert.doesNotMatch(code, /\.showModal\s*\(/, 'the review module never opens a modal');
  assert.doesNotMatch(code, /aria-modal/, 'the review module never claims modality');
  assert.doesNotMatch(code, /::backdrop/, 'the review module draws no backdrop');
  assert.doesNotMatch(code, /createElement\('dialog'\)/, 'the review module creates no dialog element');
});
