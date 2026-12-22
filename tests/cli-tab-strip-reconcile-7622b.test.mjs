// #7622b — the right-panel CLI tab strip (cliTabs / renderCliTabs) only ever
// re-rendered from local UI events (switch/close/rename/panel-open), so a
// queue row that started or ended while the panel was open left the strip
// stale. These tests exercise the reconcile added to fix that:
// reconcileCliTabsWithLiveSessions(), hooked into the same triggers the
// Pipeline panel already uses (its SSE activity hook and its
// operator-visibility return) — no new timer or poll.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const dashboard = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

function makeDom() {
  const dom = new JSDOM(`<div id="cli-tab-bar"></div>`, { runScripts: 'dangerously' });
  return dom;
}

test('#7622b — reconcileCliTabsWithLiveSessions is wired into the SSE activity hook (no new listener/poll)', () => {
  const hook = sourceBetween('function _rpMarkSsePipelineActivity()', '\n}\n');
  assert.match(hook, /reconcileCliTabsWithLiveSessions/, '_rpMarkSsePipelineActivity must call the CLI tab reconcile');
});

test('#7622b — reconcileCliTabsWithLiveSessions is wired into the operator-visibility return', () => {
  const sub = sourceBetween("window.orbit?.operatorVisibility?.subscribe?.((visible) => {", "\n});");
  assert.match(sub, /reconcileCliTabsWithLiveSessions/, 'operator-visibility subscribe callback must call the CLI tab reconcile on return');
});

test('#7622b — renderCliTabs preserves horizontal scroll position across a no-op reconcile re-render', () => {
  const dom = makeDom();
  const source = sourceBetween('function renderCliTabs()', 'var _cliReconcileDismissedQueueRowIds');
  dom.window.cliTabs = new Map([
    ['tab1', { type: 'terminal', label: 'PowerShell 1' }],
    ['tab2', { type: 'code-session', label: 'CLI 1' }],
  ]);
  dom.window.cliActiveTab = 'tab1';
  dom.window.eval(source);

  dom.window.renderCliTabs();
  const scrollEl = dom.window.document.querySelector('#cli-tab-bar .cli-tabs-scroll');
  assert.ok(scrollEl, 'renderCliTabs must build a .cli-tabs-scroll container');
  scrollEl.scrollLeft = 42;

  // A reconcile re-render with the exact same tab set — nothing visibly
  // changed, but the DOM is still fully replaced. Scroll must survive it.
  dom.window.renderCliTabs();
  const scrollElAfter = dom.window.document.querySelector('#cli-tab-bar .cli-tabs-scroll');
  assert.equal(scrollElAfter.scrollLeft, 42, 'scroll position must be preserved across renderCliTabs re-renders');
});

test('#7622b — renderCliTabs shows an ended session tab as ended instead of dropping it', () => {
  const dom = makeDom();
  const source = sourceBetween('function renderCliTabs()', 'var _cliReconcileDismissedQueueRowIds');
  dom.window.cliTabs = new Map([
    ['tabA', { type: 'code-session', label: 'Log q99', queueRowId: 99, _sessionEnded: true }],
    ['tabB', { type: 'code-session', label: 'Log q100', queueRowId: 100, _sessionEnded: false }],
  ]);
  dom.window.cliActiveTab = 'tabB';
  dom.window.eval(source);
  dom.window.renderCliTabs();

  const endedBtn = dom.window.document.getElementById('cli-tab-btn-tabA');
  const liveBtn = dom.window.document.getElementById('cli-tab-btn-tabB');
  assert.ok(endedBtn, 'the ended tab must still be rendered in the strip');
  assert.match(endedBtn.className, /cli-tab-ended/, 'an ended session tab must carry a visible ended indicator');
  assert.doesNotMatch(liveBtn.className, /cli-tab-ended/, 'a still-live tab must not be marked ended');
});

function evalReconcile(dom) {
  const source = sourceBetween('var _cliReconcileDismissedQueueRowIds', 'function renameCliTab(tabId)');
  dom.window.eval(source);
}

test('#7622b — a queue row that goes live while the panel is open opens a background tab, without touching the active tab', () => {
  const dom = makeDom();
  const createCalls = [];
  const renderCalls = [];
  dom.window.createCodeSessionTab = (opts) => createCalls.push(opts);
  dom.window.renderCliTabs = () => renderCalls.push(1);
  evalReconcile(dom);

  dom.window._rightPanels = ['cli'];
  dom.window.cliActiveTab = 'existing-tab';
  dom.window.cliTabs = new Map([['existing-tab', { type: 'terminal', label: 'PowerShell 1' }]]);
  dom.window._dashState = {
    pipeline: {
      items: new Map([
        [42, { queueRowId: 42, liveSession: true, sessionId: 'sess-42', project: 'orbit', promptNumber: '7622b' }],
      ]),
    },
  };

  dom.window.reconcileCliTabsWithLiveSessions();

  assert.equal(createCalls.length, 1, 'exactly one background tab must be opened for the newly-live queue row');
  // The options object is constructed inside the JSDOM realm, so compare via
  // JSON rather than assert.deepEqual (which rejects cross-realm objects even
  // with identical own enumerable properties).
  assert.equal(JSON.stringify(createCalls[0]), JSON.stringify({
    background: true,
    slugOverride: 'orbit',
    replaySessionId: 'sess-42',
    queueRowId: 42,
    promptNumber: '7622b',
    label: 'Log q42',
  }));
  assert.equal(dom.window.cliActiveTab, 'existing-tab', 'reconcile itself must not change the active tab');
});

test('#7622b — a session that ends is marked ended in place, and a repeat reconcile with no change re-renders nothing', () => {
  const dom = makeDom();
  const renderCalls = [];
  dom.window.createCodeSessionTab = () => { throw new Error('should not open a tab in this test'); };
  dom.window.renderCliTabs = () => renderCalls.push(1);
  evalReconcile(dom);

  const tab = { type: 'code-session', queueRowId: 7, _sessionEnded: false };
  dom.window._rightPanels = ['cli'];
  dom.window.cliTabs = new Map([['tabA', tab]]);
  dom.window._dashState = { pipeline: { items: new Map() } }; // row 7 no longer live

  dom.window.reconcileCliTabsWithLiveSessions();
  assert.equal(tab._sessionEnded, true, 'a tab whose queue row disappeared from live pipeline state must be marked ended');
  assert.equal(renderCalls.length, 1, 'marking a tab ended must trigger exactly one re-render');

  dom.window.reconcileCliTabsWithLiveSessions();
  assert.equal(renderCalls.length, 1, 'a reconcile with no actual change must not re-render again (no flicker)');
});

test('#7622b — reconcile never reopens a tab the operator explicitly closed', () => {
  const dom = makeDom();
  const createCalls = [];
  dom.window.createCodeSessionTab = (opts) => createCalls.push(opts);
  dom.window.renderCliTabs = () => {};
  evalReconcile(dom);

  dom.window._rightPanels = ['cli'];
  dom.window.cliTabs = new Map();
  dom.window._cliReconcileDismissedQueueRowIds.add('42');
  dom.window._dashState = {
    pipeline: {
      items: new Map([
        [42, { queueRowId: 42, liveSession: true, sessionId: 'sess-42', project: 'orbit', promptNumber: '7622b' }],
      ]),
    },
  };

  dom.window.reconcileCliTabsWithLiveSessions();
  assert.equal(createCalls.length, 0, 'a queueRowId the operator dismissed must not be reopened automatically');
});

test('#7622b — reconcile is inert while the CLI panel is not open', () => {
  const dom = makeDom();
  const createCalls = [];
  const renderCalls = [];
  dom.window.createCodeSessionTab = (opts) => createCalls.push(opts);
  dom.window.renderCliTabs = () => renderCalls.push(1);
  evalReconcile(dom);

  dom.window._rightPanels = []; // CLI panel not open
  dom.window.cliTabs = new Map();
  dom.window._dashState = {
    pipeline: {
      items: new Map([
        [42, { queueRowId: 42, liveSession: true, sessionId: 'sess-42', project: 'orbit', promptNumber: '7622b' }],
      ]),
    },
  };

  dom.window.reconcileCliTabsWithLiveSessions();
  assert.equal(createCalls.length, 0);
  assert.equal(renderCalls.length, 0);
});

test('#7622b — closeCliTab records the queue row as dismissed before deleting the tab', () => {
  const closeSource = sourceBetween('function closeCliTab(tabId) {', '\n}\n\n/** Create a Code Session tab');
  assert.match(
    closeSource.slice(0, closeSource.indexOf('cliTabs.delete(tabId)')),
    /_cliReconcileDismissedQueueRowIds\.add\(String\(tab\.queueRowId\)\)/,
    'closeCliTab must record the dismissal before the tab is removed from cliTabs',
  );
});
