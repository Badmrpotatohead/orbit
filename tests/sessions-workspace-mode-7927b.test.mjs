// #7927b — Sessions workspace mode registration. It must behave like the other
// full-canvas modes: same button style in second position, enter/exit like Benchmark,
// orbit-top-mode persistence, Escape to Mission Control, and the #sessions/<id> deep
// link written on switch and read on load.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const coordinator = readFileSync(new URL('../src/modules/coordinator.js', import.meta.url), 'utf8');
const security = readFileSync(new URL('../src/modules/security-mode.js', import.meta.url), 'utf8');
const layoutSource = readFileSync(new URL('../src/modules/sessions-workspace-layout.js', import.meta.url), 'utf8');
const viewSource = readFileSync(new URL('../src/modules/sessions-view-options.js', import.meta.url), 'utf8');
const workspaceSource = readFileSync(new URL('../src/modules/sessions-workspace.js', import.meta.url), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function functionSource(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} exists`);
  const bodyStart = dashboard.indexOf('{', dashboard.indexOf(')', match.index));
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(match.index, index + 1);
  }
  throw new Error(`could not bound ${name}`);
}

const switcherHtml = blockBetween(dashboard, '<div class="coord-mode-switcher"', '<!-- Center notification container');

const liveRows = [
  { kind: 'agent', id: 'live-1', title: 'Fix the parser', project: 'orbit', projectKey: 'orbit', workspacePath: 'C:\\Projects\\Orbit', agentId: 'claude-code', agentLabel: 'Claude Code', processState: 'running', alive: true, grade: 'live', environment: 'local', nodeLabel: 'This PC', at: Date.now() - 120_000, turnState: 'working' },
  { kind: 'agent', id: 'live-2', title: 'Image pass', project: 'image-studio', projectKey: 'image-studio', workspacePath: 'C:\\Projects\\Image Studio', agentId: 'codex', agentLabel: 'Codex CLI', processState: 'running', alive: true, grade: 'live', environment: 'local', nodeLabel: 'This PC', at: Date.now() - 3_600_000, pendingAsks: { count: 1, first: 'Bash' } },
  { kind: 'agent', id: 'old-3', title: 'Ended', project: 'orbit', projectKey: 'orbit', workspacePath: 'C:\\Projects\\Orbit', agentId: 'claude-code', agentLabel: 'Claude Code', processState: 'ended', alive: false, grade: 'ended', environment: 'local', nodeLabel: 'This PC' },
];

const windows = [];
after(() => { for (const win of windows) win.close(); });

function harness({ url = 'http://127.0.0.1/', topMode = null } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="electron-titlebar">${switcherHtml}</div>
    <div class="canvas-zone"></div>
    <div id="sessions-mode-panel"></div>
    <div id="benchmark-mode-panel"></div>
  </body></html>`, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);
  if (topMode) window.localStorage.setItem('orbit-top-mode', topMode);
  const calls = { openExisting: [], openReturn: [] };
  window.__calls = calls;
  window.__rows = liveRows;
  window.fetch = async () => ({ ok: true, json: async () => ({ summaries: {} }) });
  window.eval(`
    var state = { statuses: [{ slug: 'orbit', color: '#00897B' }] };
    var _apolloAgentSessionState = {
      sessions: [{ sessionId: 'live-1', alive: true }, { sessionId: 'live-2', alive: true }],
      history: [], sidebarSections: {}, sidebarTab: 'apollo', available: true,
    };
    function _apolloAgentSessionEscape(value) { return String(value == null ? '' : value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
    function _apolloAgentSessionUnifiedRows() { return window.__rows; }
    function _apolloAgentSessionSortRows(rows) { return rows.slice(); }
    function _apolloAgentSessionProjectLabel(value) { return String(value || '').split(/[\\\\/]/).pop(); }
    function _apolloAgentSessionRowTitle(row) { return row.title || 'Agent'; }
    function _apolloAgentSessionProviderIcon() { return '<i class="icon"></i>'; }
    function _apolloAgentSessionNodeColor() { return '#60a5fa'; }
    function _apolloAgentSessionFolderBasename(value) { return String(value || '').split(/[\\\\/]/).pop() || 'folder'; }
    function _apolloAgentSessionFilterChipHtml() { return ''; }
    function _apolloAgentSessionStartupNoticeHtml() { return ''; }
    async function _apolloAgentSessionProbeAvailability() { return true; }
    async function _apolloAgentSessionLoadSessions() { return _apolloAgentSessionState.sessions; }
    async function _apolloAgentSessionLoadNeedsYouQueueRows() {}
    function _apolloAgentSessionNewChat() {}
    function _apolloAgentSessionOpenExisting(id) { window.__calls.openExisting.push(id); _apolloAgentSessionState.sessionId = id; _sessionsWsOnConnect(id); }
    function _apolloAgentSessionOpenReturn(id) { window.__calls.openReturn.push(id); }
    function _apolloAgentSessionRepaintSidebar() { const host = _sessionsWsRailHost(); if (host) _sessionsWsPaintRail(host); }
    ${functionSource('_apolloAgentSessionRowIsRunning')}
    ${functionSource('_apolloAgentSessionSidebarPartition')}
    ${functionSource('showMissionControlMode')}
    ${functionSource('restoreOrbitTopMode')}
  `);
  window.eval(layoutSource);
  window.eval(viewSource);
  window.eval(workspaceSource);
  return { window, document: window.document, calls };
}

// Long enough for restoreOrbitTopMode's requestAnimationFrame (jsdom paints at ~60Hz)
// and the enter path's probe → load → open promise chain.
async function flush(window) {
  for (let index = 0; index < 6; index += 1) await new Promise(resolve => window.setTimeout(resolve, 25));
}

describe('mode row', () => {
  it('Sessions is the second button, right after Mission Control, in the coord-mode-btn style', () => {
    const ids = [...switcherHtml.matchAll(/class="coord-mode-btn[^"]*" id="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(ids.slice(0, 2), ['coord-mode-btn-mc', 'coord-mode-btn-sessions']);
    assert.match(switcherHtml, /id="coord-mode-btn-sessions" onclick="enterSessionsMode\(\)"/);
    assert.match(switcherHtml, /coord-mode-btn-sessions[\s\S]*?smart_toy<\/span> Sessions/);
  });

  it('every other mode exits Sessions when it is entered, and Mission Control exits it too', () => {
    for (const [start, end] of [
      ['function enterMemtraceMode()', 'var _benchmarkModeActive'],
      ['function enterBenchmarkMode()', 'function showMissionControlMode()'],
      ['function enterAtlasMode()', 'function exitAtlasMode('],
      ['function enterPlanetariumMode()', 'function exitPlanetariumMode('],
      ['function enterImageStudioMode()', 'function exitImageStudioMode('],
      ['function enterSweepMode()', 'function exitSweepMode('],
      ['function showMissionControlMode()', 'function exitMemtraceMode('],
    ]) {
      assert.match(blockBetween(dashboard, start, end), /exitSessionsMode/, `${start} exits Sessions`);
    }
    assert.match(blockBetween(coordinator, 'function enterCoordinatorMode(', 'function exitCoordinatorMode('), /exitSessionsMode\(\{ preserveCanvas: true \}\)/);
    assert.match(security, /\['Sessions', '_sessionsModeActive'\]/);
    assert.match(blockBetween(dashboard, 'function restoreOrbitTopMode()', '// ── Atlas mode'), /sessions: \['sessions-mode-panel', \(\) => enterSessionsMode\(/);
  });

  it('loads the mode modules and the panel from the dashboard', () => {
    assert.match(dashboard, /<div id="sessions-mode-panel"/);
    for (const file of ['sessions-workspace-layout.js', 'sessions-view-options.js', 'sessions-workspace.js']) {
      assert.match(dashboard, new RegExp(`<script src="modules/${file.replace('.', '\\.')}"></script>`));
    }
    assert.match(dashboard, /<link rel="stylesheet" href="modules\/sessions-workspace\.css">/);
  });
});

describe('entering and leaving', () => {
  it('the button enters the mode: panel visible, others hidden, top-mode key set, deep link written', async () => {
    const { window, document } = harness();
    document.getElementById('benchmark-mode-panel').classList.add('active');
    document.getElementById('coord-mode-btn-sessions').click();
    await flush(window);
    assert.equal(document.getElementById('sessions-mode-panel').classList.contains('active'), true);
    assert.equal(document.getElementById('benchmark-mode-panel').classList.contains('active'), false);
    assert.equal(document.querySelector('.canvas-zone').style.display, 'none');
    assert.equal(window.localStorage.getItem('orbit-top-mode'), 'sessions');
    assert.equal(window.location.hash, '#sessions');
    assert.equal(document.getElementById('coord-mode-btn-sessions').classList.contains('active'), true);
    assert.equal(document.getElementById('coord-mode-btn-mc').classList.contains('active'), false);
    // The main column is the Apollo session viewer's own host.
    assert.ok(document.querySelector('#apollo-agent-session-panel.sessions-ws-session-host'));
  });

  it('the rail lists the same running sessions as the Apollo Sessions tab, grouped by project', async () => {
    const { window, document } = harness();
    window.enterSessionsMode();
    await flush(window);
    const cards = [...document.querySelectorAll('#sessions-ws-rail .sessions-card')];
    assert.deepEqual(cards.map(card => card.dataset.sessionId).sort(), ['live-1', 'live-2']);
    const labels = [...document.querySelectorAll('#sessions-ws-rail .apollo-as-project-section-label')].map(node => node.textContent.trim());
    assert.deepEqual(labels, ['image-studio', 'orbit']);
    // Mission Control's own project colour, not a placeholder.
    assert.match(document.querySelector('[data-session-id="live-1"]').getAttribute('style'), /--sc-project:#00897B/);
    assert.equal(document.querySelector('[data-session-id="live-2"]').dataset.state, 'needs');
    assert.match(document.querySelector('[data-session-id="live-1"] .sessions-card-status').textContent, /Working…/);
  });

  it('View options toggles change the rail and persist across a reload', async () => {
    const { window, document } = harness();
    window.enterSessionsMode();
    await flush(window);
    document.getElementById('sessions-view-btn-workspace').click();
    assert.ok(document.querySelector('#sessions-ws-rail .sessions-view-pop'));
    document.querySelector('[data-view-option="groupBy"][data-view-value="state"]').click();
    assert.ok(document.querySelector('#sessions-ws-rail .sessions-state-section.state-needs'));
    document.querySelector('[data-view-option="rows"][data-view-value="list"]').click();
    assert.equal(document.querySelectorAll('#sessions-ws-rail .sessions-card').length, 0);
    assert.equal(document.querySelectorAll('#sessions-ws-rail .sessions-list-row').length, 2);
    assert.ok(document.querySelector('#sessions-view-btn-workspace .sessions-view-dot'), 'amber dot when off default');
    const saved = JSON.parse(window.localStorage.getItem('orbit-sessions-view'));
    assert.equal(saved.groupBy, 'state');
    assert.equal(saved.rows, 'list');

    // A reload reads the same per-user key.
    const reloaded = harness();
    reloaded.window.localStorage.setItem('orbit-sessions-view', JSON.stringify(saved));
    reloaded.window.enterSessionsMode();
    await flush(reloaded.window);
    assert.ok(reloaded.document.querySelector('#sessions-ws-rail .sessions-state-section'));
    assert.equal(reloaded.document.querySelectorAll('#sessions-ws-rail .sessions-list-row').length, 2);
  });

  it('Escape returns to Mission Control, but not from inside a field', async () => {
    const { window, document } = harness();
    window.enterSessionsMode();
    await flush(window);
    const search = document.getElementById('apollo-as-sidebar-search');
    search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(document.getElementById('sessions-mode-panel').classList.contains('active'), true);
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(document.getElementById('sessions-mode-panel').classList.contains('active'), false);
    assert.equal(document.querySelector('.canvas-zone').style.display, '');
    assert.equal(window.localStorage.getItem('orbit-top-mode'), 'mission-control');
    assert.equal(document.getElementById('coord-mode-btn-mc').classList.contains('active'), true);
    assert.equal(window.location.hash, '', 'the deep link is cleared on exit');
    assert.equal(document.getElementById('apollo-agent-session-panel'), null, 'the viewer host leaves with the mode');
  });

  it('a #sessions/<id> deep link is read on load and opens that session as a viewer, not a launch', async () => {
    const { window, document, calls } = harness({ url: 'http://127.0.0.1/#sessions/live-2' });
    window.restoreOrbitTopMode();
    await flush(window);
    assert.equal(document.getElementById('sessions-mode-panel').classList.contains('active'), true);
    assert.deepEqual(calls.openExisting, ['live-2']);
    assert.equal(window.location.hash, '#sessions/live-2');
    assert.equal(JSON.parse(window.localStorage.getItem('orbit-sessions-ws')).active, 'live-2');
    assert.ok(document.querySelector('[data-session-id="live-2"].is-active'));
  });

  it('orbit-top-mode restores the mode and its last active session', async () => {
    const { window, calls } = harness({ topMode: 'sessions' });
    window.localStorage.setItem('orbit-sessions-ws', JSON.stringify({ active: 'live-1' }));
    window.restoreOrbitTopMode();
    await flush(window);
    assert.deepEqual(calls.openExisting, ['live-1']);
    assert.equal(window.location.hash, '#sessions/live-1');
  });
});

describe('lease line', () => {
  it('renders only while a second viewer exists', () => {
    const { window } = harness();
    window.eval(functionSource('_apolloAgentSessionLeaseLineHtml'));
    window.eval("_apolloAgentSessionState.sessionId = 'live-1'; _apolloAgentSessionState.viewerCount = 1; _apolloAgentSessionState.hasLease = true;");
    assert.equal(window._apolloAgentSessionLeaseLineHtml(), '');
    window.eval('_apolloAgentSessionState.viewerCount = 2;');
    assert.match(window._apolloAgentSessionLeaseLineHtml(), /Also open in the Sessions workspace\./);
    window.eval('_apolloAgentSessionState.hasLease = false;');
    assert.match(window._apolloAgentSessionLeaseLineHtml(), /Type here/);
  });
});

describe('the two windows open each other', () => {
  it('the main window routes the Apollo header\'s "Open in workspace" to the mode, with the session id', () => {
    // electron/apollo-window.js forwards `main:open-panel` to the main window as `open-panel`;
    // the main window's handler is the only consumer of the payload.
    const handler = blockBetween(dashboard, "if (target === 'sessions-workspace') {", "if (target === 'vault') {");
    assert.match(handler, /enterSessionsMode\(typeof panel\.sessionId === 'string' && panel\.sessionId \? \{ sessionId: panel\.sessionId \} : \{\}\)/);
    assert.match(handler, /return;/);
    assert.match(workspaceSource, /window\.orbit\?\.send\?\.\('main:open-panel', \{ panel: 'sessions-workspace', sessionId: id \}\)/);
  });
});
