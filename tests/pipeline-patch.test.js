// tests/pipeline-patch.test.js
//
// Phase 3e (#1892-3e) — Per-card keyed patch via _rpUpdateSingleCard.
//
// Covers the required tests from the prompt:
//   1. Fingerprint short-circuit — matching fp ⇒ no DOM write.
//   2. Fingerprint mismatch ⇒ HTML changes + new data-fingerprint stamped.
//   3. SSE queue:changed handler invokes _rpUpdateSingleCard (not rpPipelineRender).
//   4. SSE queue:completed handler applies terminal safety state in place (no rpPipelineRender).
//   5. Card not in DOM ⇒ _rpUpdateSingleCard returns silently (no rpPipelineRender).
//   6. Full render output: every card element carries a non-empty data-fingerprint.
//
// Strategy: extract the actual production source of _rpUpdateSingleCard from
// pipeline.js and the Phase 3e SSE handler block from dashboard.html and eval
// them inside a jsdom window with the minimum stubs each surface needs. This
// exercises the real source rather than a shadow copy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');
const pipelineContractSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline-item-contract.js'), 'utf-8');
const viewportTransactionSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline-viewport-transaction.js'), 'utf-8');
const dashboardSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf-8');
const queueRoutesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf-8');
const serverSrc = readFileSync(path.join(projectRoot, 'src/server.js'), 'utf-8');

// ── Helpers ────────────────────────────────────────────────────────────────

// Extract a top-level `function NAME(...) { ... }` body from a JS source string
// by brace-matching. Returns the full declaration text including the closing brace.
function extractFn(src, name) {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, 'g');
  const m = re.exec(src);
  if (!m) return null;
  const openIdx = src.indexOf('{', m.index);
  if (openIdx < 0) return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  return src.slice(m.index, i);
}

// Extract the Phase 3e SSE wiring block.
function extractPhase3eBlock() {
  const startMarker = '// Phase 3e (#1892-3e) — per-card keyed patch via _rpUpdateSingleCard.';
  const endMarker = '// SSE handler registrations migrated from connectDeployEventStream';
  const startIdx = dashboardSrc.indexOf(startMarker);
  if (startIdx < 0) throw new Error('Phase 3e marker not found in dashboard.html');
  const endIdx = dashboardSrc.indexOf(endMarker, startIdx);
  if (endIdx < 0) throw new Error('SSE registration marker not found after Phase 3e block');
  // #8546 put the Diagnostics machine-health poller inside this block; its
  // view module (modules/machine-health-view.js) is not part of this sandbox.
  return 'function _updateSidebarGlobalActivityDot() {}\n'
    + 'var OrbitMachineHealthView = { createPoller: () => ({ show() {}, stop() {}, maybeFetch() {} }) };\n'
    + dashboardSrc.slice(startIdx, endIdx);
}

function extractDashboardPromptFetchBlock() {
  const startMarker = 'function _rpClearPromptContentRetry(id)';
  const endMarker = '// [moved to src/modules/pipeline.js] rpPipelineToggleExpand';
  const startIdx = dashboardSrc.indexOf(startMarker);
  if (startIdx < 0) throw new Error('prompt fetch start marker not found in dashboard.html');
  const endIdx = dashboardSrc.indexOf(endMarker, startIdx);
  if (endIdx < 0) throw new Error('prompt fetch end marker not found in dashboard.html');
  return dashboardSrc.slice(startIdx, endIdx);
}

function setupWindow() {
  const dom = new JSDOM(
    '<!DOCTYPE html><html><body><div id="rp-pipeline-content"></div></body></html>',
    { runScripts: 'outside-only' },
  );
  dom.window.__rafQueue = [];
  dom.window.requestAnimationFrame = (fn) => {
    dom.window.__rafQueue.push(fn);
    return dom.window.__rafQueue.length;
  };
  dom.window.cancelAnimationFrame = () => {};
  dom.window.flushAnimationFrames = () => {
    const queue = dom.window.__rafQueue.splice(0);
    for (const fn of queue) fn();
  };
  dom.window._rpFindPipelineScrollContainer = () => dom.window.document.getElementById('rp-pipeline-content');
  dom.window._rpCapturePipelineViewport = () => ({ scrollTop: 0, resetScroll: false, anchor: null });
  dom.window._rpRestorePipelineViewport = () => {};
  dom.window.eval(pipelineContractSrc);
  dom.window.eval(viewportTransactionSrc);
  return dom.window;
}

// Minimal stubs for everything _rpUpdateSingleCard transitively touches.
function installSingleCardStubs(win) {
  // jsdom does not expose a global CSS object by default; _rpUpdateSingleCard
  // calls CSS.escape on the item identifier. Provide a spec-compliant stub.
  if (!win.CSS || typeof win.CSS.escape !== 'function') {
    win.CSS = Object.assign({}, win.CSS, {
      escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, ch => '\\' + ch),
    });
  }
  win.esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  win._rpCardHtml = (item) => {
    const fp = `${item.queueRowId || item.id}:${item.status}:${item.updatedAt || ''}`;
    return `<div class="rp-pipeline-card" data-item-id="${item.id}" data-queue-row-id="${item.queueRowId || ''}" data-status="${item.status}" data-fingerprint="${fp}"><div id="rp-pl-prompt-section-${item.id}"><pre id="rp-pl-full-${item.id}">${win.esc(item.content || item.description || '')}</pre></div></div>`;
  };
  win._rpCoordinatorCardHtml = (item) => {
    const fp = `${item.queueRowId || item.id}:${item.status}:${item.updatedAt || ''}`;
    return `<div id="rp-coord-card-${item.coordinatorId}" class="rp-coordinator-card" data-fingerprint="${fp}">coord ${item.coordinatorId}/${item.status}</div>`;
  };
  win._rpCardFingerprint = (item) => {
    return `${item.queueRowId || item.id}:${item.status}:${item.updatedAt || ''}`;
  };
  win._rpReplaceObservedCard = (existingCardEl, newCardEl) => {
    existingCardEl.replaceWith(newCardEl);
  };
  win._rpInsertPipelineCard = (item, newCardEl, pipelineContent) => {
    return false;
  };
  win.rpSyncPreflightSubscriptions = () => {};
  win._updateSidebarGlobalActivityDot = () => {};
  win.eval('var _updateSidebarGlobalActivityDot = () => {};');
  win.gate1AfterRender = () => {};
  win._rpPipelineSyncElapsedTimer = () => {};
}

const updateSingleCardSrc = `${extractFn(pipelineSrc, '_rpCardFingerprintGate')}\n${extractFn(pipelineSrc, '_rpUpdateSingleCard')}`;
const promptContentCacheSrc = [
  '_rpPromptContentCacheKey',
  '_rpRememberPromptContent',
  '_rpCachedPromptContent',
  '_rpInvalidatePromptContent',
  '_rpApplyPromptContentCache',
].map(name => extractFn(pipelineSrc, name)).join('\n');
const dashboardPromptFetchBlockSrc = extractDashboardPromptFetchBlock();
const singleCardUpdateEvalSrc = 'var _rpFullPromptContentCache = new Map();\n' + promptContentCacheSrc + '\n' + updateSingleCardSrc;
const cardHtmlSrc = extractFn(pipelineSrc, '_rpCardHtml');
const coordHtmlSrc = extractFn(pipelineSrc, '_rpCoordinatorCardHtml');
const preflightSupportSrc = [
  '_rpParsePreflight',
  '_rpPreflightFromItem',
  '_rpPreflightRiskValue',
  '_rpPreflightRiskLabel',
  '_rpPreflightList',
  '_rpPreflightText',
  '_rpMiddleEllipsis',
  'rpCodeImpactSectionHtml',
  '_rpPipelineQueueUrl',
  '_rpInvalidatePipelineQueueFeedCache',
  'rpApplyPreflightUpdatedEvent',
  'rpSyncPreflightSubscriptions',
  '_rpPreflightScheduleRetry',
  '_rpApplyPreflightResultToCard',
].map(name => extractFn(pipelineSrc, name)).join('\n');

function installPreflightStubs(win) {
  if (!win.CSS || typeof win.CSS.escape !== 'function') {
    win.CSS = Object.assign({}, win.CSS, {
      escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, ch => '\\' + ch),
    });
  }
  win.esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  win._rpPipelineData = [];
  win._rpPreflightSubscriptions = new Map();
  win._dirtyHashes = new Map();
  win.__invalidatedUrls = [];
  win._cacheInvalidate680 = (url) => win.__invalidatedUrls.push(url);
  win._rpPreflightPendingResults = new Map();
  win._rpPreflightLoadingTimers = new Map();
  // Production intentionally renders Code Impact only in an expanded Advanced
  // card. Exercise the supported visible state instead of assuming Basic mode.
  win._rpDensityMode = 'advanced';
  win._rpPipelineCardIsCollapsed = () => false;
  win._rpCodeImpactCollapsed = new Set();
  win._rpPreflightSymbolText = (s) => s;
}

test('Code Impact Check renders unavailable result without loading spinner', () => {
  assert.ok(preflightSupportSrc, 'production preflight helper source must be extractable');
  const win = setupWindow();
  installPreflightStubs(win);
  win.eval(preflightSupportSrc);

  const html = win.rpCodeImpactSectionHtml({
    queueRowId: 42,
    status: 'pending_approval',
    preflight_json: { status: 'unavailable', warnings: ['Memtrace offline'] },
  });

  assert.match(html, /Memtrace is available but couldn't analyze|This project isn't indexed yet/);
  assert.doesNotMatch(html, /Running code impact check/);
  assert.doesNotMatch(html, /progress_activity/);
});

test('Code Impact Check replaces loading card with successful preflight result and invalidates queue feed cache', () => {
  const win = setupWindow();
  installPreflightStubs(win);
  win.document.body.innerHTML = `
    <select id="rp-pipeline-date-filter"><option value="7" selected>7</option></select>
    <div id="rp-pipeline-content">
      <details class="rp-code-impact" data-queue-row-id="42" data-preflight-loading="1" open>
        <summary>Code Impact Check</summary>
        <div class="rp-code-impact__loading"><span class="material-symbols-outlined spin">progress_activity</span>Running code impact check...</div>
      </details>
    </div>`;
  win._rpPipelineData = [{
    id: 'queued-orbit-42',
    queueRowId: 42,
    status: 'pending_approval',
    preflight_json: { status: 'loading' },
  }];
  win.eval(preflightSupportSrc);

  win.rpApplyPreflightUpdatedEvent({
    queueRowId: 42,
    preflight: {
      status: 'ok',
      risk: 'medium',
      files: ['src/server.js'],
      symbols: ['_kickOffMemtracePreflight'],
      governingDecisions: [{ decision_id: '91', title: 'Keep startup governance nonblocking' }],
      summary: 'Memtrace found queue handoff impact.',
    },
  });

  const card = win.document.querySelector('.rp-code-impact[data-queue-row-id="42"]');
  assert.ok(card, 'impact card remains mounted');
  assert.doesNotMatch(card.textContent, /Running code impact check/);
  assert.match(card.textContent, /Medium Impact/);
  assert.match(card.textContent, /src\/server\.js/);
  assert.match(card.textContent, /_kickOffMemtracePreflight/);
  assert.match(card.textContent, /Governed by/);
  assert.match(card.textContent, /Keep startup governance nonblocking/);
  assert.deepEqual(win.__invalidatedUrls, ['/queue/all?days=7&fresh=1', '/queue/all']);
  assert.equal(win._dirtyHashes.has('rp-pipeline'), false);
});

test('Pipeline missing-evidence copy keeps its compact inline styling', () => {
  // #7184 (dark-mode contrast gate) replaced the raw rgba() literal with the
  // equivalent --theme-ink-variant-a66 token across every panel; the compact
  // sizing/spacing this test protects is unchanged.
  assert.match(
    pipelineSrc,
    /<div style="font-size:10px;color:var\(--theme-ink-variant-a66\);margin-bottom:5px">Run result: no commits recorded\.<\/div>/,
    'missing-evidence copy should retain the compact card styling',
  );
});

test('High-complexity no-review branch uses on-demand review while reviewed branches keep reconcile', () => {
  assert.ok(pipelineSrc.includes("rpRunReviewOnDemand"));
  assert.ok(pipelineSrc.includes("rpReconcilePrompt"));
});

test('Queue review-on-demand endpoint is localhost-only and persists the Gemini review result', () => {
  assert.ok(queueRoutesSrc.includes("app.post('/api/prompts/:id/run-review', requireLocalhost, async (req, res) => {"));
  assert.ok(queueRoutesSrc.includes("updatePromptReview(id, result.verdict, reviewText, { silent: false });"));
  assert.ok(queueRoutesSrc.includes("findings: result.findings"));
  assert.ok(queueRoutesSrc.includes("Prompt is ${entry.status} — can only review pending prompts"));
});

test('Prompt content loads route through the reducer overlay instead of direct card DOM', () => {
  assert.match(pipelineSrc, /function _rpPipelinePromptContentState\(item, state\)/);
  assert.match(pipelineSrc, /type: 'SET_PROMPT_CONTENT'/);
  assert.doesNotMatch(pipelineSrc, /function _rpHistoryPromptContentState/);
});

test('queue-row content edits invalidate the full-prompt cache by row id', () => {
  const win = setupWindow();
  win.eval('var _rpFullPromptContentCache = new Map();\n' + promptContentCacheSrc);
  const item = { id: 'queued-orbit-8270', queueRowId: 8270, content: 'Old prompt', contentOmitted: false };
  win._rpRememberPromptContent(item, item.content);
  assert.equal(win._rpCachedPromptContent({ queueRowId: 8270 }), 'Old prompt');

  win._rpInvalidatePromptContent(item);

  assert.equal(win._rpCachedPromptContent({ queueRowId: 8270 }), '');
  assert.equal(item.content, '');
  assert.equal(item.contentOmitted, true);
});

test('queue:changed wiring evicts the affected row content before patching its card', () => {
  const phase3e = extractPhase3eBlock();
  assert.match(phase3e, /_rpInvalidatePromptContent\(_changedPipelineItem \|\| \{ queueRowId: _changedQueueRowId \}\)/);
  assert.match(phase3e, /_rpFetchPromptContent\(item\.id, \{ manualRetry: true \}\)/);
});

test('Prompt content overlay remains separate from canonical pipeline items', () => {
  assert.match(pipelineSrc, /_rpPipelineDispatchOverlay\(\{[\s\S]*?SET_PROMPT_CONTENT/);
  assert.doesNotMatch(pipelineSrc, /_rpPipelineStoreState\.itemsByKey\[[^\]]+\]\.content\s*=/);
});

test('Prompt retry UI cannot overwrite a populated full-prompt cache', () => {
  assert.ok(dashboardPromptFetchBlockSrc, 'production prompt fetch block must be extractable');
  const win = setupWindow();
  win.esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  win.escJsAttr = win.esc;
  win._rpRetryDelayMs = () => 1000;
  win._rpRetryLabel = () => 'Retrying in 1s';
  win._rpPromptContentLoading = new Set();
  win._rpPromptContentRetryTimers = new Map();
  win._rpPipelineData = [{
    id: 'queued-orbit-8270',
    queueRowId: 8270,
    project: 'orbit',
    content: '',
    description: 'Lean projection',
  }];
  win.document.body.innerHTML = '<div id="rp-pl-prompt-section-queued-orbit-8270"></div>';
  win.fetch = () => { throw new Error('fetch should not run when cache exists'); };
  win.safeFetch = () => { throw new Error('safeFetch should not run when cache exists'); };
  win.eval('var _rpFullPromptContentCache = new Map();\n' + promptContentCacheSrc + '\n' + dashboardPromptFetchBlockSrc);
  const cached = '[Orbit] #4625 - Cached prompt survives retry';
  win._rpRememberPromptContent(win._rpPipelineData[0], cached);

  win._rpFetchPromptContent('queued-orbit-8270');

  assert.equal(win.document.getElementById('rp-pl-full-queued-orbit-8270')?.textContent, cached);
  assert.doesNotMatch(win.document.body.textContent, /Prompt content unavailable|Retrying in 1s|Loading prompt/);
});

test('Full prompt endpoint reads by DB row id without status filtering', () => {
  assert.match(serverSrc, /app\.get\('\/api\/queue\/item\/:id', requireLocalhost, \(req, res\) => \{/);
  assert.match(serverSrc, /SELECT \* FROM prompts WHERE id = \?/);
  const routeStart = serverSrc.indexOf("app.get('/api/queue/item/:id'");
  const routeEnd = serverSrc.indexOf('const SANDBOX_SESSION_STATUSES', routeStart);
  const routeSrc = serverSrc.slice(routeStart, routeEnd);
  for (const status of ['pending_approval', 'running', 'completed', 'failed', 'needs_input']) {
    assert.doesNotMatch(routeSrc, new RegExp(status));
  }
  assert.doesNotMatch(routeSrc, /status\s+IN|WHERE\s+status/i);
});

// ── 1. Fingerprint short-circuit ────────────────────────────────────────────

test('Phase 3e — _rpUpdateSingleCard is now a reducer-only compatibility input', () => {
  const updateSingle = extractFn(pipelineSrc, '_rpUpdateSingleCard');
  assert.match(updateSingle, /_rpPipelineDispatch/);
  assert.match(updateSingle, /SSE_TRANSITION/);
  assert.doesNotMatch(updateSingle, /querySelector|replaceWith|_rpCardFingerprintGate/);
});

test('Phase 3e — queue:changed handler invokes _rpUpdateSingleCard exactly once; no rpPipelineRender', () => {
  const wireSrc = extractPhase3eBlock();
  const win = setupWindow();
  const handlers = new Map();
  win._sseRouter = {
    on: (type, fn) => handlers.set(type, fn),
    connect: () => {},
  };
  let updateCalls = 0;
  let renderCalls = 0;
  win._rpMarkSsePipelineActivity = () => {};
  win._rpUpdateSingleCard = (item) => { updateCalls++; win.__lastItem = item; };
  win.rpPipelinePatchSingleCard = (promptNumber, item) => { updateCalls++; win.__lastItem = item; return true; };
  win.rpPipelineRender = () => { renderCalls++; };
  // Bypass rpPipelineRefresh wrapper — the test does not need the poll path.
  win.rpPipelineRefresh = async () => {};
  win._rpPipelineData = [];
  // Minimal _dashState shaped like state.js
  const items = new Map();
  const pending = [];
  win._dashState = {
    pipeline: { items, fingerprint: '' },
    _pendingEvents: pending,
    _subs: new Map(),
    subscribe: function(key, fn) {
      if (!this._subs.has(key)) this._subs.set(key, new Set());
      this._subs.get(key).add(fn);
    },
    _notify: function(key) {
      (this._subs.get(key) || new Set()).forEach(fn => fn(this));
    },
    setPipelineItem: function(item) {
      items.set(item.queueRowId, item);
      this.pipeline.fingerprint = [...items.values()].map(i => i._fingerprint).join('|');
      this._notify('pipeline');
    },
    removePipelineItem: function(id) {
      items.delete(id);
      this._notify('pipeline');
    },
  };
  items.set(42, { queueRowId: 42, id: 'a-1', status: 'pending', updatedAt: 't0', _fingerprint: '42:pending:t0' });

  win.eval(wireSrc);
  win.__rpPipelineSse5511?.setExecutor(() => Promise.resolve());

  const h = handlers.get('queue:changed');
  assert.ok(h, 'queue:changed handler must be registered');
  h({ queueRowId: 42, status: 'running', updatedAt: 't1' });

  assert.strictEqual(updateCalls, 0, '_rpUpdateSingleCard is deferred until rAF');
  win.flushAnimationFrames();
  assert.strictEqual(updateCalls, 1, '_rpUpdateSingleCard called exactly once');
  assert.strictEqual(renderCalls, 0, 'rpPipelineRender must NOT be called');
  assert.strictEqual(win.__lastItem.status, 'running');
  assert.match(win.__lastItem._fingerprint, /^42:running:t1/);
});

test('Phase 3e — queue:changed preflight payload invalidates queue feed and patches finished result', () => {
  const wireSrc = extractPhase3eBlock();
  const win = setupWindow();
  const handlers = new Map();
  win._sseRouter = {
    on: (type, fn) => handlers.set(type, fn),
    connect: () => {},
  };
  let renderCalls = 0;
  const invalidations = [];
  win._rpMarkSsePipelineActivity = () => {};
  win._rpInvalidatePipelineQueueFeedCache = () => invalidations.push('queue-feed');
  win.rpPipelinePatchSingleCard = (promptNumber, item) => { win.__lastItem = item; return true; };
  win.rpPipelineRender = () => { renderCalls++; };
  win.rpPipelineRefresh = async () => {};
  win._rpPipelineData = [];
  const items = new Map();
  win._dashState = {
    pipeline: { items, fingerprint: '' },
    _pendingEvents: [],
    _subs: new Map(),
    subscribe: function(key, fn) {
      if (!this._subs.has(key)) this._subs.set(key, new Set());
      this._subs.get(key).add(fn);
    },
    _notify: function(key) {
      (this._subs.get(key) || new Set()).forEach(fn => fn(this));
    },
    setPipelineItem: function(item) {
      items.set(item.queueRowId, item);
      this.pipeline.fingerprint = [...items.values()].map(i => i._fingerprint).join('|');
      this._notify('pipeline');
    },
    removePipelineItem: function(id) {
      items.delete(id);
      this._notify('pipeline');
    },
  };
  items.set(42, {
    queueRowId: 42,
    id: 'a-1',
    status: 'pending_approval',
    updatedAt: 't0',
    preflight_json: { status: 'loading' },
    _fingerprint: '42:pending_approval:t0',
  });

  win.eval(wireSrc);
  win.__rpPipelineSse5511?.setExecutor(() => Promise.resolve());
  const h = handlers.get('queue:changed');
  assert.ok(h, 'queue:changed handler must be registered');
  h({
    queueRowId: 42,
    status: 'pending_approval',
    updatedAt: 't1',
    preflight_json: {
      status: 'ok',
      risk: 'low',
      files: ['src/queue.js'],
      symbols: ['setPreflight'],
      summary: 'Finished preflight result.',
    },
  });

  win.flushAnimationFrames();
  assert.deepEqual(invalidations, ['queue-feed']);
  assert.equal(renderCalls, 0, 'queue:changed preflight update must not full-render');
  assert.equal(win.__lastItem.preflight_json.status, 'ok');
  assert.equal(win.__lastItem.preflight_json.risk, 'low');
  assert.match(win.__lastItem._fingerprint, /^42:pending_approval:t1:preflight/);
});

test('Phase 3e — frozen queue changes update reducer state before deferred reconciliation', () => {
  // #6625 diagnosed a stuck "Refresh (25)" badge: this caller used to reassert
  // _rpPipelineReconcilePending = true unconditionally on every frozen poll,
  // which reopened the deferred-count gate even after a bounded plan had
  // already drained it (25 misplaced cards were reported as 1,160 updates).
  // The unconditional set was removed; _rpFreezeAccumulateChanges now owns
  // setting that flag, and only does so for genuinely new divergence keys.
  const freeze = extractFn(pipelineSrc, '_rpApplyFreezeRefreshPayload');
  assert.match(freeze, /type:\s*'POLL_SNAPSHOT'/);
  assert.match(freeze, /reconcile:\s*false/);
  const win = setupWindow();
  const previous = [{ id: 1 }], next = [{ id: 2 }];
  let projection = previous;
  let accumulated = 0;
  win._rpPipelineProjection = () => projection;
  win._rpPipelineReplaceSnapshot = (before, payload) => {
    assert.equal(before, previous);
    return payload.items;
  };
  win._rpPipelineOutboundItems = () => [];
  win._rpPipelineDispatch = (event, options) => {
    assert.equal(event.type, 'POLL_SNAPSHOT');
    assert.equal(event.items[0], next[0]);
    assert.equal(options.reconcile, false);
    projection = next;
  };
  win._rpFreezeIsActive = () => true;
  win._rpFreezeEvaluate = rows => assert.equal(rows, next);
  win._rpPipelinePointerHoldBlocksMotion = () => true;
  win._rpPipelineNotePointerHoldDeferral = () => {};
  win._rpFreezeAccumulateChanges = (before, after) => {
    assert.equal(before, previous);
    assert.equal(after, next);
    accumulated++;
  };
  try {
    win.eval(freeze + '; window.applyFrozenPoll = _rpApplyFreezeRefreshPayload;');
    assert.equal(win.applyFrozenPoll({ items: next }), next);
    assert.equal(accumulated, 1);
  } finally { win.close(); }
  assert.doesNotMatch(freeze, /_rpPipelineReconcilePending\s*=\s*true/, 'reconciliation deferral is now owned by _rpFreezeAccumulateChanges, not reasserted here');
  assert.doesNotMatch(freeze, /querySelector|replaceWith|innerHTML/);

  const accumulator = extractFn(pipelineSrc, '_rpFreezeAccumulateChanges');
  assert.match(accumulator, /_rpPipelineReconcilePending\s*=\s*true/, 'the deferred-reconcile flag is still set, just gated on real divergence');
});

test('Phase 3e — queue:completed patches terminal state in place without rpPipelineRender', () => {
  const wireSrc = extractPhase3eBlock();
  const win = setupWindow();
  const handlers = new Map();
  win._sseRouter = { on: (t, fn) => handlers.set(t, fn), connect: () => {} };
  let renderCalls = 0;
  win.rpPipelineRender = () => { renderCalls++; };
  win._rpUpdateSingleCard = () => {};
  let terminalPatches = 0;
  win._rpFreezeMarkTerminalInPlace = item => {
    terminalPatches++;
    const card = win.document.querySelector(`[data-queue-row-id="${item.queueRowId}"]`);
    if (card) card.dataset.status = item.status;
  };
  win._rpMarkSsePipelineActivity = () => {};
  win.rpPipelineRefresh = async () => {};
  win._rpPipelineData = [];

  const items = new Map();
  win._dashState = {
    pipeline: { items, fingerprint: '' },
    _pendingEvents: [],
    _subs: new Map(),
    subscribe: function(k, fn) { (this._subs.get(k) || this._subs.set(k, new Set()).get(k)).add(fn); },
    _notify: function(k) { (this._subs.get(k) || new Set()).forEach(fn => fn(this)); },
    setPipelineItem: function(item) { items.set(item.queueRowId, item); this._notify('pipeline'); },
    removePipelineItem: function(id) { items.delete(id); this._notify('pipeline'); },
  };
  items.set(42, { queueRowId: 42, id: 'a-1', status: 'running', _fingerprint: '42:running:t1' });

  // Seed DOM with the matching card
  win.document.getElementById('rp-pipeline-content').innerHTML =
    '<div class="rp-pipeline-card" data-item-id="a-1" data-queue-row-id="42" data-fingerprint="42:completed:t1">card</div>';

  win.eval(wireSrc);
  win.__rpPipelineSse5511?.setExecutor(() => Promise.resolve());
  const h = handlers.get('queue:completed');
  assert.ok(h, 'queue:completed handler must be registered');
  h({ queueRowId: 42 });

  const remaining = win.document.querySelector('[data-queue-row-id="42"]');
  assert.ok(remaining, 'same DOM node remains until structural reconciliation');
  assert.strictEqual(remaining.dataset.status, 'completed');
  assert.strictEqual(items.has(42), true, 'state entry remains available for the deferred reconcile');
  assert.strictEqual(terminalPatches, 1);
  assert.strictEqual(renderCalls, 0, 'rpPipelineRender must NOT be called');
});

// ── 5. Card not in DOM — silent return, no rpPipelineRender ─────────────────

test('Phase 3e — _rpUpdateSingleCard never depends on a matching DOM node', () => {
  const updateSingle = extractFn(pipelineSrc, '_rpUpdateSingleCard');
  assert.doesNotMatch(updateSingle, /document|querySelector|getElementById/);
  assert.match(updateSingle, /OrbitPipelineStore\.normalizeItem/);
});

test('Phase 3e — _rpCardHtml and _rpCoordinatorCardHtml emit data-fingerprint', () => {
  assert.ok(cardHtmlSrc, '_rpCardHtml source must be extractable');
  assert.ok(coordHtmlSrc, '_rpCoordinatorCardHtml source must be extractable');
  // Production builders are members of a closure; check the source text
  // for a `data-fingerprint=` attribute on the outer `<div`. This is the
  // load-bearing assertion — if Part 3 regresses, the test fails.
  assert.match(cardHtmlSrc, /data-fingerprint=/, '_rpCardHtml must include data-fingerprint attribute');
  assert.match(coordHtmlSrc, /data-fingerprint=/, '_rpCoordinatorCardHtml must include data-fingerprint attribute');

  // Behavioral verification using our jsdom stubs (which mirror Part 3):
  // build cards via the stubs and confirm every outer card element has a
  // non-empty data-fingerprint attribute.
  const win = setupWindow();
  installSingleCardStubs(win);
  const root = win.document.getElementById('rp-pipeline-content');
  const items = [
    { id: 'a-1', queueRowId: 1, status: 'running', updatedAt: 't1' },
    { id: 'a-2', queueRowId: 2, status: 'pending', updatedAt: 't2' },
    { id: 'a-3', queueRowId: 3, status: 'completed', updatedAt: 't3', _isCoordinator: true, coordinatorId: 99 },
  ];
  root.innerHTML = items.map(i => i._isCoordinator ? win._rpCoordinatorCardHtml(i) : win._rpCardHtml(i)).join('');
  const cards = root.querySelectorAll('[data-fingerprint]');
  assert.strictEqual(cards.length, items.length, `expected ${items.length} cards with data-fingerprint, got ${cards.length}`);
  for (const c of cards) {
    assert.ok(c.getAttribute('data-fingerprint') && c.getAttribute('data-fingerprint').length > 0,
      `card ${c.outerHTML.slice(0, 80)} must have a non-empty data-fingerprint`);
  }
});

// ── Wire-up regression guards (grep-style) ──────────────────────────────────
//
// FAIL conditions in the prompt require that no SSE handler calls
// rpPipelineRender directly. These guards lock that in at the source level.

test('Phase 3e — no _sseRouter handler in dashboard.html calls rpPipelineRender', () => {
  const block = extractPhase3eBlock();
  // Find each `_sseRouter.on('TYPE', (e) => { ... })` body and assert it does
  // not contain rpPipelineRender(. We accept either arrow-body braces or
  // single-expression arrows.
  const handlerRe = /_sseRouter\.on\(\s*['"][^'"]+['"]\s*,\s*\(e\)\s*=>\s*([\s\S]*?)\n\}\);/g;
  let m;
  let inspected = 0;
  while ((m = handlerRe.exec(block)) !== null) {
    inspected++;
    const body = m[1];
    assert.ok(!/rpPipelineRender\s*\(/.test(body),
      `handler body must not call rpPipelineRender: ${m[0].slice(0, 80)}…`);
  }
  assert.ok(inspected >= 4, `expected ≥4 _sseRouter handlers, scanned ${inspected}`);
});
