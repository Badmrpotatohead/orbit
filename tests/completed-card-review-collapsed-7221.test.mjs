import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

function setup() {
  const dom = new JSDOM('<main id="rp-pipeline-content"></main>', {
    runScripts: 'outside-only', url: 'http://localhost',
  });
  const win = dom.window;
  win.setInterval = win.setTimeout = win.requestAnimationFrame = () => 0;
  win.fetch = async () => ({ ok: true, json: async () => ({}) });
  win.state = { statuses: [] };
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
  // Stray fire-and-forget promise chains from unrelated pipeline subsystems
  // (viewport-transaction bookkeeping, etc.) reference this normalizer; it
  // isn't part of the module set under test here, so stub it out.
  win._rpNormalizeViewportReason = reason => String(reason || '');
  for (const file of ['pipeline-item-contract.js', 'pipeline-action-policy.cjs', 'pipeline-store.js', 'slot-capacity.js', 'pipeline.js']) {
    win.eval(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'));
  }
  win._rpDensityMode = 'advanced';
  // A pending_approval card lazily kicks off a sandbox-session fetch that
  // re-renders the whole pipeline panel on completion — unrelated to this
  // test and undefined outside the full app shell, so no-op it.
  win.rpPipelineRender = () => {};
  return dom;
}

function completedItemWithReview(overrides = {}) {
  return {
    id: 'orbit-7221', queueRowId: 7221, project: 'orbit', promptNumber: 7221,
    description: 'Move acknowledged review details into expanded view',
    status: 'completed', reviewAck: 1, reviewSkipped: 0,
    reviewText: 'Two OPTIONAL findings remain available for reference.',
    content: 'Full prompt text for #7221.',
    time: new Date().toISOString(),
    ...overrides,
  };
}

async function settle() {
  // Loading the full pipeline module set schedules a few fire-and-forget
  // promise chains unrelated to this test (viewport auditing, etc.); flush
  // them against the still-live window before closing it so they don't
  // surface as unhandled rejections after the test has finished.
  await new Promise(resolve => setImmediate(resolve));
}

test('#7221 a completed history card omits the acknowledged review box from its base (collapsed) HTML', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    const html = win._rpCardHtml(completedItemWithReview());
    const card = new dom.window.DOMParser().parseFromString(html, 'text/html');
    const expandContainer = card.querySelector('.rp-pipeline-expand');
    assert.ok(expandContainer, 'expand container must exist on the completed card');

    // Strip the expand container out, then confirm nothing review-related remains
    // in what's left — that's the always-visible, unexpanded base card.
    expandContainer.remove();
    const baseHtml = card.body.innerHTML;
    assert.doesNotMatch(baseHtml, /data-review-acknowledged/, 'acknowledged review box must not render on the unexpanded base card');
    assert.doesNotMatch(baseHtml, /Review acknowledged/, 'acknowledged review copy must not leak onto the base card');
  } finally { await settle(); dom.window.close(); }
});

test('#7221 the same completed card renders its review markup inside the expanded container', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    const html = win._rpCardHtml(completedItemWithReview());
    const card = new dom.window.DOMParser().parseFromString(html, 'text/html');
    const expandContainer = card.querySelector(`#rp-pl-expand-${completedItemWithReview().id}`);
    assert.ok(expandContainer, 'expand container must exist, keyed by item id');
    assert.match(expandContainer.innerHTML, /data-review-acknowledged/, 'the recorded review must be reachable inside the expanded card');
    assert.match(expandContainer.innerHTML, /Two OPTIONAL findings remain available/);
  } finally { await settle(); dom.window.close(); }
});

test('#7221 pending and in-flight cards keep their review banner on the base card, unaffected', async () => {
  const dom = setup();
  try {
    const win = dom.window;
    const pendingItem = {
      id: 'orbit-7221-pending', queueRowId: 7222, project: 'orbit', promptNumber: 7222,
      description: 'Still awaiting operator review', status: 'pending_approval',
      reviewAck: 1, reviewSkipped: 0, reviewText: 'Recorded for a pending prompt.',
      content: 'Full prompt text.', time: new Date().toISOString(),
    };
    const html = win._rpCardHtml(pendingItem);
    assert.match(html, /data-review-acknowledged/, 'pending cards must still show their review banner on the base card');
  } finally { await settle(); dom.window.close(); }
});
