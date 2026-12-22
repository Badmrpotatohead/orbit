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

test('Queue/History Card Timing and Duration Requirements', async (t) => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost' });
  const win = dom.window;
  Object.defineProperty(win, 'localStorage', {
    value: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    writable: true,
    configurable: true
  });
  global.localStorage = win.localStorage;
  global.window = win;
  global.document = win.document;

  // Stubs for functions called inside pipeline.js
  win.esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  win.escJsAttr = win.esc;
  win._helpIcon = () => '';
  win._rpParseDateValue = (v) => v ? new Date(v) : null;
  win._safeFormatDate = (v) => v;
  win._elapsedColorClass = (s) => 'green';
  win._rpApplyPromptContentCache = () => {};
  win._latestCompletedCardIdsByProject = new Map();
  win._rpPromptNumberIsValid = () => true;
  win._rpDependsOnTokens = () => [];
  win._rpDependsOnEditButton = () => '';
  win._rpPipelineDisplayDescription = (item) => item.description || '';
  win._rpCompletedPromptVisible = new Set();
  win._pendingApprovals = new Set();
  win.orbitDependencyBlockInfo = () => ({});
  win._rpCompletionLedgerBadgeHtml = () => '';
  win.rpComplexityBadgeHtml = () => '';
  win.qaResultBadgeHtml = () => '';
  win.rpSandboxRunTargetHtml = () => '';
  win.rpSandboxPostExecHtml = () => '';
  win._rpTechnicalErrorDetailsHtml = () => '';
  win._persistedMsgHtml = () => '';
  win._rpPromptNumberIsQueueFallback = () => false;

  // Pre-define globals expected by pipeline.js variables
  win.eval('var state = { statuses: [] };');
  win.eval('var _helpIcon = window._helpIcon;');
  win.eval('var _rpPipelineExpanded = null;');
  win.eval('var _latestCompletedCardIdsByProject = new Map();');
  win.eval('var _rpCompletedPromptVisible = new Set();');
  win.eval('var _pendingApprovals = new Set();');
  win.eval('var _rpReconcileInFlight = new Set();');
  win.eval('var _localNodeName = "";');
  win.eval('var _rpDensityRaw = "standard";');
  win.eval('var _rpPatternsDismissed = {};');
  win.eval('var _untrackedWarnings = new Map();');
  win.eval('var esc = window.esc;');
  win.eval('var escJsAttr = window.escJsAttr;');
  win.eval('var _rpParseDateValue = window._rpParseDateValue;');
  win.eval('var _safeFormatDate = window._safeFormatDate;');
  win.eval('var _elapsedColorClass = window._elapsedColorClass;');
  win.eval('var _rpApplyPromptContentCache = window._rpApplyPromptContentCache;');
  win.eval('var _rpPromptNumberIsValid = window._rpPromptNumberIsValid;');
  win.eval('var _rpDependsOnTokens = window._rpDependsOnTokens;');
  win.eval('var _rpDependsOnEditButton = window._rpDependsOnEditButton;');
  win.eval('var _rpPipelineDisplayDescription = window._rpPipelineDisplayDescription;');
  win.eval('var orbitDependencyBlockInfo = window.orbitDependencyBlockInfo;');
  win.eval('var _rpCompletionLedgerBadgeHtml = window._rpCompletionLedgerBadgeHtml;');
  win.eval('var rpComplexityBadgeHtml = window.rpComplexityBadgeHtml;');
  win.eval('var qaResultBadgeHtml = window.qaResultBadgeHtml;');
  win.eval('var rpSandboxRunTargetHtml = window.rpSandboxRunTargetHtml;');
  win.eval('var rpSandboxPostExecHtml = window.rpSandboxPostExecHtml;');
  win.eval('var _rpTechnicalErrorDetailsHtml = window._rpTechnicalErrorDetailsHtml;');
  win.eval('var _persistedMsgHtml = window._persistedMsgHtml;');
  win.eval('var _rpPromptNumberIsQueueFallback = window._rpPromptNumberIsQueueFallback;');
  win.eval('var fmtDate = (v) => v;');

  // Eval pipeline.js inside window context
  win.eval(`
    ${pipelineSrc}
  `);

  const { rpPipelineCardHtml } = win;

  // Test pending row uses created_at
  await t.test('pending row uses created_at', () => {
    const item = {
      id: 'item1',
      status: 'pending',
      time: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // 5m ago
      createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    };
    const html = rpPipelineCardHtml(item);
    assert.ok(html.includes('queued 5m ago'), `Should show queued time: ${html}`);
  });

  // Test running row uses started_at
  await t.test('running row uses started_at', () => {
    const item = {
      id: 'item2',
      status: 'running',
      startedAt: new Date(Date.now() - 10 * 1000).toISOString(), // 10s ago
      createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1h ago
    };
    const html = rpPipelineCardHtml(item);
    assert.ok(html.includes('running 10s') || html.includes('running 11s'), `Should show running time: ${html}`);
  });

  // Test running row with old created_at and fresh started_at shows fresh runtime
  await t.test('running row with old created_at and fresh started_at shows fresh runtime', () => {
    const item = {
      id: 'item3',
      status: 'running',
      startedAt: new Date(Date.now() - 5 * 1000).toISOString(), // 5s ago
      createdAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(), // 30m ago
    };
    const html = rpPipelineCardHtml(item);
    assert.ok(html.includes('running 5s') || html.includes('running 6s'), `Should show running time: ${html}`);
  });

  // Test running row without started_at does not show created_at as runtime
  await t.test('running row without started_at does not show created_at as runtime', () => {
    const item = {
      id: 'item4',
      status: 'running',
      createdAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(), // 30m ago
    };
    const html = rpPipelineCardHtml(item);
    assert.ok(!html.includes('30m'), 'Should not show created_at age as runtime');
    assert.ok(html.includes('starting...'), `Should show starting...: ${html}`);
  });

  await t.test('paused row is not rendered as running work', () => {
    const item = {
      id: 'item-paused',
      project: 'orbit',
      projectName: 'Orbit',
      queueRowId: 4754,
      promptNumber: 4754,
      status: 'paused',
      description: 'Paused Claude prompt',
      error: 'Claude Code is logged out — run /login to restore the runner.',
      startedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    };
    const html = rpPipelineCardHtml(item);

    assert.ok(html.includes('rp-paused'), `Paused card should have its own class: ${html}`);
    assert.ok(html.includes('rp-badge-paused'), `Paused card should have its own badge: ${html}`);
    assert.ok(html.includes('Paused - waiting on Claude sign-in'), `Paused card should use plain sign-in copy: ${html}`);
    assert.ok(!html.includes('rp-running'), `Paused card must not use running card class: ${html}`);
    assert.ok(!html.includes('progress_activity'), `Paused card must not show a running spinner: ${html}`);
    assert.ok(!html.includes('rp-elapsed-live'), `Paused card must not show a live elapsed timer: ${html}`);
    assert.ok(!html.includes('auth recovery'), `Paused card must not expose internal auth-recovery terms: ${html}`);
    assert.ok(!html.includes('/login'), `Paused card must not expose CLI login instructions: ${html}`);
  });

  // Test completed row still shows sensible final timing
  await t.test('completed row still shows sensible final timing', () => {
    // case 1: using elapsed duration
    const itemWithElapsed = {
      id: 'item5',
      status: 'completed',
      elapsed: 45, // 45 seconds
    };
    const html1 = rpPipelineCardHtml(itemWithElapsed);
    assert.ok(html1.includes('45s'), `Should show 45s: ${html1}`);

    // case 2: using completed/created delta when elapsed is missing
    const itemWithDelta = {
      id: 'item6',
      status: 'completed',
      createdAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(), // 2m ago
      completedAt: new Date(Date.now() - 1 * 60 * 1000).toISOString(), // 1m ago
    };
    const html2 = rpPipelineCardHtml(itemWithDelta);
    assert.ok(html2.includes('1m 0s'), `Should show 1m 0s delta: ${html2}`);
  });
  delete global.localStorage;
  delete global.window;
  delete global.document;
});
