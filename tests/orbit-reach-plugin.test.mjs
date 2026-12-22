import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  initPluginLoader,
  resetPluginLoaderForTests,
  getLoadedPlugins,
  whenPluginsSettled,
} from '../src/plugins/plugin-loader.js';
import { KNOWN_DESTRUCTIVE_OPS } from '../src/destructive-op-gate.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_DIR = join(REPO_ROOT, 'defaults', 'plugins');
const PLUGIN_DIR = join(BUNDLED_DIR, 'orbit-reach');
const req = createRequire(join(REPO_ROOT, 'src/plugins/plugin-loader.js'));
const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'manifest.json'), 'utf8'));

function freshPlugin() {
  for (const file of ['index.js', 'reach-client.js', 'signup-snippets.js']) {
    try { delete req.cache[req.resolve(join(PLUGIN_DIR, file))]; } catch { /* not loaded */ }
  }
  return req(join(PLUGIN_DIR, 'index.js'));
}

function fakeApi({ secrets = {}, approval = { approved: true } } = {}) {
  const approvals = [];
  return {
    approvals,
    getSecret: (key) => secrets[key] ?? null,
    setSecret() {},
    log() {},
    showToast() {},
    onEvent() {},
    getProjects: () => [],
    async requestApproval(request) { approvals.push(request); return approval; },
  };
}

/** Stub global fetch with a Reach MCP endpoint that answers by tool name. */
function stubReach(responses) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.Authorization, name: body.params.name, args: body.params.arguments });
    const answer = responses[body.params.name];
    const payload = typeof answer === 'function' ? answer(body.params.arguments) : answer;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: payload }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });

test('manifest declares every exported tool and only registered approval operations', () => {
  for (const field of ['id', 'name', 'version', 'entry', 'permissions', 'config']) {
    assert.notEqual(manifest[field], undefined, `manifest missing ${field}`);
  }
  assert.equal(manifest.id, 'orbit-reach');
  assert.equal(JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).type, 'commonjs');
  const plugin = freshPlugin();
  assert.equal(manifest.version, '1.4.0');
  assert.deepEqual(Object.keys(plugin.pluginTools).filter((k) => !plugin.pluginTools[k].panelOnly).sort(), [...manifest.mcp.tools].sort());
  assert.deepEqual(Object.keys(plugin.pluginTools).filter((k) => plugin.pluginTools[k].panelOnly).sort(), [...manifest.panelTools].sort());
  assert.deepEqual(manifest.contextFiles, ['reach.md']);
  for (const [name, def] of Object.entries(plugin.pluginTools)) {
    assert.equal(def.name, name);
    assert.equal(def.inputSchema.type, 'object');
    assert.ok(Array.isArray(def.inputSchema.required), `${name} required[]`);
    assert.equal(typeof def.isListed, 'function', `${name} must be opt-in listed`);
  }
  for (const op of manifest.approvalOperations) {
    assert.ok(KNOWN_DESTRUCTIVE_OPS[op], `${op} must be a registered destructive op`);
    assert.equal(KNOWN_DESTRUCTIVE_OPS[op].destructive, true);
  }
});

test('tools stay hidden until a Reach API key is saved', () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi());
  assert.equal(plugin.pluginTools.reach_list_sequences.isListed(), false);

  const connected = freshPlugin();
  connected.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  assert.equal(connected.pluginTools.reach_list_sequences.isListed(), true);
});

test('read tools call Reach MCP with the saved key and return its data', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const reach = stubReach({ get_sequence_stats: ok({ sequenceId: 's1', steps: [] }) });
  try {
    const result = await plugin.pluginTools.reach_sequence_stats.handler({ sequenceId: 's1' });
    assert.deepEqual(result, { sequenceId: 's1', steps: [] });
    assert.equal(reach.calls[0].url, 'https://www.studioanchor.app/api/mcp');
    assert.equal(reach.calls[0].auth, 'Bearer dk_test_key');
    assert.deepEqual(reach.calls[0].args, { sequenceId: 's1' });
  } finally {
    reach.restore();
  }
});

test('Reach tool errors and missing keys come back as model-visible errors', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const reach = stubReach({
    get_sequence: { content: [{ type: 'text', text: 'Error: Sequence not found.' }], isError: true },
  });
  try {
    assert.deepEqual(await plugin.pluginTools.reach_get_sequence.handler({ sequenceId: 'nope' }), {
      error: 'Sequence not found.',
    });
    assert.match((await plugin.pluginTools.reach_get_sequence.handler({})).error, /"sequenceId" is required/);
  } finally {
    reach.restore();
  }

  const disconnected = freshPlugin();
  disconnected.activate(fakeApi());
  assert.match((await disconnected.pluginTools.reach_list_sequences.handler({})).error, /not connected/);
  assert.equal((await disconnected.pluginTools.reach_status.handler({})).connected, false);
});

test('activation refuses without confirmed:true and never calls Reach', async () => {
  const plugin = freshPlugin();
  const api = fakeApi({ secrets: { API_KEY: 'dk_test_key' } });
  plugin.activate(api);
  const reach = stubReach({});
  try {
    const result = await plugin.pluginTools.reach_activate_sequence.handler({ sequenceId: 's1' });
    assert.equal(result.needsConfirmation, true);
    assert.equal(reach.calls.length, 0);
    assert.equal(api.approvals.length, 0);
  } finally {
    reach.restore();
  }
});

test('activation commits only after the Orbit approval popup approves', async () => {
  const prepared = ok({
    confirmationToken: 'tok-1',
    expiresAt: '2026-10-05T00:05:00Z',
    sequence: { id: 's1', name: 'Getting started', triggerType: 'tag_added', triggerTagName: 'orbit-new-user', emailStepCount: 6 },
    warning: 'Activating starts emailing every contact who is newly tagged.',
  });

  const approvedPlugin = freshPlugin();
  const approvedApi = fakeApi({ secrets: { API_KEY: 'dk_test_key' } });
  approvedPlugin.activate(approvedApi);
  let reach = stubReach({ prepare_activate_sequence: prepared, commit_activate_sequence: ok({ ok: true }) });
  try {
    const result = await approvedPlugin.pluginTools.reach_activate_sequence.handler({ sequenceId: 's1', confirmed: true });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(reach.calls.map((c) => c.name).filter((n) => /^(prepare|commit)_/.test(n)), ['prepare_activate_sequence', 'commit_activate_sequence']);
    assert.deepEqual(reach.calls.at(-1), { ...reach.calls.at(-1), name: 'commit_activate_sequence', args: { confirmationToken: 'tok-1', confirm: true } });
    assert.equal(approvedApi.approvals[0].operation, 'reach_activate_sequence');
    assert.match(approvedApi.approvals[0].description, /Getting started.*orbit-new-user/);
  } finally {
    reach.restore();
  }

  const rejectedPlugin = freshPlugin();
  rejectedPlugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' }, approval: { approved: false, reason: 'rejected' } }));
  reach = stubReach({ prepare_activate_sequence: prepared, commit_activate_sequence: ok({ ok: true }) });
  try {
    const result = await rejectedPlugin.pluginTools.reach_activate_sequence.handler({ sequenceId: 's1', confirmed: true });
    assert.equal(result.rejected, true);
    assert.deepEqual(reach.calls.map((c) => c.name).filter((n) => /^(prepare|commit)_/.test(n)), ['prepare_activate_sequence']);
  } finally {
    reach.restore();
  }
});

test('the node signup snippet signs exactly the body it sends', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key', WORKSPACE_ID: 'org_123' } }));
  const wiring = await plugin.pluginTools.reach_wire_signup.handler({ tag: 'app-new-user', source: 'demo-signup' });
  assert.equal(wiring.workspaceId, 'org_123');
  assert.equal(wiring.ingestUrl, 'https://www.studioanchor.app/api/contacts/ingest');
  assert.equal(JSON.stringify(wiring).includes('dk_test_key'), false, 'must never echo the API key');

  const dir = mkdtempSync(join(tmpdir(), 'orbit-reach-snippet-'));
  const file = join(dir, 'reach.js');
  writeFileSync(file, wiring.code.source);
  const previous = { org: process.env.REACH_ORG_ID, secret: process.env.REACH_WEBHOOK_SECRET };
  process.env.REACH_ORG_ID = 'org_123';
  process.env.REACH_WEBHOOK_SECRET = 'whsec_test';
  try {
    const sent = [];
    const { notifyReachNewUser } = req(file);
    const result = await notifyReachNewUser({ email: 'new@example.test' }, {
      fetchImpl: async (url, init) => { sent.push(init); return new Response('{}', { status: 200 }); },
    });
    assert.deepEqual(result, { ok: true });
    const body = sent[0].body;
    assert.deepEqual(JSON.parse(body), {
      orgId: 'org_123', email: 'new@example.test', source: 'demo-signup', marketingOptIn: false, tags: ['app-new-user'],
    });
    assert.equal(sent[0].headers['X-DanceOS-Signature'], createHmac('sha256', 'whsec_test').update(body).digest('hex'));
  } finally {
    process.env.REACH_ORG_ID = previous.org;
    process.env.REACH_WEBHOOK_SECRET = previous.secret;
    if (previous.org === undefined) delete process.env.REACH_ORG_ID;
    if (previous.secret === undefined) delete process.env.REACH_WEBHOOK_SECRET;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows temp lock */ }
  }
});

test('loader registers orbit-reach tools as opt-in', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-reach-loader-'));
  const registered = [];
  resetPluginLoaderForTests();
  initPluginLoader({
    app: { get() {}, post() {}, delete() {}, use() {} },
    config: { projects: {} },
    broadcastEvent() {},
    registerPluginTool(def) { registered.push(def); },
  }, {
    orbitHome: home,
    bundledDir: BUNDLED_DIR,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  try {
    await whenPluginsSettled(3000);
    const live = getLoadedPlugins().find((p) => p.id === 'orbit-reach');
    assert.ok(live, 'orbit-reach must load');
    assert.equal(live.status, 'loaded');
    const names = registered.map((d) => d.name);
    for (const name of manifest.mcp.tools) assert.ok(names.includes(name), `${name} not registered`);
    for (const name of manifest.panelTools) assert.equal(names.includes(name), false, `${name} is panel-only and must not reach MCP`);
    for (const def of registered.filter((d) => d.name.startsWith('reach_'))) {
      assert.equal(typeof def.isListed, 'function', `${def.name} must carry isListed`);
    }
  } finally {
    resetPluginLoaderForTests();
    try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows temp lock */ }
  }
});

test('plugin approval requests are limited to manifest-declared operations', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-approval-loader-'));
  const bundled = join(home, 'bundled');
  const probeDir = join(bundled, 'approval-probe');
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(probeDir, 'manifest.json'), JSON.stringify({
    id: 'approval-probe', name: 'Probe', version: '1.0.0', entry: 'index.js',
    permissions: [], config: [], approvalOperations: ['reach_resume_sequence'],
  }));
  writeFileSync(join(probeDir, 'index.js'),
    "module.exports = { activate(api) { globalThis.__approvalProbeApi = api; } };");
  const gateCalls = [];
  resetPluginLoaderForTests();
  initPluginLoader({
    app: { get() {}, post() {}, delete() {}, use() {} },
    config: { projects: {} },
    broadcastEvent() {},
    registerPluginTool() {},
    async requireDestructiveOpApproval(request) { gateCalls.push(request); return { approved: true, reason: 'approved' }; },
  }, {
    orbitHome: home,
    bundledDir: bundled,
    awaitVaultReady: async () => ({ ok: true }),
    getSecret: () => null,
  });
  try {
    await whenPluginsSettled(3000);
    const api = globalThis.__approvalProbeApi;
    assert.ok(api, 'probe plugin must activate');
    assert.deepEqual(
      await api.requestApproval({ operation: 'neon_query', description: 'x' }),
      { approved: false, reason: 'undeclared_operation' },
    );
    assert.equal(gateCalls.length, 0, 'undeclared operation must never reach the gate');
    const approved = await api.requestApproval({ operation: 'reach_resume_sequence', description: 'Resume S', details: { a: 1 } });
    assert.equal(approved.approved, true);
    assert.equal(gateCalls.length, 1);
    assert.equal(gateCalls[0].operation, 'reach_resume_sequence');
    assert.equal(gateCalls[0].source.callerName, 'plugin:approval-probe');
  } finally {
    delete globalThis.__approvalProbeApi;
    resetPluginLoaderForTests();
    try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows temp lock */ }
  }
});

test('sequence stats forwards an optional range and nothing else', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const reach = stubReach({ get_sequence_stats: ok({ sequenceId: 's1', range: '30d', steps: [] }) });
  try {
    await plugin.pluginTools.reach_sequence_stats.handler({ sequenceId: 's1', range: '30d', extra: 'x' });
    await plugin.pluginTools.reach_sequence_stats.handler({ sequenceId: 's1' });
    assert.deepEqual(reach.calls.map((c) => c.args), [{ sequenceId: 's1', range: '30d' }, { sequenceId: 's1' }]);
    assert.deepEqual(plugin.pluginTools.reach_sequence_stats.inputSchema.properties.range.enum, ['7d', '30d', 'all']);
  } finally {
    reach.restore();
  }
});

test('signup activity defaults to the saved SIGNUP_SOURCE and lets a caller override it', async () => {
  const activity = { source: 'tidepool-web', lastContactAt: '2026-10-05T10:00:00.000Z', countLast24h: 3, total: 40 };
  const saved = freshPlugin();
  saved.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key', SIGNUP_SOURCE: 'tidepool-web' } }));
  let reach = stubReach({ get_signup_activity: ok(activity) });
  try {
    assert.deepEqual(await saved.pluginTools.reach_signup_activity.handler({}), activity);
    await saved.pluginTools.reach_signup_activity.handler({ source: ' other-app ' });
    assert.deepEqual(reach.calls.map((c) => [c.name, c.args]), [
      ['get_signup_activity', { source: 'tidepool-web' }],
      ['get_signup_activity', { source: 'other-app' }],
    ]);
  } finally {
    reach.restore();
  }

  const unsaved = freshPlugin();
  unsaved.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  reach = stubReach({ get_signup_activity: ok(activity) });
  try {
    await unsaved.pluginTools.reach_signup_activity.handler({});
    assert.deepEqual(reach.calls[0].args, {});
    assert.equal(unsaved.pluginTools.reach_signup_activity.isListed(), true);
  } finally {
    reach.restore();
  }
});

test('reach_status shows the workspace and recognisable hints but never a secret value', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: {
    API_KEY: 'dk_k3y_mid_9fQ2', WORKSPACE_ID: 'cmg1workspace', SIGNING_SECRET: 'sigmidval-a71c',
  } }));
  const reach = stubReach({ get_org_summary: ok({ name: 'Tidepool', contactCount: 2418, recentCampaigns: [] }) });
  try {
    const status = await plugin.pluginTools.reach_status.handler({});
    assert.equal(status.connected, true);
    assert.equal(status.workspaceId, 'cmg1workspace');
    assert.equal(status.apiKeyHint, 'dk_…9fQ2');
    assert.equal(status.signingSecretHint, '…a71c');
    assert.equal(status.summary.name, 'Tidepool');
    const text = JSON.stringify(status);
    assert.equal(text.includes('k3y_mid'), false);
    assert.equal(text.includes('sigmidval'), false);
  } finally {
    reach.restore();
  }
});

test('the panel is self-contained, uses Orbit fonts, and keeps to the real Reach credential formats', () => {
  const panelFiles = ['panel.html', 'panel.css', 'panel.js', 'editor.html', 'editor.css', 'editor.js'].map((f) => readFileSync(join(PLUGIN_DIR, f), 'utf8'));
  const all = panelFiles.join('\n');
  assert.match(panelFiles[0], /\/vendor\/fonts\/fonts\.css/);
  assert.doesNotMatch(all, /fonts\.googleapis|fonts\.gstatic|https?:\/\/unpkg|cdn\./);
  assert.doesNotMatch(all, /rk_live_|whsec_|\bws_[A-Za-z0-9…]/);
  assert.doesNotMatch(all, /orbit:approval-request/);
  assert.match(all, /dk_…/);
  assert.match(all, /Connect your app\\?'s signups/);
  for (const tool of all.match(/callTool\('([a-z_]+)'/g) || []) {
    const name = tool.slice("callTool('".length, -1);
    assert.ok(manifest.mcp.tools.includes(name) || manifest.panelTools.includes(name), `panel calls undeclared tool ${name}`);
  }
  assert.ok(readFileSync(join(PLUGIN_DIR, 'reach-icon.png')).length > 1000);
});

// ── #8050 — Reach panel part 2 ──────────────────────────────────────────────

const SEQ_DETAIL = ok({ sequence: {
  id: 's1', name: 'Getting started', status: 'draft', triggerType: 'tag_added', triggerTagName: 'app-new-user',
  steps: [
    { index: 0, kind: 'email', subject: 'Welcome', bodyHtml: '<p>Hi</p>' },
    { index: 1, kind: 'wait', waitValue: 2, waitUnit: 'day' },
    { index: 2, kind: 'email', subject: 'Tips', bodyHtml: '<p>Tips</p>' },
  ],
} });
const PREPARED = ok({ confirmationToken: 'tok-9', sequence: { id: 's1', name: 'Getting started', triggerType: 'tag_added', triggerTagName: 'app-new-user', emailStepCount: 2 }, warning: 'w' });

test('approval carries a structured presentation built from Reach data; panel and agent callers are labelled apart', async () => {
  const responses = {
    prepare_activate_sequence: PREPARED,
    commit_activate_sequence: ok({ ok: true }),
    get_sequence: SEQ_DETAIL,
    list_senders: ok({ senders: [{ name: 'Sam', address: 'sam@tidepool.dev', isDefault: true }] }),
    list_tags: ok({ tags: [{ name: 'app-new-user', contactCount: 1284 }] }),
    list_sequences: ok({ sequences: [{ id: 's9', name: 'Old onboarding', status: 'active', triggerTagName: 'app-new-user' }] }),
  };
  const plugin = freshPlugin();
  const api = fakeApi({ secrets: { API_KEY: 'dk_test_key', WORKSPACE_ID: 'cmg1ws' } });
  plugin.activate(api);
  const reach = stubReach(responses);
  try {
    assert.deepEqual(await plugin.pluginTools.reach_panel_commit.handler({ action: 'activate', sequenceId: 's1' }), { ok: true });
    await plugin.pluginTools.reach_activate_sequence.handler({ sequenceId: 's1', confirmed: true });
    const [fromPanel, fromAgent] = api.approvals;
    const pres = fromPanel.details.presentation;
    assert.equal(pres.title, 'Activate sequence "Getting started"');
    assert.equal(pres.sendsEmail, true);
    assert.equal(pres.approveLabel, 'Approve & activate');
    assert.equal(pres.requestedBy, 'you · Reach panel');
    assert.equal(fromAgent.details.presentation.requestedBy, 'an agent · reach_activate_sequence');
    const lines = Object.fromEntries(pres.summaryLines);
    assert.match(lines.Emails, /2 emails over about 2 days/);
    assert.match(lines.Recipients, /newly tagged app-new-user.*1,284/);
    assert.equal(lines['Sent as'], 'Sam <sam@tidepool.dev>');
    assert.match(pres.warning, /Old onboarding/);
    assert.match(pres.requestSubline, /workspace cmg1ws/);
    // Fingerprint inputs: the target, and a per-attempt digest so a denial never locks out a later retry.
    assert.equal(fromPanel.details.target, 's1');
    assert.match(fromPanel.details.attempt, /^[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(api.approvals).includes('dk_test_key'), false);
  } finally {
    reach.restore();
  }
});

test('the panel commit tool still needs Orbit approval and is never offered to agents', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' }, approval: { approved: false, reason: 'rejected' } }));
  const reach = stubReach({ prepare_resume_sequence: PREPARED, get_sequence: SEQ_DETAIL, list_senders: ok({ senders: [] }) });
  try {
    const result = await plugin.pluginTools.reach_panel_commit.handler({ action: 'resume', sequenceId: 's1' });
    assert.equal(result.rejected, true);
    assert.equal(reach.calls.some((c) => /^commit_/.test(c.name)), false);
    assert.match((await plugin.pluginTools.reach_panel_commit.handler({ action: 'delete', sequenceId: 's1' })).error, /Unknown action/);
  } finally {
    reach.restore();
  }
  for (const name of ['reach_panel_commit', 'reach_send_test', 'reach_upload_image', 'reach_queue_agent_prompt', 'reach_save_brief']) {
    assert.equal(plugin.pluginTools[name].panelOnly, true, `${name} must be panel-only`);
  }
  assert.equal(plugin.pluginTools.reach_preview_email.panelOnly, undefined, 'preview is a normal read tool');
});

test('preview and send-test forward only their own fields to Reach', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const reach = stubReach({
    preview_sequence_email: ok({ subject: 'Hi', html: '<html></html>' }),
    send_test_sequence_email: ok({ sent: true, to: 'sam@tidepool.dev', remainingThisHour: 9 }),
  });
  try {
    await plugin.pluginTools.reach_preview_email.handler({ sequenceId: 's1', subject: 'Hi', bodyHtml: '<p>x</p>', sampleVars: { first_name: 'Maya' }, toEmail: 'x@y.z' });
    await plugin.pluginTools.reach_send_test.handler({ sequenceId: 's1', stepIndex: 0, toEmail: 'sam@tidepool.dev', contactId: 'c1' });
    assert.deepEqual(reach.calls.map((c) => [c.name, c.args]), [
      ['preview_sequence_email', { sequenceId: 's1', subject: 'Hi', bodyHtml: '<p>x</p>', sampleVars: { first_name: 'Maya' } }],
      ['send_test_sequence_email', { sequenceId: 's1', stepIndex: 0, toEmail: 'sam@tidepool.dev' }],
    ]);
    assert.match((await plugin.pluginTools.reach_send_test.handler({ sequenceId: 's1' })).error, /"toEmail" is required/);
  } finally {
    reach.restore();
  }
});

test('image upload accepts only real PNG/JPEG/WebP bytes up to 3 MB', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const reach = stubReach({ upload_image_asset: ok({ id: 'a1', url: 'https://cdn.example/a1.jpg' }) });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
  try {
    assert.equal((await plugin.pluginTools.reach_upload_image.handler({ filename: 't.jpg', contentType: 'image/jpeg', dataBase64: jpeg })).url, 'https://cdn.example/a1.jpg');
    assert.match((await plugin.pluginTools.reach_upload_image.handler({ filename: 't.png', contentType: 'image/png', dataBase64: jpeg })).error, /not a PNG/);
    assert.match((await plugin.pluginTools.reach_upload_image.handler({ filename: 't.svg', contentType: 'image/svg+xml', dataBase64: jpeg })).error, /PNG, JPEG or WebP/);
    const big = Buffer.alloc(3 * 1024 * 1024 + 1, 0); big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff;
    assert.match((await plugin.pluginTools.reach_upload_image.handler({ filename: 'b.jpg', contentType: 'image/jpeg', dataBase64: big.toString('base64') })).error, /larger than 3 MB/);
    assert.equal(reach.calls.length, 1);
  } finally {
    reach.restore();
  }
});

test('send to an agent uses the queue-only host capability; brief saving never writes secrets', async () => {
  const queued = [];
  const writes = [];
  const fixtureKey = ['dk', 'fixture', 'value', '123'].join('_');
  const fixtureSigning = ['fixture', 'signing', 'value'].join('-');
  const plugin = freshPlugin();
  plugin.activate({
    ...fakeApi({ secrets: { API_KEY: fixtureKey, SIGNING_SECRET: fixtureSigning } }),
    getProjects: () => [{ slug: 'app', name: 'My App', path: '/x/app' }, { slug: 'np', name: null, path: null }],
    async queuePrompt(request) { queued.push(request); return { queued: true, id: 12, promptNumber: '77', status: 'pending_approval', project: request.project }; },
    getQueuedPrompt: (id) => ({ id, project: 'app', promptNumber: '77', status: 'running' }),
    readProjectContextFile: (project, name) => ({ exists: project === 'app', path: 'context/' + name, content: '# old' }),
    writeProjectContextFile: (project, name, content, opts) => { writes.push({ project, name, content, opts }); return { written: true, path: 'context/' + name }; },
  });
  const projects = await plugin.pluginTools.reach_projects.handler({});
  assert.deepEqual(projects, { projects: [{ slug: 'app', name: 'My App', hasBrief: true }] });
  const q = await plugin.pluginTools.reach_queue_agent_prompt.handler({ project: 'app', title: 'Wire signups', body: 'Do it.' });
  assert.equal(q.status, 'pending_approval');
  assert.deepEqual(queued, [{ project: 'app', title: 'Wire signups', body: 'Do it.' }]);
  assert.deepEqual(await plugin.pluginTools.reach_queued_prompt_status.handler({ id: 12 }), { found: true, id: 12, project: 'app', promptNumber: '77', status: 'running' });
  assert.match((await plugin.pluginTools.reach_save_brief.handler({ project: 'app', content: 'key: ' + fixtureKey })).error, /secret value/);
  assert.match((await plugin.pluginTools.reach_save_brief.handler({ project: 'app', content: 'x ' + fixtureSigning })).error, /secret value/);
  assert.equal(writes.length, 0);
  await plugin.pluginTools.reach_save_brief.handler({ project: 'app', content: '# brief', overwrite: true });
  assert.deepEqual(writes, [{ project: 'app', name: 'reach.md', content: '# brief', opts: { overwrite: true } }]);
});

test('the editor is a second page in the plugin folder, renders previews script-free, and opens through the bridge', () => {
  const editor = readFileSync(join(PLUGIN_DIR, 'editor.js'), 'utf8');
  const panel = readFileSync(join(PLUGIN_DIR, 'panel.js'), 'utf8');
  assert.match(readFileSync(join(PLUGIN_DIR, 'editor.html'), 'utf8'), /<script src="editor\.js"><\/script>/);
  // The preview iframe may never run scripts.
  assert.match(editor, /h\('iframe', \{ sandbox: 'allow-same-origin'/);
  assert.doesNotMatch(editor, /allow-scripts/);
  assert.match(panel, /type: 'plugin:openWindow', page: 'editor\.html'/);
  // No Part 1 open-in-browser stand-ins remain for editing a sequence.
  assert.doesNotMatch(panel, /openExternal\(reachUrl\('\/sequences\/' \+/);
  assert.match(panel, /'Send to an agent'/);
  assert.match(panel, /Save as REACH\.md in project/);
  // Activate from the editor goes through the same approval path as the panel.
  assert.match(editor, /callTool\('reach_panel_commit', \{ action: 'activate'/);
});

test('a Reach plan gate (trial ended) comes back with its code and the upgrade link, and the 401 names Connect Orbit', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_test_key' } }));
  const original = globalThis.fetch;
  let status = 200;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (status === 401) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      error: {
        code: -32003,
        message: "Building and starting sequences needs Reach Studio or Pro, or the 14-day trial.",
        data: { code: 'PLAN_GATE_SEQUENCES' },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const gated = await plugin.pluginTools.reach_draft_sequence.handler({
      name: 'Welcome', triggerType: 'manual', steps: [{ kind: 'email', subject: 'Hi', bodyHtml: '<p>Hi</p>' }],
    });
    assert.equal(gated.code, 'PLAN_GATE_SEQUENCES');
    assert.equal(gated.upgradeUrl, 'https://www.studioanchor.app/reach/billing');
    assert.match(gated.error, /Studio or Pro/);
    assert.match(gated.error, /Upgrade at https:\/\/www\.studioanchor\.app\/reach\/billing/);

    status = 401;
    const rejected = await plugin.pluginTools.reach_list_sequences.handler({});
    assert.match(rejected.error, /rejected the API key/);
    assert.match(rejected.error, /Settings → API → Connect Orbit/);
  } finally {
    globalThis.fetch = original;
  }
});

test('connect copy points at Orbit keys on any plan, not Pro-only API keys', () => {
  const panel = readFileSync(join(PLUGIN_DIR, 'panel.js'), 'utf8');
  assert.equal(manifest.config.find((c) => c.key === 'API_KEY').label, 'Reach Orbit key');
  assert.match(panel, /Create Orbit key/);
  assert.doesNotMatch(panel, /Keys need the Pro plan|on the Pro plan can create one|needs the Pro plan for API keys/);
  assert.match(panel, /err\.result\.code === 'PLAN_GATE_SEQUENCES'/);
});

// ── #8118 — confirm the workspace before saving, switch from the header ─────

test('reach_check_key reads only the pending key, reports its workspace, and saves nothing', async () => {
  const plugin = freshPlugin();
  const writes = [];
  const api = fakeApi({ secrets: { API_KEY: 'dk_fake_current_AAAA', PENDING_API_KEY: 'dk_fake_pending_BBBB' } });
  api.setSecret = (...a) => { writes.push(a); };
  plugin.activate(api);
  const reach = stubReach({
    get_org_summary: ok({ id: 'ws_second', name: 'Orbit users', contactCount: 0 }),
    list_senders: ok({ senders: [{ address: 'hi@orbit.dev', name: 'Orbit', isDefault: true }] }),
  });
  try {
    const out = await plugin.pluginTools.reach_check_key.handler({});
    assert.equal(out.summary.name, 'Orbit users');
    assert.equal(out.summary.contactCount, 0);
    assert.equal(out.senders[0].address, 'hi@orbit.dev');
    assert.equal(out.apiKeyHint, 'dk_…BBBB');
    assert.ok(reach.calls.length >= 1);
    for (const c of reach.calls) assert.equal(c.auth, 'Bearer dk_fake_pending_BBBB', 'must use the pending key, never the connected one');
    assert.equal(JSON.stringify(out).includes('fake_pending'), false);
    assert.deepEqual(writes, []);
  } finally {
    reach.restore();
  }
  assert.equal(plugin.pluginTools.reach_check_key.panelOnly, true);
  assert.equal(manifest.mcp.tools.includes('reach_check_key'), false);
});

test('reach_check_key refuses when no pending key is saved', async () => {
  const plugin = freshPlugin();
  plugin.activate(fakeApi({ secrets: { API_KEY: 'dk_fake_current_AAAA' } }));
  const reach = stubReach({});
  try {
    const out = await plugin.pluginTools.reach_check_key.handler({});
    assert.match(out.error, /No key to check/);
    assert.equal(reach.calls.length, 0);
  } finally {
    reach.restore();
  }
});

test('the panel saves credentials only after the workspace is confirmed, and switching resets workspace state', () => {
  const js = readFileSync(join(PLUGIN_DIR, 'panel.js'), 'utf8');
  const body = (name) => {
    const at = js.indexOf('function ' + name + '(');
    assert.ok(at > 0, name + ' exists');
    const next = js.indexOf('\n  function ', at + 10);
    const nextAsync = js.indexOf('\n  async function ', at + 10);
    const end = [next, nextAsync].filter((i) => i > 0).reduce((a, b) => Math.min(a, b), js.length);
    return js.slice(at, end);
  };
  const connect = body('connect');
  assert.match(connect, /vaultSet\(PENDING, apiKey\)/);
  assert.doesNotMatch(connect, /vaultSet\('(API_KEY|WORKSPACE_ID|SIGNING_SECRET)'/, 'connect must not save real credentials before the confirm');
  assert.match(connect, /callTool\('reach_check_key'/);
  assert.match(connect, /belongs to a different workspace/);
  const confirm = body('confirmWorkspace');
  assert.match(confirm, /vaultSet\('API_KEY'/);
  assert.match(confirm, /vaultDelete\(PENDING\)/);
  assert.match(confirm, /resetWorkspaceState\(\)/);
  assert.match(body('useDifferentKey'), /vaultDelete\(PENDING\)/);
  assert.match(body('cancelConnect'), /vaultDelete\(PENDING\)/);
  const reset = body('resetWorkspaceState');
  for (const field of ['S.sequences = []', 'S.signup = null', 'S.seqStats = {}', 'S.results =', 'S.people =', 'S.setup =', 'wsGen++']) {
    assert.ok(reset.includes(field), 'reset clears ' + field);
  }
  assert.match(js, /Use this workspace/);
  assert.match(js, /Use a different key/);
  assert.match(js, /Switch workspace…/);
  assert.match(js, /Want a separate list\? Create a new workspace in Reach/);
});

test('counts shown next to a noun are pluralized through one helper ("1 contact", not "1 contacts")', () => {
  const js = readFileSync(join(PLUGIN_DIR, 'panel.js'), 'utf8');
  assert.match(js, /const plural = \(v, one, many\) =>/);
  assert.doesNotMatch(js, /n\([^)]*\) \+ ' (contacts|steps|emails|signups|people)\b/);
  const plural = (v, one, many) => (v === 1 ? one : (many || one + 's'));
  assert.equal(plural(1, 'contact'), 'contact');
  assert.equal(plural(1114, 'contact'), 'contacts');
  assert.equal(plural(1, 'person', 'people'), 'person');
});
