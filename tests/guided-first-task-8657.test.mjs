// #8657 — a newly set-up profile sees one real queue -> approval -> completion
// tour. The tour observes the existing surfaces and never mutates queue state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const moduleSource = readFileSync(new URL('../src/modules/first-run-dashboard.js', import.meta.url), 'utf8');
const harnessSource = readFileSync(new URL('../context/qa/8637-first-run/harness/drive-first-run.mjs', import.meta.url), 'utf8');
const FLOW_KEY = 'orbit.guidedFirstTask.v2';

function decision(show, status = null) {
  return { show, status, reason: show ? 'first-sign-in' : 'already-finished' };
}

function fixture({ storedFlow = null, initialDecision = storedFlow ? decision(false, 'finished') : decision(true, 'started'), hash = '', storage = null, autoInit = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div id="coord-mode-switcher"><button id="coord-mode-btn-mc">Mission Control</button><button id="coord-mode-btn-ledger">Ledger</button></div>
    <main class="canvas-zone"><div class="canvas-watermark">watermark</div>
      <div id="first-run-mission-stack"><section id="basic-mission-summary">Mission Control</section></div>
    </main>
    <aside id="pipeline-fixture"></aside>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:4853/' + hash });
  const { window } = dom;
  let currentDecision = initialDecision;
  let queue = [];
  let completions = [];
  const requests = [];
  let pipelineOpens = 0;
  let completionSwitches = 0;
  if (storage) Object.defineProperty(window, 'localStorage', { value: storage });
  window.__ORBIT_FIRST_RUN_DASHBOARD_NO_AUTO_INIT__ = !autoInit;
  window.state = { serverState: 'online', statuses: [{ slug: 'hello-repo', name: 'Hello Repo' }], windows: [] };
  window.orbitFirstRunSetup = {
    _state: { selectedProject: 'hello-repo' },
    maybeAutoOpen: async () => true,
  };
  let pipelineCloses = 0;
  window.closeRightPanel = name => { assert.equal(name, 'pipeline'); pipelineCloses++; };
  window.openPipelinePanel = () => { pipelineOpens += 1; };
  let usageOffers = 0;
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (text) => copied.push(text) } });
  window.orbitFirstRunSetup.showUsageChoice = () => { usageOffers += 1; };
  window.openWindow = (type, params) => {
    if (type !== 'project-detail') return;
    if (!window.state.windows.length) {
      window.state.windows.push({ id: 'project-window-1', activeTab: 0, tabs: [{ type, project: params.project, pdTabs: [{ instanceId: 'completions_1', type: 'completions' }] }] });
    }
  };
  window.ensurePdTabs = () => {};
  window.switchPdInnerTab = (_id, instanceId) => { if (instanceId === 'completions_1') completionSwitches += 1; };
  window.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method || 'GET' });
    if (String(url).startsWith('/api/first-run-setup/status')) return { ok: true, json: async () => ({ decision: currentDecision }) };
    if (String(url) === '/api/onboarding/install-qubic') return { ok: true, json: async () => ({ success: true }) };
    if (String(url) === '/queue/all') return { ok: true, json: async () => ({ items: queue }) };
    if (String(url).startsWith('/completions/')) return { ok: true, json: async () => ({ entries: completions }) };
    return { ok: false, json: async () => ({}) };
  };
  if (storedFlow) window.localStorage.setItem(FLOW_KEY, JSON.stringify(storedFlow));
  window.eval(moduleSource);
  return {
    dom,
    window,
    api: window[window.Symbol.for('orbit.first-run-dashboard')],
    requests,
    pipelineCloses: () => pipelineCloses,
    pipelineOpens: () => pipelineOpens,
    usageOffers: () => usageOffers,
    copied,
    completionSwitches: () => completionSwitches,
    setDecision(value) { currentDecision = value; },
    setQueue(value) { queue = value; },
    setCompletions(value) { completions = value; },
    flow() { return JSON.parse(window.localStorage.getItem(FLOW_KEY) || 'null'); },
  };
}

function addQueueCard(window, rowId) {
  const card = window.document.createElement('article');
  card.className = 'rp-pipeline-card';
  card.dataset.queueRowId = String(rowId);
  card.innerHTML = `<p>Restyle Qubic as Space</p><button type="button" id="approve-btn-${rowId}">Approve</button>`;
  window.document.getElementById('pipeline-fixture').appendChild(card);
  return card;
}

test('the finished setup offers the exact agent request only to the profile that just completed setup', async () => {
  const f = fixture();
  await f.api.init();
  f.setDecision(decision(false, 'finished'));
  await f.api.readDecision();
  await new Promise(setImmediate);
  const card = f.window.document.getElementById('first-run-mission-next-step');
  assert.ok(card);
  assert.equal(f.flow().stage, 'play');
  assert.equal(card.querySelector('iframe').getAttribute('src'), '/qubic-preview');
  assert.ok(f.requests.some(r => r.method === 'POST' && r.url === '/api/onboarding/install-qubic'));
  card.querySelector('[data-guide="next"]').click();
  assert.equal(f.flow().stage, 'theme');
  assert.equal(card.querySelectorAll('[data-guide="theme"]').length, 6);
  card.querySelector('[name="theme"]').value = 'Paper forest';
  card.querySelector('[data-guide="custom"]').click();
  assert.match(card.textContent, /Come back here/);
  assert.match(card.textContent, /Orbit will hold it for your approval/);
  card.querySelector('[data-first-run-copy]').click();
  await new Promise(setImmediate);
  assert.deepEqual(f.copied, ['Using Orbit, queue a task in the Qubic project to restyle Qubic as Paper forest: colours, board, pieces and title. Keep the game rules unchanged.\n\nUse orbit_queue_prompt with guided_first_task=true, project=qubic and your own model. Change only styling and text in index.html.']);
  assert.equal(f.window.orbitFirstRunSetup._state.selectedProject, 'hello-repo');
  assert.equal(card.querySelector('[data-first-run-copy]').textContent, 'Copied');
  assert.equal(f.usageOffers(), 0);
  assert.equal(f.flow().stage, 'ask');
  f.api._stop();
  f.dom.window.close();

  const existing = fixture({ initialDecision: decision(false, 'finished') });
  await existing.api.init();
  assert.equal(existing.window.document.getElementById('first-run-mission-next-step'), null);
  assert.equal(existing.flow(), null);
  existing.api._stop();
  existing.dom.window.close();
});

test('a real queued row is highlighted and cannot advance until its Approve control is clicked', async () => {
  const f = fixture({ storedFlow: { stage: 'ask', projectSlug: 'qubic', theme: 'Space', projectName: 'Qubic', baselineIds: [], approvalObserved: false } });
  await f.api.init();
  const row = { id: 71, queueRowId: 71, metadata: { guidedFirstTask: true }, project: 'qubic', promptNumber: 2, status: 'pending_approval', description: 'Restyle Qubic as Space' };
  f.setQueue([{ ...row, id: 70, queueRowId: 70, project: 'hello-repo' }, { ...row, id: 69, queueRowId: 69, metadata: {}, description: 'Restyle Qubic as Space' }, row]);
  const queueCard = addQueueCard(f.window, 71);
  await f.api.syncGuidedTask();
  assert.equal(f.flow().stage, 'approval');
  assert.ok(queueCard.querySelector('button').classList.contains('first-run-guided-highlight'));
  assert.match(f.window.document.getElementById('first-run-mission-next-step').textContent, /choose Approve to let it run/i);
  assert.equal(f.window.document.querySelector('#basic-mission-summary + .first-run-next-in-mission')?.id, 'first-run-mission-next-step');
  assert.ok(f.pipelineOpens() > 0);

  row.status = 'running';
  await f.api.syncGuidedTask();
  assert.equal(f.flow().stage, 'approval', 'server status alone is not treated as the person\'s approval');
  queueCard.querySelector('button').dispatchEvent(new f.window.MouseEvent('click', { bubbles: true }));
  await f.api.syncGuidedTask();
  assert.equal(f.flow().stage, 'running');
  assert.equal(f.pipelineCloses(), 1);
  assert.equal(f.usageOffers(), 0);
  assert.ok(f.requests.every((request) => request.method === 'GET'));
  assert.ok(f.requests.every((request) => !/approve/i.test(request.url)));
  f.api._stop();
  f.dom.window.close();
});

test('the actual completion record is opened, highlighted, and the finished tour never returns', async () => {
  const storedFlow = { stage: 'running', projectSlug: 'qubic', theme: 'Space', projectName: 'Qubic', baselineIds: [], approvalObserved: true, queueRowId: 71, promptNumber: 2 };
  const f = fixture({ storedFlow });
  f.setQueue([{ id: 71, project: 'qubic', promptNumber: 2, status: 'completed' }]);
  f.setCompletions([{ queueRowId: 71, number: 2, description: 'Restyle Qubic as Space', status: '✅ Shipped' }]);
  const record = f.window.document.createElement('div');
  record.dataset.compId = 'comp-qubic-q71';
  record.textContent = '#2 Restyle Qubic as Space';
  f.window.document.body.appendChild(record);
  await f.api.init();
  await f.api.syncGuidedTask();
  assert.equal(f.flow().stage, 'ready');
  assert.equal(f.usageOffers(), 0);
  assert.ok(record.classList.contains('first-run-guided-highlight'));
  assert.match(f.window.document.getElementById('first-run-mission-next-step').textContent, /This is your permanent record\./);
  assert.ok(f.completionSwitches() > 0);
  f.window.document.querySelector('[data-guide="replay"]').click();
  assert.equal(f.flow().stage, 'themed');
  assert.ok(f.window.document.querySelector('iframe[src="/qubic-preview"]'));
  let folderOpened = false;
  f.window.orbitFirstRunSetup.addExistingFolder = () => { folderOpened = true; };
  f.window.document.querySelector('[data-guide="next"]').click();
  assert.ok(folderOpened);
  assert.equal(f.flow().stage, 'done');
  assert.ok(f.usageOffers() > 0);
  assert.equal(f.window.document.getElementById('first-run-mission-next-step'), null);
  f.api._stop();
  f.dom.window.close();

  const reloaded = fixture({ initialDecision: decision(false, 'finished'), storedFlow: { ...storedFlow, stage: 'done' } });
  await reloaded.api.init();
  assert.equal(reloaded.window.document.getElementById('first-run-mission-next-step'), null);
  reloaded.api._stop();
  reloaded.dom.window.close();
});

test('Dismiss is permanent at the ask stage', async () => {
  const f = fixture({ storedFlow: { stage: 'ask', projectSlug: 'qubic', theme: 'Space', projectName: 'Qubic', baselineIds: [], approvalObserved: false } });
  await f.api.init();
  assert.equal(f.usageOffers(), 0);
  f.window.document.querySelector('[data-first-run-dismiss]').click();
  assert.equal(f.flow().stage, 'dismissed');
  assert.equal(f.usageOffers(), 1);
  assert.equal(f.window.document.getElementById('first-run-mission-next-step'), null);
  f.api.renderNextStep();
  assert.equal(f.window.document.getElementById('first-run-mission-next-step'), null);
  f.api._stop();
  f.dom.window.close();
});

test('the fresh-profile harness drives the real MCP queue, UI approval, and completion record', () => {
  assert.match(harnessSource, /name: 'orbit_queue_prompt'/);
  assert.match(harnessSource, /queuedStatus[^\n]+pending_approval/);
  assert.match(harnessSource, /approve-btn-[\s\S]+\.click\(\)/);
  assert.match(harnessSource, /This is your permanent record\./);
  assert.match(harnessSource, /context', 'qa', '8704-first-run'/);
  assert.doesNotMatch(harnessSource, /seed(?:ed)?\s+(?:queue|ledger|completion)/i);
});

test('a failed first-task submission shows one retry instruction for its project', async () => {
  const f = fixture({ storedFlow: { stage: 'ask', projectSlug: 'qubic', theme: 'Space', baselineIds: [] } });
  try {
    await f.api.init();
    f.api.queueFailed('other-repo');
    assert.ok(!f.flow().queueFailed);
    f.api.queueFailed('qubic');
    const card = f.window.document.getElementById('first-run-mission-next-step');
    assert.match(card.textContent, /did not reach the queue/);
    assert.equal(f.flow().stage, 'failed');
    card.querySelector('[data-guide="retry"]').click();
    assert.equal(f.flow().stage, 'ask');
  } finally {
    f.api._stop();
    f.dom.window.close();
  }
});

test('a failed Qubic run offers retry and skip without changing the selected project', async t => {
  const f = fixture({ storedFlow: { stage: 'running', theme: 'Space', projectSlug: 'qubic', queueRowId: 71, baselineIds: [] } });
  t.after(() => { f.api._stop(); f.dom.window.close(); });
  f.setQueue([{ id: 71, project: 'qubic', status: 'failed' }]);
  await f.api.init();
  await f.api.syncGuidedTask();
  assert.equal(f.flow().stage, 'failed');
  f.window.document.querySelector('[data-first-run-skip]').click();
  assert.equal(f.flow().stage, 'dismissed');
  assert.equal(f.window.orbitFirstRunSetup._state.selectedProject, 'hello-repo');
});

test('skipping during installation survives a late installer response', async t => {
  const f = fixture();
  t.after(() => { f.api._stop(); f.dom.window.close(); });
  const fetch = f.window.fetch;
  let finishInstall;
  f.window.fetch = (url, options) => url === '/api/onboarding/install-qubic'
    ? new Promise(resolve => { finishInstall = resolve; }) : fetch(url, options);
  await f.api.init();
  f.setDecision(decision(false, 'finished'));
  await f.api.readDecision();
  assert.equal(f.flow().stage, 'install');
  f.window.document.querySelector('[data-first-run-skip]').click();
  finishInstall({ ok: true, json: async () => ({ success: true }) });
  await new Promise(setImmediate);
  assert.equal(f.flow().stage, 'dismissed');
  assert.equal(f.window.document.querySelector('iframe'), null);
});

test('only the main window starts and draws the guide after Done, and saving Git identity recovers an aborted queue read', async t => {
  const f = fixture();
  t.after(() => { f.api._stop(); f.dom.window.close(); });
  const { window } = f;
  const apollo = fixture({ hash: '#apollo', storage: window.localStorage, autoInit: true });
  t.after(() => { apollo.api?._stop(); apollo.dom.window.close(); });
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  for (const name of ['_onboardingGitPrerequisiteHtml', '_onboardingGitAction']) {
    const start = html.indexOf('function ' + name + '(');
    window.eval((name.endsWith('Action') ? 'async ' : '') + html.slice(start, html.indexOf('\n}', start) + 2));
  }
  window.esc = window.escJsAttr = String;
  const fetch = window.fetch;
  let installs = 0, reads = 0;
  window.fetch = async (url, options) => {
    if (url.endsWith('install-qubic') && ++installs === 1) return { ok: true, json: async () => ({
      success: false, capability: { cause: 'identity_missing', message: 'Set your Git identity.' }
    }) };
    if (url.endsWith('git-prerequisite')) {
      assert.deepEqual(JSON.parse(options.body).identity, { confirmed: true, name: 'Player', email: 'p@example.com' });
      return { ok: true, json: async () => ({ capability: { ready: true } }) };
    }
    if (url === '/queue/all' && ++reads === 1) throw new window.DOMException('cancelled', 'AbortError');
    return fetch(url, options);
  };
  await f.api.init();
  await new Promise(setImmediate);
  apollo.setDecision(decision(false, 'finished'));
  await apollo.api?.readDecision();
  f.setDecision(decision(false, 'finished'));
  await f.api.readDecision();
  await new Promise(setImmediate);
  const card = window.document.querySelector('#first-run-mission-next-step');
  assert.match(card.textContent, /Set your Git identity/);
  assert.equal(apollo.flow().stage, 'identity');
  assert.deepEqual(apollo.requests, []);
  assert.equal(apollo.window.document.getElementById('first-run-mission-next-step'), null);
  assert.ok(card.querySelector('[name="git-name"]'));
  card.querySelector('[name="git-name"]').value = 'Player';
  card.querySelector('[name="git-email"]').value = 'p@example.com';
  await window._onboardingGitAction('identity', card.querySelector('.onboarding-git-prerequisite-action'), 'qubic');
  await new Promise(setImmediate);
  assert.equal(f.flow().stage, 'play');
  assert.equal(installs, 2);
  assert.equal(reads, 2);
});

test('Done adopts a saved stage even before a storage event, and subsequent storage changes redraw it', async t => {
  const f = fixture();
  t.after(() => { f.api._stop(); f.dom.window.close(); });
  const { window } = f;
  const card = () => window.document.getElementById('first-run-mission-next-step');
  await f.api.init();
  const saved = { stage: 'play', projectSlug: 'qubic', baselineIds: [] };
  window.localStorage.setItem(FLOW_KEY, JSON.stringify(saved));
  f.setDecision(decision(false, 'finished'));
  await f.api.readDecision();
  assert.match(card().textContent, /Play a round of Qubic/);
  assert.ok(f.requests.every(request => request.method === 'GET'));

  const sender = fixture({ storage: window.localStorage });
  t.after(() => sender.dom.window.close());
  sender.window.localStorage.setItem(FLOW_KEY, JSON.stringify({ ...saved, stage: 'theme' }));
  window.dispatchEvent(new window.StorageEvent('storage', { key: FLOW_KEY, storageArea: window.localStorage }));
  assert.match(card().textContent, /Pick a theme for Qubic/);
  sender.window.localStorage.removeItem(FLOW_KEY);
  window.dispatchEvent(new window.StorageEvent('storage', { key: FLOW_KEY, storageArea: window.localStorage }));
  assert.equal(card(), null);
});

test('a reload renders saved identity, approval and running stages before network results', async t => {
  for (const [stage, title] of [['identity', /Set your Git identity/], ['approval', /Task queued/], ['running', /Orbit is running your task/]]) {
    const f = fixture({ storedFlow: { stage, projectSlug: 'qubic', queueRowId: 71 } });
    t.after(() => { f.api._stop(); f.dom.window.close(); });
    f.window._onboardingGitPrerequisiteHtml = ({ capability }) => `<form data-onboarding-git-prerequisite>${capability.cause}</form>`;
    f.window.fetch = () => new Promise(() => {});
    void f.api.init();
    const card = f.window.document.getElementById('first-run-mission-next-step');
    assert.match(card.textContent, title);
    if (stage === 'identity') assert.equal(card.querySelector('form').textContent, 'identity_missing');
  }
});

test('dismissing the approval guide closes its queue panel', async t => {
  const f = fixture({ storedFlow: { stage: 'approval', projectSlug: 'qubic', queueRowId: 71 } });
  t.after(() => { f.api._stop(); f.dom.window.close(); });
  await f.api.init();
  await f.api.syncGuidedTask();
  f.window.document.querySelector('[data-first-run-dismiss]').click();
  assert.equal(f.pipelineCloses(), 1);
});
