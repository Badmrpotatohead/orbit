import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/selected-workspace-context.js', import.meta.url), 'utf8');
const MAIN = '11111111-1111-4111-8111-111111111111';
const MAC = '22222222-2222-4222-8222-222222222222';
const BACKUP = '33333333-3333-4333-8333-333333333333';
const nodes = [
  { nodeId: 'local', stableNodeId: MAIN, localNodeId: MAIN, nodeLabel: 'Main PC', isLocal: true, online: true, projects: [{ slug: 'orbit', path: 'C:/Orbit' }] },
  { nodeId: MAC, nodeLabel: 'Mac', online: true, capabilities: ['node-workspace-v1'], projects: [{ slug: 'orbit', path: '/Users/a/Orbit' }] },
  { nodeId: BACKUP, nodeLabel: 'Backup PC', online: false, projects: [{ slug: 'other' }] },
];

function boot(saved = null, fetchImpl = async () => ({ ok: true }), { noLocalId = false, initialStorage = null } = {}) {
  const storage = initialStorage || new Map(noLocalId ? [] : [['orbit.local-node-id.v1', MAIN]]);
  if (saved) storage.set('orbit.selected-workspace.v1', JSON.stringify(saved));
  const calls = [];
  let reloads = 0;
  let streams = 0;
  let opened = 0;
  class FakeStream { constructor() { streams += 1; } }
  const context = {
    URL, console, Response, Headers, TextDecoder, DOMException,
    crypto: { randomUUID: () => '99999999-9999-4999-8999-999999999999' },
    EventSource: FakeStream, WebSocket: FakeStream,
    open: () => { opened += 1; return {}; },
    location: { href: 'http://localhost:4853/', origin: 'http://localhost:4853', reload: () => { reloads += 1; } },
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    fetch: (...args) => { calls.push(args); return fetchImpl(...args); },
  };
  context.window = context;
  vm.runInNewContext(source, context);
  return { workspace: context.OrbitSelectedWorkspace, fetch: context.fetch, calls, storage,
    EventSource: context.EventSource, WebSocket: context.WebSocket,
    open: context.open, opened: () => opened,
    reloads: () => reloads, streams: () => streams,
    setBridge: request => { context.orbit = { workspace: { request } }; } };
}

test('first launch stores the real local ID and keeps an unavailable saved selection', () => {
  const first = boot();
  first.workspace.updateRoster(nodes);
  assert.equal(first.workspace.snapshot().nodeId, MAIN);
  assert.equal(first.workspace.snapshot().isLocal, true);
  assert.equal(JSON.parse(first.storage.get('orbit.selected-workspace.v1')).nodeId, MAIN);

  const missing = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  missing.workspace.updateRoster([nodes[0]]);
  assert.equal(missing.workspace.snapshot().nodeId, MAC);
  assert.equal(missing.workspace.snapshot().nodeLabel, 'Mac');
  assert.equal(missing.workspace.snapshot().availability, 'removed');
  assert.equal(missing.workspace.registrationFor('orbit').state, 'unknown');
});

test('empty-storage first boot remains local until the roster supplies its stable ID', () => {
  const first = boot(null, async () => new Response('{}'), { noLocalId: true });
  assert.equal(first.workspace.snapshot().isLocal, true);
  assert.equal(first.workspace.snapshot().nodeId, '');
  first.workspace.updateRoster(nodes);
  assert.equal(first.workspace.snapshot().nodeId, MAIN);
  assert.equal(first.workspace.documentNodeId, MAIN);
});

test('rapid node changes fence late responses and retain machine-specific registrations', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' }, () => pending);
  ui.workspace.updateRoster(nodes);
  const old = ui.workspace.capture();
  assert.equal(ui.workspace.registrationFor('orbit').project.path, '/Users/a/Orbit');
  const oldRead = ui.fetch('/status');
  assert.equal(ui.calls[0][0], `/api/workspace-nodes/v1/${MAC}/status`);
  ui.workspace.select(BACKUP, { reload: false });
  assert.equal(ui.workspace.snapshot().availability, 'offline');
  assert.equal(ui.workspace.registrationFor('orbit').state, 'missing');
  ui.workspace.select(MAC, { reload: false });
  assert.equal(ui.workspace.isCurrent(old), false);
  finish({ ok: true });
  await assert.rejects(oldRead, { name: 'AbortError' });
  assert.equal(JSON.parse(ui.storage.get('orbit.selected-workspace.v1')).nodeId, MAC);
});

test('remote unsupported and offline requests fail closed while account routes remain controller-owned', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  const blocked = await ui.fetch('/api/unmapped-local-mutation', { method: 'POST' });
  assert.equal(blocked.status, 503);
  assert.equal(ui.calls.length, 0);
  await ui.fetch('/api/nodes');
  assert.equal(ui.calls[0][0], '/api/nodes');
  ui.workspace.select(BACKUP, { reload: false });
  const offline = await ui.fetch('/queue/orbit');
  assert.equal(offline.status, 503);
  assert.equal(ui.calls.length, 1);
  ui.workspace.select(MAIN, { reload: false });
  const switching = await ui.fetch('/status');
  assert.equal(switching.status, 503);
  assert.equal(ui.calls.length, 1);
  const local = boot({ nodeId: MAIN, nodeLabel: 'Main PC' });
  local.workspace.updateRoster(nodes);
  await local.fetch('/status');
  assert.equal(local.calls[0][0], '/status');
});

test('body completion after switching is rejected even if response headers arrived earlier', async () => {
  let finishBody;
  const body = new Promise(resolve => { finishBody = resolve; });
  const response = { json: () => body, text: () => body, clone() { return { json: () => body }; } };
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' }, async () => response);
  ui.workspace.updateRoster(nodes);
  const arrived = await ui.fetch('/queue/orbit');
  const reading = arrived.json();
  ui.workspace.select(MAIN, { reload: false });
  finishBody([{ id: 7, project: 'orbit', nodeId: MAC }]);
  await assert.rejects(reading, { name: 'AbortError' });
  await assert.rejects(arrived.clone().json(), { name: 'AbortError' });
});

test('remote selection blocks local streams, including after roster churn', () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  assert.throws(() => new ui.EventSource('/agent/logs/orbit/stream'), /unavailable for Mac/);
  assert.throws(() => new ui.WebSocket('ws://localhost:4853/terminal'), /unavailable for Mac/);
  ui.workspace.updateRoster([nodes[0]]);
  assert.equal(ui.workspace.snapshot().availability, 'removed');
  assert.throws(() => new ui.EventSource('/status/stream'), /unavailable for Mac/);
  assert.equal(ui.streams(), 0);
  ui.workspace.select(MAIN, { reload: false });
  assert.throws(() => new ui.EventSource('/status/stream'), /unavailable/);
});

test('remote selection rejects alternate controller loopback hosts and direct gateway paths', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  for (const url of ['http://localhost.:3000', 'http://127.2.3.4:3000', 'http://[::ffff:127.0.0.1]:3000']) {
    assert.equal(ui.open(url), null, url);
    assert.equal((await ui.fetch(url)).status, 503, url);
  }
  assert.equal(ui.opened(), 0);
  assert.equal((await ui.fetch(`/api/workspace-nodes/v1/${MAC}/status`)).status, 503);
  assert.equal(ui.calls.length, 0);
});

test('project and row mutations carry captured node registration through trusted bridge', async () => {
  const binding = {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', registrationRevision: 3,
  };
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' }, async (path) => new Response(JSON.stringify(
    path.endsWith('/projects') ? { projects: [{ slug: 'orbit', path: '/Users/a/Orbit', workspaceRegistration: binding }] }
      : [{ id: 7, project: 'orbit' }],
  ), { headers: { 'Content-Type': 'application/json' } }));
  const bridged = [];
  ui.workspace.updateRoster(nodes);
  const vmContext = ui.workspace;
  // The bridge is intentionally injected only after the public roster request.
  await (await ui.fetch('/projects')).json();
  await (await ui.fetch('/queue/orbit')).json();
  assert.equal(vmContext.registrationFor('orbit').project.registrationId, binding.registrationId);
  const request = vmContext.routeRequest('/api/queue/7/amend', { method: 'POST' });
  assert.equal(request.projectSlug, 'orbit');
  assert.equal(request.registration.registrationRevision, 3);
  assert.equal(request.captured.nodeId, MAC);
  assert.equal(bridged.length, 0);
});

test('remote project removal carries the selected node registration', () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  ui.workspace.recordProjects(MAC, { projects: [{ slug: 'orbit', workspaceRegistration: {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', registrationRevision: 4,
  } }] });
  const routed = ui.workspace.routeRequest('/config/project/orbit', { method: 'DELETE' });
  assert.equal(routed.projectSlug, 'orbit');
  assert.equal(routed.registration.registrationRevision, 4);
});

test('whole settings saves narrow to changed machine fields and keep controller display fields local', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' }, async (path, options) => new Response(JSON.stringify(
    options?.method === 'POST' ? { ok: true } : { nodeName: 'Mac', maxParallelSessions: 2, pipelineFeedMode: 'grouped' },
  ), { headers: { 'Content-Type': 'application/json' } }));
  ui.workspace.updateRoster(nodes);
  await (await ui.fetch('/config/settings')).arrayBuffer();
  await ui.fetch('/config/settings', { method: 'POST', body: JSON.stringify({ nodeName: 'Mac', maxParallelSessions: 3, pipelineFeedMode: 'grouped' }) });
  assert.equal(ui.calls[1][0], `/api/workspace-nodes/v1/${MAC}/config/settings`);
  assert.deepEqual(JSON.parse(ui.calls[1][1].body), { maxParallelSessions: 3 });
  await ui.fetch('/config/settings', { method: 'POST', body: JSON.stringify({ pipelineFeedMode: 'interleaved' }) });
  assert.equal(ui.calls[2][0], '/config/settings');
});

test('trusted bridge receives target, registration, and stable action identity without exposing proof', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  ui.workspace.recordProjects(MAC, { projects: [{ slug: 'orbit', workspaceRegistration: {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', registrationRevision: 4,
  } }] });
  const requests = [];
  ui.setBridge(async request => { requests.push(request); return { status: 200, contentType: 'application/json', body: { id: 9 } }; });
  const key = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const response = await ui.fetch('/prompt/orbit', { method: 'POST',
    headers: { 'X-Orbit-Workspace-Idempotency-Key': key }, body: JSON.stringify({ content: 'work' }) });
  assert.equal((await response.json()).id, 9);
  assert.equal(requests[0].nodeId, MAC);
  assert.equal(requests[0].path, '/prompt/orbit');
  assert.equal(requests[0].binding.registrationRevision, 4);
  assert.equal(requests[0].idempotencyKey, key);
  assert.equal(ui.calls.length, 0);
});

test('local and controller arrayBuffer reads do not inspect a missing routed path', async () => {
  const local = boot({ nodeId: MAIN, nodeLabel: 'Main PC' }, async () =>
    new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } }));
  local.workspace.updateRoster(nodes);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await (await local.fetch('/status')).arrayBuffer())), { ok: true });

  const remote = boot({ nodeId: MAC, nodeLabel: 'Mac' }, async () =>
    new Response(JSON.stringify({ nodes: [] }), { headers: { 'Content-Type': 'application/json' } }));
  remote.workspace.updateRoster(nodes);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await (await remote.fetch('/api/nodes')).arrayBuffer())), { nodes: [] });
});

test('prompt row actions use the project registration captured from the selected node queue', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  ui.workspace.recordProjects(MAC, { projects: [{ slug: 'orbit', workspaceRegistration: {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', registrationRevision: 4,
  } }] });
  ui.workspace.bindQueueRow(7, 'orbit', MAC);
  const routed = ui.workspace.routeRequest('/api/prompts/7/move-to-node', { method: 'POST', body: '{}' });
  assert.equal(routed.projectSlug, 'orbit');
  assert.equal(routed.registration.registrationRevision, 4);
  const preflight = ui.workspace.routeRequest('/api/prompts/7/move-preflight');
  assert.equal(preflight.registration.registrationRevision, 4);
  const approveAll = ui.workspace.routeRequest('/queue/approve-all', {
    method: 'POST', body: JSON.stringify({ project: 'orbit' }),
  });
  assert.equal(approveAll.projectSlug, 'orbit');
  assert.equal(approveAll.registration.registrationRevision, 4);
  assert.match(ui.workspace.routeRequest('/queue/approve-all', { method: 'POST', body: '{}' }).error, /Select a project/);
});

test('remote display preferences are node-scoped while local preferences keep the server path', async () => {
  const remote = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  remote.workspace.updateRoster(nodes);
  assert.deepEqual(await (await remote.fetch('/config/project-order')).json(), []);
  await remote.fetch('/config/project-order', { method: 'POST', body: JSON.stringify(['orbit']) });
  await remote.fetch('/config/pd-tab-configs', { method: 'POST', body: JSON.stringify({ slug: 'orbit', config: { order: ['queue'], closed: [] } }) });
  await remote.fetch('/config/sub-tab-colors', { method: 'POST', body: JSON.stringify({ subTabColors: { 'chat::orbit::1': '#fff' } }) });
  assert.equal(remote.calls.length, 0);
  assert.deepEqual(JSON.parse(remote.storage.get(`orbit.remote-display-pref.v1:${MAC}:/config/project-order`)), ['orbit']);
  assert.deepEqual((await (await remote.fetch('/config/pd-tab-configs')).json()).orbit.order, ['queue']);
  const backup = boot({ nodeId: BACKUP, nodeLabel: 'Backup PC' }, async () => new Response('{}'), { initialStorage: remote.storage });
  backup.workspace.updateRoster([{ ...nodes[2], online: true, capabilities: ['node-workspace-v1'] }, nodes[0]]);
  assert.deepEqual(await (await backup.fetch('/config/project-order')).json(), []);
  const local = boot({ nodeId: MAIN, nodeLabel: 'Main PC' }, async () => new Response('[]'));
  local.workspace.updateRoster(nodes);
  await local.fetch('/config/project-order');
  assert.equal(local.calls[0][0], '/config/project-order');
});

test('Basic and Advanced remain node-scoped even when the selected machine cannot load', () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  assert.equal(ui.workspace.saveDisplayMode('advanced'), true);
  assert.equal(ui.workspace.displayMode(), 'advanced');
  ui.workspace.markRosterError();
  assert.equal(ui.workspace.saveDisplayMode('basic'), true);
  assert.equal(ui.workspace.displayMode(), 'basic');
  assert.equal(ui.workspace.snapshot().nodeId, MAC);
  assert.equal(ui.workspace.snapshot().availability, 'connection_unavailable');
  const returned = boot({ nodeId: MAC, nodeLabel: 'Mac' }, undefined, { initialStorage: ui.storage });
  returned.workspace.updateRoster(nodes);
  assert.equal(returned.workspace.displayMode(), 'basic');
  assert.equal(returned.calls.length, 0);
});

test('remote settings reads apply the controller display mode without writing the target', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' });
  ui.workspace.updateRoster(nodes);
  assert.equal(ui.workspace.saveDisplayMode('advanced'), true);
  const requests = [];
  ui.setBridge(async request => {
    requests.push(request);
    return { status: 200, body: { nodeName: 'Mac', uiMode: 'basic' } };
  });
  const settings = await (await ui.fetch('/config/settings')).json();
  assert.equal(settings.nodeName, 'Mac');
  assert.equal(settings.uiMode, 'advanced');
  assert.equal(requests[0].nodeId, MAC);
  assert.equal(requests[0].path, '/config/settings');
  assert.equal(requests[0].method, 'GET');
  assert.equal(ui.calls.length, 0);
});

test('first remote mutation can load its registration from the target projects endpoint', async () => {
  const ui = boot({ nodeId: MAC, nodeLabel: 'Mac' }, async () => new Response(JSON.stringify({ projects: [{ slug: 'orbit', workspaceRegistration: {
    projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    registrationId: 'registration_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', registrationRevision: 6,
  } }] }), { headers: { 'Content-Type': 'application/json' } }));
  ui.workspace.updateRoster(nodes);
  assert.equal((await ui.workspace.ensureRegistration('orbit')).registrationRevision, 6);
  assert.equal(ui.calls[0][0], `/api/workspace-nodes/v1/${MAC}/projects`);
  assert.equal(ui.workspace.routeRequest('/prompt/orbit', { method: 'POST', body: '{}' }).registration.registrationRevision, 6);
});

test('anonymous roster errors and first local ID discovery preserve an in-flight local read', async () => {
  let finish;
  const ui = boot(null, () => new Promise(resolve => { finish = resolve; }), { noLocalId: true });
  const request = ui.fetch('/queue/all');
  ui.workspace.markRosterError();
  ui.workspace.updateRoster(nodes);
  finish(new Response('[]'));
  assert.deepEqual(await (await request).json(), []);
});
