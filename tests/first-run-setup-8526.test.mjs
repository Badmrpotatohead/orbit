// #8526 — first-run "set up your server" flow, shown once after the first
// sign-in. Covers who sees it, the skip/finish flag, reopening, the Connect
// button reusing the existing agent config writer without ever showing a
// token, and the read-only localhost status route. Also writes the visible
// text of each step to .orbit/tmp/first-run-steps.txt for review.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  firstRunSetupDecision,
  firstRunSetupStatusPayload,
  rememberFirstRunProjectList,
  summarizeAgentConnect,
} from '../src/first-run-setup.js';
import { mountFirstRunSetupRoutes } from '../src/routes/first-run-setup.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleSource = readFileSync(join(root, 'src', 'modules', 'first-run-setup.js'), 'utf8');
const routeSource = readFileSync(join(root, 'src', 'routes', 'first-run-setup.js'), 'utf8');
const mainSource = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const preloadSource = readFileSync(join(root, 'electron', 'preload.cjs'), 'utf8');
const dashboardSource = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');

// Credential-looking fixture strings are assembled at runtime.
const FAKE_TOKEN = ['tok', 'fixture', 'a1b2c3d4e5f6g7h8i9'].join('_');
const FAKE_BEARER = ['Bearer', FAKE_TOKEN].join(' ');

const firstSignInConfig = (extra = {}) => ({
  port: 4853,
  firstLaunchAttempted: true,
  firstLaunchCompleted: true,
  firstLaunchPath: 'first_time',
  settings: { onboardingComplete: true, onboardingPath: 'skipped', ...(extra.settings || {}) },
  projects: extra.projects || {},
});

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} is present`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `${endMarker} end marker is present`);
  return source.slice(start, end);
}

function collectResult({ serverUp = true, claudeConnected = false, projects = 0 } = {}) {
  const checks = [
    { id: 'config', label: 'Orbit config', status: 'ok', detail: 'Found at C:\\Users\\me\\.orbit\\config.json.', fix: null, required: true },
    serverUp
      ? { id: 'server', label: 'Orbit server', status: 'ok', detail: 'Answering on port 4853, version 9.1.0.', fix: null, required: true }
      : { id: 'server', label: 'Orbit server', status: 'missing', detail: 'Nothing is answering on port 4853.', fix: 'Open the Orbit app (or run `orbit start`).', required: true },
    { id: 'mcp-token', label: 'Local MCP token', status: claudeConnected ? 'ok' : 'missing', detail: 'x', fix: 'Run `orbit connect`.', required: true },
    serverUp
      ? { id: 'mcp-endpoint', label: 'MCP endpoint', status: 'ok', detail: 'http://127.0.0.1:4853/mcp-v2 answers (HTTP 401).', fix: null, required: true }
      : { id: 'mcp-endpoint', label: 'MCP endpoint', status: 'missing', detail: 'http://127.0.0.1:4853/mcp-v2 cannot answer while the server is down.', fix: 'Open the Orbit app (or run `orbit start`).', required: true },
    { id: 'harness-claude', label: 'Claude Code', status: claudeConnected ? 'ok' : 'missing', detail: 'CLI installed.', cliInstalled: true, configPath: 'C:\\Users\\me\\.claude.json', ...(claudeConnected ? { connected: true } : {}) },
    { id: 'harness-codex', label: 'Codex', status: 'info', detail: 'CLI not found on this computer; no Orbit entry. Optional.', cliInstalled: false, configPath: 'C:\\Users\\me\\.codex\\config.toml' },
    { id: 'harness-gemini', label: 'Gemini (Antigravity CLI)', status: 'info', detail: 'CLI not found.', cliInstalled: false, configPath: 'C:\\Users\\me\\.gemini\\settings.json' },
    { id: 'agent-connected', label: 'At least one agent connected', status: claudeConnected ? 'ok' : 'missing', detail: 'y', required: true },
    { id: 'projects', label: 'Projects registered', status: projects ? 'ok' : 'missing', detail: 'z', count: projects },
  ];
  return { ok: claudeConnected && serverUp, requiredMissing: [], generatedAt: '2026-11-15T12:00:00.000Z', checks };
}

function fakeSyncResult() {
  // Shaped like syncLocalMcpAutoConfig(): the Codex writer spreads the written
  // entry (with its Authorization header) into its result.
  return {
    ok: true,
    reason: 'sync-complete',
    endpoint: 'http://127.0.0.1:4853/mcp-v2',
    results: {
      claude: { ok: true, changed: true, configPath: 'C:\\Users\\me\\.claude.json', managedPath: 'x', reason: 'claude-state-updated', conflict: false },
      codex: {
        ok: true, changed: true, configPath: 'C:\\Users\\me\\.codex\\config.toml', reason: 'codex-state-updated',
        entry: { url: 'http://127.0.0.1:4853/mcp-v2', http_headers: { Authorization: FAKE_BEARER } },
      },
      gemini: { ok: true, changed: false, reason: 'gemini-config-missing', configPath: 'C:\\Users\\me\\.gemini\\settings.json' },
    },
    localMcp: { clients: { codex: { token: FAKE_TOKEN } } },
  };
}

// ── who sees it ─────────────────────────────────────────────────────────

test('shown after a first sign-in with no projects and no completion flag', () => {
  const decision = firstRunSetupDecision(firstSignInConfig());
  assert.equal(decision.show, true);
  assert.equal(decision.reason, 'first-sign-in');
});

test('never shown automatically to existing users or once finished or skipped', () => {
  const withProjects = firstSignInConfig({ projects: { app: { path: 'D:/app', name: 'App' } } });
  assert.deepEqual([firstRunSetupDecision(withProjects).show, firstRunSetupDecision(withProjects).reason], [false, 'existing-projects']);
  const returning = { ...firstSignInConfig({ projects: { app: { path: 'D:/app' } } }), firstLaunchPath: 'returning' };
  assert.equal(firstRunSetupDecision(returning).show, false);
  const returningNoProjects = { ...firstSignInConfig(), firstLaunchPath: 'returning' };
  assert.equal(firstRunSetupDecision(returningNoProjects).reason, 'not-first-sign-in');
  const guided = firstSignInConfig({ settings: { onboardingPath: 'guided' } });
  assert.equal(firstRunSetupDecision(guided).reason, 'guided-onboarding-user');
  const legacy = { projects: {} }; // older install: no first-launch record at all
  assert.equal(firstRunSetupDecision(legacy).show, false);
  for (const status of ['skipped', 'finished']) {
    const done = firstSignInConfig({ settings: { firstRunSetup: { status, startedAt: 'a', endedAt: 'b' } } });
    assert.equal(firstRunSetupDecision(done).show, false, status);
    assert.equal(firstRunSetupDecision(done).reason, `already-${status}`);
  }
  // A flow that was started and then added a project (step 3) still reopens until finished.
  const started = firstSignInConfig({ settings: { firstRunSetup: { status: 'started', startedAt: 'a' } }, projects: { app: { path: 'D:/app' } } });
  assert.equal(firstRunSetupDecision(started).show, true);
  assert.equal(firstRunSetupDecision(started).reason, 'in-progress');
});

// ── Connect reuses the existing writer, shows no token ──────────────────

test('connect summary whitelists path, server name and outcome; never a token', () => {
  const summary = summarizeAgentConnect(fakeSyncResult());
  const text = JSON.stringify(summary);
  assert.ok(!text.includes(FAKE_TOKEN), 'no token value');
  assert.ok(!/Bearer/i.test(text), 'no Authorization header');
  assert.ok(!text.includes('http_headers'), 'the written entry is not copied');
  const claude = summary.agents.find((a) => a.key === 'claude');
  assert.deepEqual([claude.outcome, claude.configPath, claude.serverName], ['connected', 'C:\\Users\\me\\.claude.json', 'claude_ai_orbit']);
  const codex = summary.agents.find((a) => a.key === 'codex');
  assert.deepEqual([codex.outcome, codex.serverName], ['connected', 'orbit']);
  const gemini = summary.agents.find((a) => a.key === 'gemini');
  assert.deepEqual([gemini.outcome, gemini.configPath], ['not-found', null], 'nothing was written for a missing agent');
  assert.match(summary.message, /Restart your agent/);

  const failed = summarizeAgentConnect({ ok: false, reason: 'credential-unavailable', results: {} });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /local access key/);
});

test('desktop Connect handler calls the existing writer with the sign-in arguments', () => {
  const handler = block(mainSource, "ipcMain.handle('first-run-setup:connect-agents'", '\n});');
  assert.match(handler, /await syncLocalMcpAutoConfig\(\{\s*onlyAgent: agent,\s*logger: orbitStartupLog,\s*orbitPort: getServerPort\(\) \|\| resolveOrbitPort\(\{ configuredPort: serverPort \}\),\s*\}\)/);
  assert.match(handler, /return summarizeAgentConnect\(result\)/);
  assert.doesNotMatch(handler, /writeFile|writeClaudeLocalMcpConfig|writeCodexLocalMcpConfig|writeGeminiLocalMcpConfig|saveConfig/, 'no second writer');
  // Same call the sign-in refresh makes.
  const signIn = block(mainSource, 'async function _syncLocalMcpAutoConfig', '\n}\n');
  assert.match(signIn, /syncLocalMcpAutoConfig\(\{\s*logger: orbitStartupLog,\s*orbitPort: getServerPort\(\) \|\| resolveOrbitPort\(\{ configuredPort: serverPort \}\),\s*\}\)/);
  assert.match(mainSource, /import \{ summarizeAgentConnect \} from '\.\.\/src\/first-run-setup\.js';/);
  assert.match(preloadSource, /connectAgents:\s*\(agent\)\s*=> ipcRenderer\.invoke\('first-run-setup:connect-agents', agent\)/);
});

// ── the status route ────────────────────────────────────────────────────

function fakeApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'use', 'all']) {
    app[method] = (path, ...handlers) => routes.push({ method, path, handlers });
  }
  return { app, routes };
}

function fakeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('status route is one GET behind requireLocalhost and is read-only', async () => {
  const { app, routes } = fakeApp();
  const requireLocalhost = (req, res, next) => (req.ip === '127.0.0.1' ? next() : res.status(403).json({ error: 'localhost only' }));
  const disk = firstSignInConfig();
  const writes = [];
  let collected = 0;
  mountFirstRunSetupRoutes({
    app,
    requireLocalhost,
    config: { _port: 4853 },
    getConfigPath: () => 'C:/fake/config.json',
    readConfig: (path) => { assert.equal(path, 'C:/fake/config.json'); return disk; },
    collect: async (options) => {
      collected += 1;
      assert.equal(options.loadConfig(), disk);
      assert.equal(options.port, 4853);
      return collectResult();
    },
  });
  assert.equal(routes.length, 1, 'only one route');
  const [route] = routes;
  assert.deepEqual([route.method, route.path], ['get', '/api/first-run-setup/status']);
  assert.equal(route.handlers[0], requireLocalhost, 'localhost guard runs first');

  // Remote caller is refused by the guard before the handler runs.
  const remote = fakeRes();
  let reached = false;
  route.handlers[0]({ ip: '203.0.113.9' }, remote, () => { reached = true; });
  assert.equal(reached, false);
  assert.equal(remote.statusCode, 403);

  // The cheap per-load question skips the full check.
  const quick = fakeRes();
  await route.handlers[1]({ ip: '127.0.0.1', query: { decisionOnly: '1' } }, quick);
  assert.deepEqual(Object.keys(quick.body), ['decision']);
  assert.equal(quick.body.decision.show, true);
  assert.equal(collected, 0);

  const res = fakeRes();
  await route.handlers[1]({ ip: '127.0.0.1', query: {} }, res);
  assert.equal(collected, 1);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.decision.show, true);
  assert.deepEqual(res.body.agents.map((a) => a.key), ['claude', 'codex', 'gemini']);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(writes.length, 0);

  assert.throws(() => mountFirstRunSetupRoutes({ app }), /requireLocalhost/);
  const routeCode = routeSource.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(routeCode, /app\.(post|put|patch|delete|all)\(/);
  assert.doesNotMatch(routeCode, /writeFile|saveConfig|mutateConfig|loadConfig\(|syncLocalMcpAutoConfig|mint/i);
});

// ── the panel (JSDOM) ───────────────────────────────────────────────────

const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 5)); };

function makeDashboard({ status, bridge = null, statuses = null } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div id="taskbar-social-links"><button type="button" class="taskbar-social-link taskbar-guide-link">Guide</button></div>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:4853/' });
  const { window } = dom;
  const calls = { patches: [], fetches: [], wizard: [], bridge: 0, copied: [] };
  let currentStatus = status;
  window.__ORBIT_FIRST_RUN_SETUP_NO_AUTO_INIT__ = true;
  window.state = { statuses: statuses || [] };
  window.fetch = async (url, init = {}) => {
    calls.fetches.push([url, init.method || 'GET']);
    if (url === '/api/first-run-setup/status?decisionOnly=1') return { ok: true, status: 200, json: async () => ({ decision: currentStatus.decision }) };
    if (url === '/api/first-run-setup/status') return { ok: true, status: 200, json: async () => currentStatus };
    if (url === '/api/settings' && init.method === 'PATCH') {
      calls.patches.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  if (bridge) window.orbit = { firstRunSetup: { connectAgents: async () => { calls.bridge += 1; return bridge(); } } };
  window.openProjectImportWizard = () => calls.wizard.push('import');
  window.openWindow = (type) => calls.wizard.push(type);
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (t) => { calls.copied.push(t); } }, configurable: true });
  window.eval(moduleSource);
  return {
    dom, window, calls,
    api: window.orbitFirstRunSetup,
    panel: () => window.document.getElementById('first-run-setup-panel'),
    setStatus: (next) => { currentStatus = next; },
  };
}

// Visible text with one line per block element, roughly what a person reads.
function readable(el) {
  if (!el) return '';
  const copy = el.cloneNode(true);
  const doc = el.ownerDocument;
  for (const node of copy.querySelectorAll('h2, h3, p, li, div, button, code, br, .frs-badge')) {
    node.after(doc.createTextNode('\n'));
    if (node.tagName === 'BUTTON') { node.before(doc.createTextNode('[')); node.after(doc.createTextNode(']')); }
  }
  return copy.textContent.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

function stepText(panel, id) {
  return readable(panel.querySelector(`[data-frs-step="${id}"]`));
}

const dump = [];
function record(title, panel) {
  dump.push(`===== ${title} =====`);
  dump.push(readable(panel.querySelector('.frs-header')));
  for (const id of ['server', 'agents', 'repo', 'prove']) {
    dump.push(`--- step: ${id} ---`);
    dump.push(stepText(panel, id));
  }
  dump.push('--- footer ---');
  dump.push(readable(panel.querySelector('.frs-footer')));
  dump.push('');
}

test('after a first sign-in the panel opens instead of the guide and records "started"', async () => {
  const status = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status, bridge: () => summarizeAgentConnect(fakeSyncResult()) });
  let fallback = 0;
  assert.equal(d.api.openAfterFirstSignIn({ fallback: () => { fallback += 1; } }), true);
  await flush();
  assert.equal(fallback, 0, 'the guide does not open on top of setup');
  const panel = d.panel();
  assert.ok(panel, 'panel shown');
  assert.match(panel.textContent, /Connect your agent to Orbit/);
  assert.equal(panel.querySelectorAll('[data-frs-step]').length, 4);
  assert.ok(panel.querySelectorAll('[data-frs-action="skip"]').length >= 1, 'Skip for now is visible');
  assert.deepEqual(d.calls.patches.map((p) => p.firstRunSetup.status), ['started']);
  assert.equal(panel.querySelector('[data-frs-step="server"]').dataset.frsDone, 'true');
  assert.equal(panel.querySelector('[data-frs-step="agents"]').dataset.frsDone, 'false');
  record('First sign-in: server running, no agent connected, no project yet', panel);
  d.window.close();
});

test('an existing user is not shown the panel; the guide opens as before', async () => {
  const config = { ...firstSignInConfig({ projects: { app: { path: 'D:/app', name: 'App' } } }), firstLaunchPath: 'returning' };
  const d = makeDashboard({ status: firstRunSetupStatusPayload(collectResult({ projects: 1 }), config) });
  let fallback = 0;
  d.api.openAfterFirstSignIn({ fallback: () => { fallback += 1; } });
  await flush();
  assert.equal(fallback, 1);
  assert.equal(d.panel(), null);
  assert.equal(d.calls.patches.length, 0);
  assert.equal(await d.api.maybeAutoOpen(), false, 'no automatic open on dashboard load either');
  assert.equal(d.panel(), null);
  d.window.close();
});

test('Connect calls the existing writer bridge and shows what it wrote, never a token', async () => {
  const before = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status: before, bridge: () => summarizeAgentConnect(fakeSyncResult()) });
  await d.api.open({ source: 'reopen' });
  d.setStatus(firstRunSetupStatusPayload(collectResult({ claudeConnected: true }), firstSignInConfig()));
  d.panel().querySelector('[data-frs-action="connect"][data-frs-agent="claude"]').click();
  await flush();
  assert.equal(d.calls.bridge, 1, 'existing writer invoked once');
  const html = d.panel().innerHTML;
  assert.ok(!html.includes(FAKE_TOKEN), 'no token in the panel');
  assert.ok(!/Bearer/i.test(html));
  const agents = stepText(d.panel(), 'agents');
  assert.match(agents, /Fully quit Claude Code and open it again\./);
  const row = d.panel().querySelector('[data-frs-agent-row="claude"]');
  assert.match(row.querySelector('details:not([open])').textContent, /\.claude\.json/);
  assert.match(d.panel().querySelector('[data-frs-agent-row="gemini"]').textContent, /Not installed/);
  assert.doesNotMatch(agents, /Not connected yet|entry added|Not found/);
  assert.equal(d.panel().querySelector('[data-frs-step="agents"]').dataset.frsDone, 'true');
  record('After pressing Connect (Claude Code now connected)', d.panel());
  d.window.close();
});

test('without the desktop bridge, Connect explains the terminal command instead', async () => {
  const d = makeDashboard({ status: firstRunSetupStatusPayload(collectResult({ serverUp: false }), firstSignInConfig()) });
  await d.api.open({ source: 'reopen' });
  assert.equal(d.panel().querySelector('[data-frs-action="connect"]'), null);
  assert.match(stepText(d.panel(), 'agents'), /orbit connect/);
  assert.match(stepText(d.panel(), 'server'), /not answering/);
  assert.match(stepText(d.panel(), 'server'), /How to fix: Open the Orbit app/);
  record('Server not answering, opened in a browser (no desktop bridge)', d.panel());
  d.window.close();
});

test('step 3 uses the existing project wizards; step 4 copies the example question', async () => {
  const status = firstRunSetupStatusPayload(collectResult({ claudeConnected: true }), firstSignInConfig());
  const d = makeDashboard({ status, bridge: () => summarizeAgentConnect(fakeSyncResult()) });
  await d.api.open({ source: 'reopen' });
  d.panel().querySelector('[data-frs-action="add-folder"]').click();
  d.panel().querySelector('[data-frs-action="new-project"]').click();
  assert.deepEqual(d.calls.wizard, ['import', 'new-project-wizard']);
  // The proof question also works for an empty folder.
  assert.doesNotMatch(stepText(d.panel(), 'repo'), /git history/i);
  assert.doesNotMatch(stepText(d.panel(), 'repo'), /coming later/);
  // The dashboard's live project list picks up the new project.
  d.window.state.statuses = [{ slug: 'my-app', name: 'My App', repositoryPath: 'D:\\code\\my-app' }];
  d.api.selectProject('my-app');
  assert.equal(d.panel().querySelector('[data-frs-step="repo"]').dataset.frsDone, 'true');
  assert.match(stepText(d.panel(), 'repo'), /…\\code\\my-app/);
  d.panel().querySelector('[data-frs-action="copy-question"]').click();
  await flush();
  assert.deepEqual(d.calls.copied, ['Using Orbit, list my projects and the folder each one is in.']);
  assert.match(stepText(d.panel(), 'prove'), /Copied/);
  record('Project added and question copied, waiting for the agent', d.panel());
  d.window.close();
});

test('Skip saves the flag and closes, and the taskbar reopens setup with Done gated', async () => {
  const status = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status });
  assert.equal(d.api.installTaskbarButton(), true);
  const setup = d.window.document.getElementById('first-run-setup-taskbar-link');
  assert.ok(setup, 'Setup button next to Guide');
  assert.equal(setup.previousElementSibling.textContent, 'Guide');

  await d.api.open({ source: 'reopen' });
  d.panel().querySelector('[data-frs-action="skip"]').click();
  await flush();
  assert.equal(d.panel(), null, 'skip closes');
  assert.equal(d.calls.patches.at(-1).firstRunSetup.status, 'skipped');
  assert.ok(d.calls.patches.at(-1).firstRunSetup.endedAt);

  setup.click();
  await flush();
  assert.ok(d.panel(), 'reopened from the taskbar');
  assert.equal(d.panel().querySelector('[data-frs-action="finish"]'), null);
  await d.api.finish();
  assert.ok(d.panel(), 'premature Done leaves setup open');
  assert.equal(d.calls.patches.at(-1).firstRunSetup.status, 'skipped');
  d.window.close();
});

test('dashboard sign-in hook hands first-time users to the panel and keeps the guide for others', () => {
  const helper = block(dashboardSource, 'function _firstLaunchLandOnDashboard', 'async function _firstLaunchContinueAfterSignedIn');
  const run = (isFirstTime, setupApi) => {
    const calls = [];
    const window = { orbitFirstRunSetup: setupApi ? { openAfterFirstSignIn: (opts) => { calls.push('setup'); setupApi(opts); } } : undefined };
    new Function('window', 'showOrbitGuideFromMain', 'openOnboardingQuickStartGuide', `${helper}; _firstLaunchLandOnDashboard(${JSON.stringify(isFirstTime)});`)(
      window, () => calls.push('guide'), () => calls.push('quickstart'),
    );
    return calls;
  };
  assert.deepEqual(run(true, () => {}), ['setup']);
  assert.deepEqual(run(true, ({ fallback }) => fallback()), ['setup', 'guide'], 'panel declines, guide opens');
  assert.deepEqual(run(false, () => {}), ['guide'], 'returning users keep the guide');
  assert.deepEqual(run(true, null), ['guide'], 'module missing: guide');
  const cont = block(dashboardSource, 'async function _firstLaunchContinueAfterSignedIn', 'window.firstLaunchChoose');
  assert.match(cont, /_firstLaunchLandOnDashboard\(isFirstTime\);/);
  const choose = block(dashboardSource, 'window.firstLaunchChoose = async function firstLaunchChoose', 'function _floUpdateConsentGate');
  assert.match(choose, /window\.dismissFirstLaunchOverlay\(\);\s*_firstLaunchLandOnDashboard\(isFirstTime\);/);
  assert.match(dashboardSource, /<script src="modules\/first-run-setup\.js"><\/script>/);
});

test('first run hides the history controls and project settings use the same import API', async () => {
  const status = firstRunSetupStatusPayload(collectResult({ claudeConnected: true }), firstSignInConfig());
  const d = makeDashboard({ status, statuses: [{ slug: 'my-app', name: 'My App', repositoryPath: 'D:\\code\\my-app' }] });
  const baseFetch = d.window.fetch;
  const historyCalls = [];
  let history = { ok: true, project: 'my-app', status: 'idle', text: 'Git history has not been imported for this project yet.' };
  d.window.fetch = async (url, init = {}) => {
    if (url === '/api/projects/my-app/git-history-import') {
      historyCalls.push(init.method || 'GET');
      if (init.method === 'POST') history = { ok: true, project: 'my-app', status: 'running', commits_processed: 1240, commits_considered: 2000, text: 'Importing history: 1,240 of 2,000 commits' };
      return { ok: true, status: init.method === 'POST' ? 202 : 200, json: async () => history };
    }
    return baseFetch(url, init);
  };
  await d.api.open({ source: 'reopen' });
  await flush();
  assert.doesNotMatch(stepText(d.panel(), 'repo'), /Import git history|has not been imported/);
  assert.deepEqual(historyCalls, []);
  const importer = d.window.orbitGitHistoryImport;
  assert.match((await importer.status('my-app')).text, /has not been imported/);
  assert.equal((await importer.start('my-app')).status, 'running');
  assert.deepEqual(historyCalls, ['GET', 'POST']);
  assert.match(dashboardSource, /id="psm-git-history-import"/);
  // The Import Project wizard hands its results over; build-only rows are filtered by the dashboard.
  assert.deepEqual([...d.window.orbitGitHistoryImport.startForResults([{ slug: 'my-app', ok: true }, { slug: 'broken', ok: false }])], ['my-app']);
  d.api.close();
  d.window.close();
});

test.after(() => {
  const out = join(root, '.orbit', 'tmp', 'first-run-steps.txt');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${dump.join('\n')}\n`, 'utf8');
});

// #8637 — on a real first run the decision read was aborted by the selected-
// workspace layer ("Workspace changed while the request was in flight") right
// after sign-in, and the new user got the old guide instead of this panel.
function abortFirstDecisionReads(d, failures) {
  const realFetch = d.window.fetch;
  let left = failures;
  d.window.fetch = async (url, init) => {
    if (url === '/api/first-run-setup/status?decisionOnly=1' && left > 0) {
      left -= 1;
      throw new d.window.DOMException('Workspace changed while the request was in flight', 'AbortError');
    }
    return realFetch(url, init);
  };
}

test('an aborted decision read right after sign-in is retried and the panel still opens', async () => {
  const status = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status });
  abortFirstDecisionReads(d, 1);
  let fallback = 0;
  d.api.openAfterFirstSignIn({ fallback: () => { fallback += 1; } });
  await new Promise((r) => setTimeout(r, 700));
  await flush();
  assert.equal(fallback, 0, 'the guide is not shown for one aborted read');
  assert.ok(d.panel(), 'panel shown after the retry');
  assert.deepEqual(d.calls.patches.map((p) => p.firstRunSetup.status), ['started']);
  d.window.close();
});

test('when the decision can never be read the guide still opens', async () => {
  const status = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status });
  abortFirstDecisionReads(d, 99);
  let fallback = 0;
  d.api.openAfterFirstSignIn({ fallback: () => { fallback += 1; } });
  await new Promise((r) => setTimeout(r, 1300));
  await flush();
  assert.equal(fallback, 1);
  assert.equal(d.panel(), null);
  assert.equal(d.calls.patches.length, 0);
  d.window.close();
});

test('proof names the selected agent and returned project without prompting for sharing during setup', async (t) => {
  const status = firstRunSetupStatusPayload(collectResult({ claudeConnected: true }), firstSignInConfig());
  const d = makeDashboard({ status, statuses: [{ slug: 'empty', name: 'Empty' }] });
  t.after(() => d.window.close());
  const baseFetch = d.window.fetch;
  let call = null;
  let prompts = 0;
  const choices = [];
  let poll;
  d.window.setInterval = (callback) => { poll = callback; return 1; };
  d.window.fetch = async (url, init) => {
    if (url.startsWith('/api/first-run-setup/status?proofSince=')) {
      assert.equal(new URL(url, d.window.location.href).searchParams.get('proofAgent'), 'claude');
      return { ok: true, json: async () => ({ call }) };
    }
    if (url === '/api/usage-sharing') { choices.push(JSON.parse(init.body)); return { ok: true }; }
    if (url === '/api/usage-sharing/prompt') return { ok: true, json: async () => ({ show: ++prompts === 1 }) };
    return baseFetch(url, init);
  };
  await d.api.open();
  const done = (id) => d.panel().querySelector('[data-frs-step="' + id + '"]').dataset.frsDone;
  assert.equal(done('agents'), 'false', 'preconfigured agents still require a choice');
  d.panel().querySelector('[data-frs-agent="claude"]').click();
  assert.equal(done('agents'), 'true');
  assert.equal(done('prove'), 'false');
  assert.match(d.panel().textContent, /Waiting for your agent…/);
  assert.deepEqual([...d.panel().querySelectorAll('.frs-instructions li')].map((item) => item.textContent), [
    'Fully quit Claude Code and open it again.', 'Paste this question.', 'Come back here. This page updates by itself.',
  ]);
  assert.match(d.panel().textContent, /3 of 4/);
  assert.equal(prompts, 0);
  assert.equal(d.panel().querySelector('.frs-btn-primary').dataset.frsAction, 'copy-question');
  call = { tool: 'orbit_list_projects', result: 'error' };
  poll();
  await flush();
  assert.equal(done('prove'), 'false');
  assert.match(stepText(d.panel(), 'prove'), /The project list could not be read/);
  assert.equal(prompts, 0);
  call = { ...call, result: 'ok', projectName: 'Returned project' };
  poll();
  await flush();
  assert.equal(done('prove'), 'true');
  assert.equal(d.panel().querySelector('[data-frs-proof-success]').textContent, "Claude Code just read your projects from Orbit. It's connected.");
  assert.match(stepText(d.panel(), 'prove'), /Project seen: Returned project/);
  assert.match(d.panel().querySelector('.frs-result').textContent, /orbit_list_projects/);
  assert.match(d.panel().textContent, /4 of 4/);
  assert.equal(prompts, 0);
  assert.equal(d.panel().querySelector('[data-frs-usage]'), null);
  d.panel().querySelector('[data-frs-action="finish"]').click();
  await flush();
  assert.equal(d.panel(), null);
  assert.equal(d.calls.patches.at(-1).firstRunSetup.status, 'finished');
  assert.equal(prompts, 0);
  assert.equal(d.window.document.querySelector('[data-frs-usage]'), null);
  await d.api.showUsageChoice();
  assert.ok(d.window.document.querySelector('[data-frs-usage]'));
  assert.deepEqual(choices, []);
  d.window.document.querySelector('[data-frs-action="usage-no"]').click();
  await flush();
  assert.deepEqual(choices, [{ enabled: false }]);
  assert.equal(d.window.document.querySelector('[data-frs-usage]'), null);
  call = null;
  await d.api.open();
  assert.equal(done('prove'), 'false', 'reopening requires fresh proof');
});

test('the first paint lists agents and to-do steps while the server check is compact', async (t) => {
  const status = firstRunSetupStatusPayload(collectResult(), firstSignInConfig());
  const d = makeDashboard({ status, bridge: () => null });
  t.after(() => d.window.close());
  const opening = d.api.open();
  const panel = d.panel();
  assert.deepEqual([...panel.querySelectorAll('.frs-agent strong')].map((el) => el.textContent), ['Claude Code', 'Codex', 'Gemini']);
  assert.match(panel.querySelector('.frs-agent').textContent, /Checking availability/);
  assert.match(panel.querySelector('.frs-btn-primary').textContent, /Checking…/);
  assert.equal(panel.querySelector('.frs-btn-primary').disabled, true);
  assert.equal(panel.querySelector('[data-frs-action="recheck"]'), null);
  for (const id of ['agents', 'repo', 'prove']) {
    assert.equal(panel.querySelector(`[data-frs-step="${id}"] .frs-badge`).textContent, 'To do');
  }
  const checkDetails = () => panel.querySelector('[data-frs-step="server"] .frs-step-body');
  assert.equal(checkDetails().textContent, '');
  await opening;
  assert.equal(checkDetails().textContent, '', 'successful checks stay on one line');
  d.setStatus(firstRunSetupStatusPayload(collectResult({ serverUp: false }), firstSignInConfig()));
  await d.api.recheck();
  assert.match(checkDetails().textContent, /not answering/);
  assert.ok(checkDetails().querySelector('[data-frs-action="recheck"]'));
});

test('the proof endpoint returns projects actually seen by the selected agent', async () => {
  const since = new Date().toISOString();
  const startedAt = Date.parse(since) + 1;
  let handle;
  mountFirstRunSetupRoutes({
    app: { get(_route, _guard, handler) { handle = handler; } },
    requireLocalhost() {},
  });
  const call = {
    clientName: 'codex-cli',
    startedAt,
    outcome: 'ok',
    result: { content: [{ type: 'text', text: JSON.stringify({ projects: [{ display_name: 'Proof Project', path: '/private/path' }] }) }] },
  };
  const read = async (proofAgent) => {
    const response = fakeRes();
    await handle({ query: { proofAgent, proofSince: since } }, response);
    assert.equal(response.statusCode, 200);
    return response.body.call;
  };
  rememberFirstRunProjectList({ ...call, tool: 'orbit_status' });
  assert.equal(await read('codex'), null);
  rememberFirstRunProjectList({ ...call, tool: 'orbit_list_projects' });
  assert.equal(await read('claude'), null);
  assert.deepEqual(await read('codex'), { projectName: 'Proof Project', tool: 'orbit_list_projects', result: 'ok' });
});
