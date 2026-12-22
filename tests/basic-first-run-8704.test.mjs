import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { calc } from '@csstools/css-calc';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
function load(name, context) {
  const start = html.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name);
  if (name === 'renderImageStudioView') {
    return vm.runInNewContext('(async ' + html.slice(start, html.indexOf('function retryImageStudioMode', start)) + ')', context);
  }
  const prefix = html.slice(start - 6, start) === 'async ' ? 'async ' : '';
  return vm.runInNewContext('(' + prefix + html.slice(start, html.indexOf('\n}', start) + 2) + ')', context);
}

test('Basic titlebar offers three workspaces and Needs You appears with work', () => {
  const markup = html.slice(html.indexOf('<div class="coord-mode-switcher"'), html.indexOf('<!-- Center notification'));
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style><body data-ui-mode="basic">' + markup + '<button id="needs-you-nav"></button>');
  const { document } = dom.window;
  const visible = el => dom.window.getComputedStyle(el).display !== 'none';
  assert.deepEqual([...document.querySelectorAll('.coord-mode-btn')].filter(visible).map(el => el.id), ['coord-mode-btn-mc','coord-mode-btn-sessions','coord-mode-btn-image-studio']);
  const needs = document.querySelector('#needs-you-nav');
  assert.equal(visible(needs), false);
  needs.setAttribute('data-has-items', 'true');
  assert.equal(visible(needs), true);
});

test('Studio explains generation, credits and sign-in to an anonymous Basic user', async () => {
  const frame = { style: {} }, status = { style: {} };
  const render = load('renderImageStudioView', { _workspaceNativeViewRefusal: () => false, _getUiMode: () => 'basic', _sivantsAccount: null, document: { getElementById: id => id.endsWith('frame') ? frame : status } });
  await render();
  assert.match(status.innerHTML, /images/i);
  assert.match(status.innerHTML, /credits/i);
  assert.match(status.innerHTML, />Sign in</);
  assert.equal(frame.style.display, 'none');
});

test('new Basic projects start on Queue and Advanced retains Completions', () => {
  function open(mode, selected) {
    const tab = { project: 'qubic', pdTab: selected };
    const context = {
      _pdDefaultProjectTab: load('_pdDefaultProjectTab', { _getUiMode: () => mode }),
      state: { statuses: [] },
      PD_TAB_TYPES: ['queue', 'completions', 'files'].map(type => ({ type, label: type })),
      PD_DEFAULT_TAB_TYPES: new Set(['queue', 'completions', 'files']),
      _pdNormalizeGitDeployTabOrder: order => order,
      _pdNormalizeLegacyGitDeploySelection: id => id,
      _pdProjectHasBuildsCapability: () => false, _pdProjectHasDiary: () => false,
      _pdRemovedPreviewTabType: () => false, _pdInstanceTypeFromId: id => id.split('_')[0],
      _pdTabTypeVisibleInCurrentMode: () => true, saveLayoutDebounced() {},
    };
    load('ensurePdTabs', context)(tab);
    return tab.pdTab;
  }
  assert.equal(open('basic'), 'queue_1');
  assert.equal(open('basic', 'files_1'), 'files_1');
  assert.equal(open('advanced'), 'completions_1');
});

test('empty Basic completions give one plain explanation', () => {
  const render = load('renderPdCompletionsHTML', { _getUiMode: () => 'basic' });
  assert.match(render([], '', 'qubic'), /Finished work will appear here, checked against git\./);
});

test('Credits explains included, purchased and anonymous balances', () => {
  const summary = load('_creditsBalanceCopy', {});
  assert.match(summary(0, { granted: 100, remaining: 70, resets_at: '2027-01-01' }), /Included with Pro: 70 of 100 left, resets/);
  assert.match(summary(0, null), /Purchased: 0 \(never expire\)/);
  assert.doesNotMatch(summary(0, null), /Included with Pro/);
  assert.doesNotMatch(summary(null, null), /Purchased:/);
  assert.match(summary(null, null), /Studio images, voice and other AI generation/);
  assert.match(summary(null, null), /Get more/);
});

test('Basic summary, Studio and Credits render dashboard cards and actions', async () => {
  const studio = { style: {} };
  await load('renderImageStudioView', {
    _workspaceNativeViewRefusal: () => false, _getUiMode: () => 'basic', _sivantsAccount: null,
    document: { getElementById: id => id.endsWith('frame') ? { style: {} } : studio },
  })();
  const mission = html.match(/<section id="basic-mission-summary"[\s\S]*?<\/section>/)[0];
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style>'
    + mission + studio.innerHTML + load('_creditsBalanceCopy', {})(null, null));
  try {
    const cards = [...dom.window.document.querySelectorAll('.credits-card.basic-info-card')];
    assert.deepEqual(cards.map(card => card.querySelector('h2').textContent), ['Mission Control', 'Sivants Studio', 'Credits']);
    for (const card of cards) {
      const style = dom.window.getComputedStyle(card);
      assert.match(style.fontFamily, /Geist/);
      assert.match(style.padding, /16px/);
    }
    assert.equal(cards[1].querySelector('button.is-mode-btn').textContent, 'Sign in');
    assert.equal(cards[2].querySelector('a.is-mode-btn').textContent, 'Get more');
  } finally { dom.window.close(); }
});

test('Basic queue titles omit routing fields in both raw and flattened headers', () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const source = pipeline.match(/function _rpPipelineDisplayDescription\([^\n]*\) \{[\s\S]+?\n\}/)[0];
  const title = vm.runInNewContext('(' + source + ')', { _getUiMode: () => 'basic' });
  for (const sep of ['\n', ' ']) {
    assert.equal(title({ description: ['[Qubic] Prompt #1 — Restyle the board', 'complexity: low', 'audit: false'].join(sep) }), 'Restyle the board');
  }
});

test('compact Basic sidebar collapses Tools by default and respects manual expansion', () => {
  let saved = null, collapsed;
  const compact = { matches: true, addEventListener() {} };
  const init = load('initSidebarToolsCollapse', {
    localStorage: { getItem: () => saved }, window: { matchMedia: () => compact },
    _getUiMode: () => 'basic', _applySidebarToolsCollapsed: value => { collapsed = value; }
  });
  init();
  assert.equal(collapsed, true);
  saved = '0';
  init();
  assert.equal(collapsed, false);
  assert.match(css, /#left-sidebar-panel > nav \{ min-height: 9rem/);
});

test('approval guide clears titlebar and the open queue reserves space for Mission Control', () => {
  const guide = readFileSync(new URL('../src/modules/first-run-dashboard.js', import.meta.url), 'utf8');
  assert.match(guide, /first-run-next-docked\{[^}]*top:calc\(var\(--titlebar-height/);
  assert.match(css, /#right-panel-overlay:has\(\[data-panel="pipeline"\]\) \{[^}]*max-width: var\(--basic-queue-width\)/);
  assert.match(css, /#first-run-mission-stack:has\(> \.first-run-next-in-mission\) \{[^}]*flex-direction: column/);
  assert.match(css, /#first-run-mission-stack:has\(> \.first-run-next-in-mission\) \{[^}]*max-width: calc\(100% - var\(--basic-queue-width/);
  assert.match(css, /#first-run-mission-stack[^\n]+ > #basic-mission-summary:not\(\[hidden\]\) \{[^}]*position: static/);
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style>'
    + '<body data-ui-mode="basic"><main class="canvas-zone"><div id="first-run-mission-stack">'
    + '<section id="basic-mission-summary">Mission Control</section><section id="first-run-mission-next-step" class="first-run-next-in-mission">Task queued</section></div></main>');
  try {
    const { document } = dom.window;
    const summary = document.getElementById('basic-mission-summary');
    const card = document.getElementById('first-run-mission-next-step');
    for (const theme of ['light', 'dark']) {
      document.documentElement.dataset.theme = theme;
      assert.equal(summary.nextElementSibling, card);
      assert.equal(visible(dom.window, summary), true);
    }
    document.querySelector('.canvas-zone').appendChild(card);
    assert.equal(visible(dom.window, summary), false);
  } finally { dom.window.close(); }
});

function visible(window, element) {
  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    if (window.getComputedStyle(ancestor).display === 'none') return false;
  }
  return true;
}

test('guided approval fits between the sidebar and the drawer without covering either', () => {
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style>'
    + '<body data-ui-mode="basic"><main class="canvas-zone" style="width: 240px">'
    + '<div id="first-run-mission-stack"><section id="basic-mission-summary"><h2>Mission Control</h2></section>'
    + '<section class="first-run-next-in-mission"><div class="first-run-next-copy">Task queued</div></section></div></main>'
    + '<aside id="right-panel-overlay" class="open"><div data-panel="pipeline"><button>Approve</button></div></aside>');
  try {
    const { document } = dom.window;
    const stack = document.getElementById('first-run-mission-stack');
    const summary = stack.firstElementChild;
    const guide = stack.lastElementChild;
    const rules = [...document.styleSheets[0].cssRules];
    const desktop = rules.find(rule => rule.conditionText === '(min-width: 769px)');
    assert.ok(desktop, 'desktop guided approval rules exist');
    const stylesFor = (element, property) => [...desktop.cssRules]
      .find(rule => rule.style.getPropertyValue(property) && [...document.querySelectorAll(rule.selectorText)].includes(element))?.style;
    const dock = stylesFor(stack, 'position');
    assert.equal(dock?.position, 'fixed');
    assert.equal(dock.width, 'auto');
    assert.equal(dock.getPropertyValue('min-width'), '320px');
    assert.equal(stylesFor(summary.querySelector('h2'), 'white-space')?.getPropertyValue('white-space'), 'nowrap');
    assert.equal(stylesFor(guide.firstElementChild, 'flex-basis')?.getPropertyValue('flex-basis'), '100%');
    // The drawer-open summary rule caps max-width at "100% minus the queue",
    // which is near zero inside the 320 px stack; the stack rule must lift it.
    const summaryDock = stylesFor(summary, 'max-width');
    assert.equal(summaryDock?.getPropertyValue('max-width'), 'none');
    assert.equal(summaryDock.width, 'auto');
    const queueRule = rules.find(rule => rule.selectorText === 'body[data-ui-mode="basic"]:has(#first-run-mission-stack > .first-run-next-in-mission)');
    assert.equal(queueRule?.style.getPropertyValue('--basic-queue-width').trim(),
      'min(60vw, calc(100vw - var(--canvas-margin-left) - var(--canvas-margin-right) - 22rem))');

    // JSDOM has no layout engine. Resolve the actual CSS lengths against shell
    // dimensions and check the bounding region that contains both cards.
    for (const [width, height] of [[1100, 800], [1024, 640], [1440, 900]]) {
      const sidebar = 260;
      const queue = Math.min(width * 0.6, width - sidebar - 48 - 22 * 16);
      const drawerLeft = width - queue - 48;
      const variables = {
        '--canvas-margin-left': sidebar + 'px',
        '--sidebar-icon-width': '48px',
        '--basic-queue-width': queue + 'px',
        '--titlebar-height': '48px',
        '--taskbar-height': '36px',
      };
      variables['--first-run-mission-right'] = dock.getPropertyValue('--first-run-mission-right');
      const resolve = value => value.replace(/var\((--[\w-]+)\)/g, (_, name) => resolve(variables[name]))
        .replace(/([\d.]+)(vw|vh|rem)/g, (_, number, unit) => number * { vw: width / 100, vh: height / 100, rem: 16 }[unit] + 'px');
      const length = property => {
        const result = calc(resolve(dock.getPropertyValue(property)));
        assert.match(result, /^-?[\d.]+px$/, property);
        return parseFloat(result);
      };
      const left = length('left');
      const top = length('top');
      const right = width - length('right');
      const stackWidth = Math.min(right - left, length('max-width'));
      assert.ok(stackWidth >= 320, `${width}×${height} reserves at least 320 px for both cards`);
      assert.ok(left >= sidebar && left + stackWidth < drawerLeft, `${width}×${height} clears the sidebar, the drawer and Approve`);
      assert.ok(top >= 48 && top + length('max-height') <= height - 36, `${width}×${height} clears shell chrome`);
    }

    document.body.dataset.uiMode = 'advanced';
    assert.equal(stylesFor(stack, 'position'), undefined);
    document.body.dataset.uiMode = 'basic';
    const drawer = document.getElementById('right-panel-overlay');
    drawer.classList.remove('open');
    assert.equal(stylesFor(stack, 'position'), undefined);
    drawer.classList.add('open');
    guide.classList.remove('first-run-next-in-mission');
    assert.equal(stylesFor(stack, 'position'), undefined);
  } finally { dom.window.close(); }
});

test('Mission Control gives the Basic queue title a full row and hides the agent review line', () => {
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const compact = pipeline.match(/<div class="rp-pipeline-compact-heading"[\s\S]*?class="rp-pipeline-compact-title">\$\{esc\(desc\)\}<\/span>/)[0];
  const title = 'Restyle Qubic with a Space theme';
  const titleMarkup = compact.match(/<span class="rp-pipeline-compact-title">[^<]+<\/span>/)[0].replace('${esc(desc)}', title);
  let mode = 'basic';
  const review = load('agentReviewToggleHtml', {
    _getUiMode: () => mode,
    esc: String, _AGENT_REVIEW_EDITABLE_STATUSES: ['pending_approval'],
    _AGENT_REVIEW_NO_REVIEWER: 'No reviewer model is set.',
  });
  const row = { id: 1, status: 'pending_approval', agentReview: {} };
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style>'
    + '<body data-ui-mode="basic"><article class="rp-pipeline-card">'
    + compact.slice(0, compact.indexOf('>') + 1) + '<span>q1 · LAUNCHPAD · $</span>' + titleMarkup + '</div>' + review(row) + '</article>');
  const { window } = dom;
  try {
    const heading = window.document.querySelector('.rp-pipeline-compact-heading');
    const task = window.document.querySelector('.rp-pipeline-compact-title');
    assert.equal(task.textContent, title);
    assert.equal(window.getComputedStyle(heading).flexWrap, 'wrap');
    assert.equal(window.getComputedStyle(task).flexBasis, '100%');
    assert.equal(window.getComputedStyle(task).whiteSpace, 'normal');
    assert.equal(window.document.querySelector('[data-agent-review-toggle]'), null);
    window.document.body.dataset.uiMode = mode = 'advanced';
    assert.equal(window.getComputedStyle(task).whiteSpace, 'nowrap');
    assert.match(review(row), /No reviewer model is set\./);
  } finally { window.close(); }
});

test('Qubic Queue shows the three card actions in Basic and restores Advanced controls and view', async () => {
  const dom = new JSDOM('<style>' + css.slice(css.indexOf('/* Basic first-run workspace */')) + '</style>'
    + '<body data-ui-mode="basic"><main></main>');
  const { window } = dom;
  const { document } = window;
  const host = document.querySelector('main');
  const blank = () => '';
  const no = () => false;
  const row = { id: 1, status: 'pending_approval', project: 'qubic', content: 'Restyle Qubic as Space' };
  const context = {
    window, document, esc: String, state: { settings: { queueViewMode: 'lanes' } },
    _getUiMode: () => document.body.dataset.uiMode,
    clearPdQueueTimer() {}, _ensureNodePickerPolling() {}, _renderNodePicker() {},
    _pdQueueNormalizeViewMode: load('_pdQueueNormalizeViewMode', {}),
    _pdBeginAsyncRequest: () => ({}), _pdAsyncResultCurrent: () => true, _pdFinishAsyncRequest() {},
    safeFetch: async path => path === '/queue/qubic' ? [row] : { paused: false },
    _pdQueuePauseContext: () => ({}), _pdQueuePauseBannerHtml: blank,
    _pdQueueSyncPauseAction: () => { document.getElementById('pd-queue-pause-action-win').innerHTML = '<button>Pause queue</button>'; },
    _setDataSourceStale() {}, _pdDetachedPollDelay() {}, _pdQueueCounts: () => ({}),
    _pdQueueSyncToolbar() {}, _pdQueueUpdateBulkButtons() {}, _isDirty: () => true,
    _pdQueueTimers: new Map(), setTimeout() {}, POLL_OFFSET_QUEUE: 0,
    _pdQueueSelected: new Map(), _pdQueueExpandedItem: new Map(), fmtDate: blank,
    _pdQueueWaitPresentation: blank, _pdRetrySupersededCompact: blank, _pdQueueIsIntegrationBlocked: no,
    _pdDisplayContentWithAuthoritativePromptNumber: String, _rpPipelineDisplayDescription: row => row.description,
    _pdQueueHeldByPauseHtml: blank, _apvApprovalInFlight: no, pdQueueClearDependencyButton: blank,
    pdQueuePromptIsEditable: () => true, _pdQueueRetryHiddenNotice: blank, _pdQueueOperatorRowActionsHtml: blank,
    orbitVerificationActionsHtml: blank, _pdQueueMigrationReleaseNoticeHtml: blank, _pdQueueWaitDetailHtml: blank,
    _pdQueuePendingDependencyNoticeHtml: blank, _pdQueueBrowserAutomationHtml: blank,
  };
  const renderRow = load('_renderPdQueueItem', context);
  context.renderPdQueueHTML = rows => rows.map(row => renderRow(row, 'win')).join('');
  context.renderPdQueueLanesHTML = () => '<div data-lanes></div>';
  const loadQueue = load('loadPdQueueContent', context);
  const show = selector => [...host.querySelectorAll(selector)].filter(element => visible(window, element));
  try {
    await loadQueue('win', 'qubic', host);
    assert.deepEqual(show('.pd-queue-item button').map(button => button.title), ['Approve', 'Edit prompt', 'Cancel']);
    assert.equal(show('.pw-queue-toolbar-right button, .pw-queue-foot-action-danger').length, 0);
    assert.equal(show('#pd-queue-new-ta-win, #pd-queue-submit-win, #pd-approve-all-win').length, 3);
    load('_pdQueueShowEditMode', context)('qubic', 1, 'win');
    assert.equal(show('button[onclick*="_pdQueueSaveEdit"]').length, 1);
    assert.equal(host._queueViewMode, 'lanes');

    document.body.dataset.uiMode = 'advanced';
    await loadQueue('win', 'qubic', host);
    assert.ok(host.querySelector('[data-lanes]'));
    const controls = show('.pw-queue-toolbar-right button, .pw-queue-foot-action-danger')
      .map(button => (button.querySelector('span:last-child') || button).textContent.trim());
    for (const label of ['Pause queue', 'Operator', 'Reconcile', 'Lanes', 'List', 'By project']) assert.ok(controls.includes(label), label);
    assert.equal(show('.pw-queue-foot-action-danger').length, 1);
    host._queueViewMode = 'list';
    await loadQueue('win', 'qubic', host);
    assert.equal(show('.pd-queue-item button[title="Move to front of queue"]').length, 1);
  } finally { window.close(); }
});
