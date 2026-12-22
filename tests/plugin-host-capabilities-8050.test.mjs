// #8050 — host capabilities added for the Reach plugin part 2:
//   plugin:openWindow (bridge), api.queuePrompt / api.getQueuedPrompt,
//   api.read/writeProjectContextFile, panel-only plugin tools, the
//   requiresHumanReceipt dispatch guard, and the optional structured
//   approval-popup presentation (with proof the classic card is unchanged).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import { createPluginBridge, buildPluginWindowRequest } from '../src/modules/plugin-bridge.js';
import {
  buildPluginPromptContent,
  interpretQueueResult,
  readPluginQueuedPrompt,
  metadataRequiresHumanReceipt,
} from '../src/plugins/plugin-queue.js';
import {
  initPluginLoader,
  resetPluginLoaderForTests,
  whenPluginsSettled,
  resolvePluginContextFile,
} from '../src/plugins/plugin-loader.js';
import { isAgentSessionOriginRow } from '../src/dispatch-approval-authority.js';
import {
  normalizeApprovalPresentation,
  buildApprovalPresentationCard,
} from '../src/modules/approval-presentation.js';
import {
  requireDestructiveOpApproval,
  listPendingDestructiveOps,
  respondToDestructiveOp,
} from '../src/destructive-op-gate.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(import.meta.url);

// ── plugin:openWindow ────────────────────────────────────────────────────────

test('openWindow only builds URLs for pages inside the requesting plugin folder', () => {
  const ok = buildPluginWindowRequest('orbit-reach', { page: 'editor.html', params: { seq: 'seq_1', mode: 'edit' } });
  assert.equal(ok.url, '/plugins/orbit-reach/editor.html?seq=seq_1&mode=edit');
  assert.equal(ok.features, 'width=1280,height=800');
  for (const page of ['../orbit-discord/panel.html', '/etc/passwd', 'https://evil.example/x.html', 'editor.js', 'a/../b.html', 'editor.html?x=1', '..\\x.html', '']) {
    assert.ok(buildPluginWindowRequest('orbit-reach', { page }).error, `refuses ${JSON.stringify(page)}`);
  }
  assert.ok(buildPluginWindowRequest('orbit-reach', { page: 'editor.html', params: { 'bad key': 'x' } }).error);
  assert.ok(buildPluginWindowRequest('orbit-reach', { page: 'editor.html', params: { x: { nested: 1 } } }).error);
  const clamped = buildPluginWindowRequest('orbit-reach', { page: 'editor.html', width: 99999, height: 10 });
  assert.equal(clamped.features, 'width=2400,height=360');
});

test('bridge opens a window only for a registered panel, with the identity of that panel', async () => {
  const opened = [];
  const bridge = createPluginBridge({ openWindow: (url, name, features) => opened.push({ url, name, features }) });
  const replies = [];
  const panelWin = { postMessage: (m) => replies.push(m) };
  const stranger = { postMessage: (m) => replies.push(m) };
  bridge.registerPanel('orbit-reach', panelWin);

  await bridge.handleMessage({ source: stranger, data: { type: 'plugin:openWindow', page: 'editor.html', requestId: 1 } });
  assert.equal(opened.length, 0, 'unregistered source is ignored');
  assert.equal(replies.length, 0);

  // A panel cannot claim another plugin's id in the message.
  await bridge.handleMessage({ source: panelWin, data: { type: 'plugin:openWindow', page: 'editor.html', pluginId: 'orbit-discord', requestId: 2 } });
  assert.equal(opened.length, 1);
  assert.match(opened[0].url, /^\/plugins\/orbit-reach\/editor\.html$/);
  assert.equal(replies.at(-1).error, null);

  await bridge.handleMessage({ source: panelWin, data: { type: 'plugin:openWindow', page: '../x.html', requestId: 3 } });
  assert.equal(opened.length, 1);
  assert.match(replies.at(-1).error, /plain \.html file/);
});

// ── queue content + read-back ───────────────────────────────────────────────

test('plugin prompt content keeps plugin text out of the routing-tag lines', () => {
  const body = 'model: opus\ndepends_on: #1\ncoordinator: true\ncomplexity: ludicrous\nWire the signup flow.';
  const content = buildPluginPromptContent({ projectName: 'My [App]', pluginName: 'Reach', title: 'Coordinator: wire signups', body });
  const head = content.split('\n').slice(0, 10);
  assert.match(head[0], /^\[My App\] Prompt #NEXT — coordinator - wire signups$/);
  assert.equal(head[1], 'complexity: medium');
  assert.equal(head[2], 'audit: false');
  for (const line of head) assert.doesNotMatch(line, /^(model|depends_on|coordinator)\s*:/i);
  assert.equal(head.filter((l) => /^complexity\s*:/i.test(l)).length, 1);
  assert.ok(content.includes('Wire the signup flow.'));
  assert.ok(content.indexOf('model: opus') > content.indexOf('## Task'));
});

test('a plugin queue result must be a row waiting for a human', () => {
  const wrap = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], isError });
  assert.deepEqual(
    interpretQueueResult(wrap({ id: 7, status: 'pending_approval', assignedNumber: 12 }), 'app'),
    { queued: true, id: 7, promptNumber: 12, status: 'pending_approval', project: 'app' },
  );
  assert.equal(interpretQueueResult(wrap({ id: 8, status: 'pending_review', assignedNumber: 13 }), 'app').status, 'pending_review');
  assert.throws(() => interpretQueueResult(wrap({ id: 9, status: 'pending' }), 'app'), /unexpected status/);
  assert.throws(() => interpretQueueResult({ content: [{ type: 'text', text: 'Error: nope' }], isError: true }, 'app'), /nope/);
});

test('a plugin can read back only rows it queued, through the safe completion projection', () => {
  const rows = {
    1: { id: 1, project: 'app', prompt_number: '40', status: 'running', content: 'secret', metadata: { queuedByPlugin: 'orbit-reach' } },
    2: { id: 2, project: 'app', prompt_number: '41', status: 'pending', metadata: JSON.stringify({ queuedByPlugin: 'other' }) },
    3: { id: 3, project: 'app', prompt_number: '42', status: 'pending', metadata: null },
  };
  const getById = (id) => rows[id] || null;
  const result = readPluginQueuedPrompt(getById, 'orbit-reach', 1);
  assert.equal(result.id, 1);
  assert.equal(result.project, 'app');
  assert.equal(result.promptNumber, '40');
  assert.equal(result.status, 'running');
  assert.equal(result.readbackVersion, 2);
  assert.equal(result.content, undefined);
  assert.equal(readPluginQueuedPrompt(getById, 'orbit-reach', 2), null);
  assert.equal(readPluginQueuedPrompt(getById, 'orbit-reach', 3), null);
  assert.equal(readPluginQueuedPrompt(getById, 'orbit-reach', 'x'), null);
});

test('orbit_queue_prompt forces a human wait and the receipt marker for plugin callers', () => {
  const src = readFileSync(join(REPO_ROOT, 'src/mcp-server.js'), 'utf8');
  assert.match(src, /needsApproval: pluginQueue \? true : config\.settings\?\.requireQueueApproval !== false/);
  assert.match(src, /const needsApproval = pluginQueue \? true : config\.settings\?\.requireQueueApproval !== false;/);
  assert.match(src, /queuedByPlugin: pluginQueue\.pluginId, requiresHumanReceipt: true/);
  // The option comes from the internal caller, never from tool arguments.
  assert.match(src, /options\?\.pluginQueue && typeof options\.pluginQueue\.pluginId === 'string'/);
  assert.doesNotMatch(src, /args\.pluginQueue/);
});

test('rows marked requiresHumanReceipt can never ride the auto-dispatch policy', () => {
  let Database;
  try { Database = req('better-sqlite3'); } catch { return; }
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, metadata TEXT); CREATE TABLE prompts_archive (id INTEGER PRIMARY KEY, metadata TEXT);');
    db.prepare('INSERT INTO prompts (id, metadata) VALUES (?, ?)').run(1, JSON.stringify({ queuedByPlugin: 'orbit-reach', requiresHumanReceipt: true }));
    db.prepare('INSERT INTO prompts (id, metadata) VALUES (?, ?)').run(2, JSON.stringify({ sourceNode: 'pc' }));
    db.prepare('INSERT INTO prompts_archive (id, metadata) VALUES (?, ?)').run(3, JSON.stringify({ requiresHumanReceipt: true }));
    assert.equal(isAgentSessionOriginRow(db, 1), true);
    assert.equal(isAgentSessionOriginRow(db, 2), false);
    assert.equal(isAgentSessionOriginRow(db, 3), true);
  } finally {
    db.close();
  }
  assert.equal(metadataRequiresHumanReceipt('{"requiresHumanReceipt":true}'), true);
  assert.equal(metadataRequiresHumanReceipt({ requiresHumanReceipt: 'yes' }), false);
});

// ── plugin API: queue-only, context files, panel-only tools ─────────────────

function writeTestPlugin(root, { contextFiles = ['reach.md'] } = {}) {
  const dir = join(root, 'plugins', 'cap-test');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    id: 'cap-test', name: 'Cap Test', version: '1.0.0', entry: 'index.js', permissions: [], config: [], contextFiles,
  }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(dir, 'index.js'), `
    module.exports = {
      activate(api) { globalThis.__capTestApi = api; },
      pluginTools: {
        listed_tool: { name: 'listed_tool', description: 'x', inputSchema: { type: 'object', properties: {}, required: [] }, handler: async () => ({ ok: 1 }) },
        panel_tool: { name: 'panel_tool', panelOnly: true, description: 'x', inputSchema: { type: 'object', properties: {}, required: [] }, handler: async () => ({ ok: 2 }) },
      },
    };`);
  return dir;
}

async function loadCapPlugin(hostExtra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'orbit-cap-8050-'));
  const emptyBundled = join(home, 'bundled');
  mkdirSync(emptyBundled, { recursive: true });
  writeTestPlugin(home);
  const projectDir = join(home, 'proj');
  mkdirSync(projectDir, { recursive: true });
  const registered = [];
  const routes = {};
  resetPluginLoaderForTests();
  delete globalThis.__capTestApi;
  initPluginLoader({
    app: { get() {}, post(path, ...handlers) { routes[path] = handlers.at(-1); }, delete() {}, use() {} },
    config: { projects: { app: { path: projectDir }, other: { path: join(home, 'other') } } },
    broadcastEvent() {},
    registerPluginTool(def) { registered.push(def.name); },
    ...hostExtra,
  }, { orbitHome: home, bundledDir: emptyBundled, awaitVaultReady: async () => ({ ok: true }), getSecret: () => null });
  await whenPluginsSettled(3000);
  return { home, projectDir, registered, routes, api: globalThis.__capTestApi };
}

test('plugin API can queue (through the host, as itself) but has no approve/cancel/edit capability', async () => {
  const calls = [];
  const { home, api } = await loadCapPlugin({
    async queuePluginPrompt(request) { calls.push(request); return { queued: true, id: 5, promptNumber: '9', status: 'pending_approval', project: request.project }; },
    getPluginQueuedPrompt(pluginId, id) { return { pluginId, id }; },
  });
  try {
    assert.ok(api, 'plugin activated');
    const result = await api.queuePrompt({ project: 'app', title: 'Wire\nsignups', body: 'Do the thing.' });
    assert.equal(result.status, 'pending_approval');
    assert.equal(calls[0].pluginId, 'cap-test');
    assert.equal(calls[0].title, 'Wire signups');
    assert.deepEqual(api.getQueuedPrompt(5), { pluginId: 'cap-test', id: 5 });
    assert.ok((await api.queuePrompt({ project: 'app', title: 't', body: '' })).error);
    for (const forbidden of ['approvePrompt', 'approve', 'cancelPrompt', 'cancel', 'editPrompt', 'launch', 'spawn', 'dispatch']) {
      assert.equal(api[forbidden], undefined, `api.${forbidden} must not exist`);
    }
  } finally {
    resetPluginLoaderForTests();
    rmSync(home, { recursive: true, force: true });
  }
});

test('queuePrompt reports cleanly when the host has no queue capability', async () => {
  const { home, api } = await loadCapPlugin();
  try {
    assert.match((await api.queuePrompt({ project: 'app', title: 't', body: 'b' })).error, /cannot queue/);
    assert.equal(api.getQueuedPrompt(1), null);
  } finally {
    resetPluginLoaderForTests();
    rmSync(home, { recursive: true, force: true });
  }
});

test('context files: only declared names, only inside the registered project, overwrite needs consent', async () => {
  const { home, projectDir, api } = await loadCapPlugin();
  try {
    assert.match(api.writeProjectContextFile('app', 'other.md', 'x').error, /not a context file/);
    assert.match(api.writeProjectContextFile('app', '../reach.md', 'x').error, /not a context file/);
    assert.match(api.writeProjectContextFile('nope', 'reach.md', 'x').error, /not registered/);
    assert.deepEqual(api.readProjectContextFile('app', 'reach.md'), { exists: false, path: 'context/reach.md', content: null });
    const first = api.writeProjectContextFile('app', 'reach.md', '# Reach\n');
    assert.equal(first.written, true);
    assert.equal(first.overwritten, false);
    assert.equal(readFileSync(join(projectDir, 'context', 'reach.md'), 'utf8'), '# Reach\n');
    assert.equal(api.writeProjectContextFile('app', 'reach.md', '# v2\n').exists, true);
    assert.equal(readFileSync(join(projectDir, 'context', 'reach.md'), 'utf8'), '# Reach\n', 'not overwritten without consent');
    assert.equal(api.writeProjectContextFile('app', 'reach.md', '# v2\n', { overwrite: true }).overwritten, true);
    assert.equal(api.readProjectContextFile('app', 'reach.md').content, '# v2\n');
    const escaping = resolvePluginContextFile('cap-test', { contextFiles: ['reach.md'] }, { config: { projects: { p: { path: projectDir, context_dir: '../../outside' } } } }, 'p', 'reach.md');
    assert.match(escaping.error, /escapes/);
  } finally {
    resetPluginLoaderForTests();
    rmSync(home, { recursive: true, force: true });
  }
});

test('panel-only tools stay off MCP but remain callable from the plugin panel route', async () => {
  const { home, registered, routes } = await loadCapPlugin();
  try {
    assert.deepEqual(registered, ['listed_tool']);
    const handler = routes['/api/plugins/:pluginId/call-tool'];
    assert.equal(typeof handler, 'function');
    let body = null;
    await handler({ params: { pluginId: 'cap-test' }, body: { tool: 'panel_tool', args: {} } }, { json(v) { body = v; }, status() { return this; } });
    assert.deepEqual(body, { ok: true, result: { ok: 2 } });
  } finally {
    resetPluginLoaderForTests();
    rmSync(home, { recursive: true, force: true });
  }
});

// ── approval popup presentation ─────────────────────────────────────────────

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  let i = source.indexOf('{', start);
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) break; }
  }
  return source.slice(start, i + 1);
}

function dashboardCardBuilder() {
  const html = readFileSync(join(REPO_ROOT, 'src/dashboard.html'), 'utf8');
  const fnSource = [extractFunction(html, '_destructiveOpBuildCard'), extractFunction(html, '_destructiveOpEscape')].join('\n');
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { runScripts: 'outside-only' });
  const { window } = dom;
  window.__responses = [];
  window.eval(`${fnSource}\nwindow.destructiveOpRespond = (id, approved) => window.__responses.push([id, approved]);\nwindow._destructiveOpBuildCard = _destructiveOpBuildCard;`);
  return window;
}

const legacyRequests = [
  { requestId: 'a1', operation: 'delete_file', description: 'Delete file: foo.js', details: { path: '/x/foo.js', size: 12 }, source: { origin: 'local', mcpSessionId: 's1' }, actionVerb: 'Delete', destructive: true, retryCount: 0 },
  { requestId: 'a2', operation: 'neon_query', description: 'Run write', details: { sql: 'DELETE FROM t', project: 'p' }, source: { origin: 'relay', clientName: 'codex' }, actionVerb: 'Run query', destructive: true, retryCount: 2 },
  { requestId: 'a3', operation: 'reach_activate_sequence', description: 'Activate Reach sequence "X"', details: { integration: 'Reach', warning: null }, source: { callerName: 'plugin:orbit-reach' }, actionVerb: 'Activate', destructive: true },
  { requestId: 'a4', operation: 'create_github_repo', description: 'Create repo', details: { presentation: { title: '' } }, actionVerb: 'Create', destructive: false },
];

test('requests without a presentation render exactly the classic card, presentation module loaded or not', () => {
  const win = dashboardCardBuilder();
  for (const request of legacyRequests) {
    delete win.OrbitApprovalPresentation;
    const before = win._destructiveOpBuildCard(request).outerHTML;
    win.OrbitApprovalPresentation = {
      normalize: normalizeApprovalPresentation,
      buildCard: (r, p, o) => buildApprovalPresentationCard(win.document, r, p, o),
    };
    const after = win._destructiveOpBuildCard(request).outerHTML;
    assert.equal(after, before, `classic card changed for ${request.operation}`);
    assert.doesNotMatch(after, /oap-card/);
  }
});

test('a request with a presentation renders the structured Reach card and answers through the responder', () => {
  const win = dashboardCardBuilder();
  win.OrbitApprovalPresentation = {
    normalize: normalizeApprovalPresentation,
    buildCard: (r, p, o) => buildApprovalPresentationCard(win.document, r, p, o),
  };
  const request = {
    requestId: 'r9',
    operation: 'reach_activate_sequence',
    actionVerb: 'Activate',
    requestedAt: '2026-10-06T14:42:00.000Z',
    source: { callerName: 'plugin:orbit-reach' },
    details: {
      integration: 'Reach',
      presentation: {
        title: 'Activate sequence "Onboarding v2"',
        sendsEmail: true,
        summaryLines: [['Emails', '4 emails over 9 days'], ['Recipients', '<img src=x onerror=alert(1)>'], ['bad'], 'nope'],
        warning: 'Also active on this tag: New user onboarding',
        requestLine: 'POST /v1/sequences/seq_2c9/activate',
        requestSubline: 'workspace ws_7Hq2kD9',
        approveLabel: 'Approve & activate',
        requestedBy: 'you · Reach panel',
        sourceLabel: 'Reach plugin',
        sourceIcon: 'reach-icon.png',
      },
    },
  };
  const card = win._destructiveOpBuildCard(request);
  assert.equal(card.dataset.presentation, 'true');
  assert.match(card.textContent, /Approval needed/);
  assert.match(card.textContent, /sends real email/);
  assert.match(card.textContent, /requested by you · Reach panel/);
  assert.match(card.textContent, /Approve & activate/);
  assert.equal(card.querySelectorAll('.oap-row').length, 2);
  assert.equal(card.querySelector('img[onerror]'), null, 'summary text is never parsed as HTML');
  assert.equal(card.querySelector('.oap-chip img').getAttribute('src'), '/plugins/orbit-reach/reach-icon.png');
  assert.match(card.querySelector('.oap-req').textContent, /POST \/v1\/sequences\/seq_2c9\/activate/);

  const buttons = [...card.querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => b.textContent.replace('check', '').trim()), ['Deny', 'Approve & activate']);
  buttons[0].click();
  card.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  card.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  card.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(JSON.parse(JSON.stringify(win.__responses)), [['r9', false], ['r9', false], ['r9', true]]);

  // No sendsEmail → no red pill; an icon outside the plugin's own folder is dropped.
  const quiet = normalizeApprovalPresentation({ details: { presentation: { title: 'T', sourceIcon: '../../x.png' } }, source: { callerName: 'plugin:orbit-reach' } });
  assert.equal(quiet.sendsEmail, false);
  assert.equal(quiet.sourceIcon, null);
  assert.equal(normalizeApprovalPresentation({ details: { presentation: { title: 'T', sourceIcon: 'x.png' } }, source: { callerName: 'mcp' } }).sourceIcon, null);
});

test('presentation never splits or merges approval identities', async () => {
  const base = { operation: 'reach_resume_sequence', description: 'Resume', source: { callerName: 'plugin:test-8050' } };
  const first = requireDestructiveOpApproval({ ...base, details: { target: 'seq_8050', presentation: { title: 'A' } } });
  const second = requireDestructiveOpApproval({ ...base, details: { target: 'seq_8050', presentation: { title: 'B' } } });
  const pending = listPendingDestructiveOps().filter((r) => r.details && r.details.target === 'seq_8050');
  assert.equal(pending.length, 1, 'same arguments share one card');
  assert.equal(pending[0].retryCount, 1);
  respondToDestructiveOp(pending[0].requestId, true);
  assert.deepEqual(await first, { approved: true, reason: 'approved' });
  assert.deepEqual(await second, { approved: true, reason: 'approved' });
});

test('approval-presentation module is loaded by the dashboard', () => {
  const html = readFileSync(join(REPO_ROOT, 'src/dashboard.html'), 'utf8');
  assert.match(html, /<script type="module" src="modules\/approval-presentation\.js"><\/script>/);
  assert.ok(existsSync(join(REPO_ROOT, 'src/modules/approval-presentation.js')));
});
