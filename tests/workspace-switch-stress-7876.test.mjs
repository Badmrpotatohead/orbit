import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const selectionSource = readFileSync(new URL('../src/modules/selected-workspace-context.js', import.meta.url), 'utf8');
const snapshotSource = readFileSync(new URL('../src/modules/workspace-snapshot-client.js', import.meta.url), 'utf8');
const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
];
const names = ['Main PC', 'Mac', 'Backup PC'];
const registrations = ids.map((_, index) => ({
  projectId: 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  registrationId: `registration_${String(index + 1).repeat(8)}-${String(index + 1).repeat(4)}-4${String(index + 1).repeat(3)}-8${String(index + 1).repeat(3)}-${String(index + 1).repeat(12)}`,
  registrationRevision: index + 1,
}));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function boot(storage) {
  const calls = [];
  const pending = [];
  const snapshots = [];
  const roster = ids.map((id, index) => ({ nodeId: id, stableNodeId: id, isLocal: index === 0,
    nodeLabel: names[index], online: true, capabilities: ['node-workspace-v1'], projects: [{ slug: 'orbit' }] }));
  let deferRequests = false;
  const localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) };
  const context = { URL, URLSearchParams, Response, Headers, TextDecoder, DOMException, console,
    crypto: { randomUUID: () => '99999999-9999-4999-8999-999999999999' },
    localStorage, location: { href: 'http://localhost:4853/', origin: 'http://localhost:4853', reload() {} },
    fetch: (path, options) => {
      calls.push({ path, options });
      if (deferRequests) {
        const task = deferred();
        pending.push({ path, task });
        return task.promise;
      }
      const selected = ids.findIndex(id => String(path).includes(`/v1/${id}/`));
      const index = selected < 0 ? 0 : selected;
      const body = String(path).endsWith('/projects')
        ? { projects: [{ slug: 'orbit', workspaceRegistration: registrations[index] }] }
        : [{ id: 7, project: 'orbit', status: 'running' }];
      return Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
    },
  };
  context.window = context;
  context.globalThis = context;
  runInNewContext(selectionSource, context);
  runInNewContext(snapshotSource, context);
  context.OrbitSelectedWorkspace.updateRoster(roster);
  return { context, calls, pending, snapshots, roster, defer: () => { deferRequests = true; },
    client: context.createWorkspaceSnapshotClient({ selection: context.OrbitSelectedWorkspace,
      fetchImpl: (...args) => context.fetch(...args), onSnapshot: detail => snapshots.push(detail), onReconcile: detail => snapshots.push(detail) }),
  };
}

test('rapid three-node reloads fence pending reads, writes and output with colliding row IDs', async () => {
  const storage = new Map([['orbit.local-node-id.v1', ids[0]]]);
  let currentIndex = 0;
  let seed = 7876;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  for (let round = 0; round < 24; round++) {
    const ui = boot(storage);
    const selected = ui.context.OrbitSelectedWorkspace;
    assert.equal(selected.snapshot().nodeId, ids[currentIndex]);
    await (await ui.context.fetch('/projects')).json();
    await (await ui.context.fetch('/queue/orbit')).json();
    ui.defer();
    const read = ui.context.fetch('/status');
    const write = ui.context.fetch('/api/queue/7/amend', { method: 'POST',
      body: JSON.stringify({ content: `round-${round}` }), headers: { 'Content-Type': 'application/json' } });
    const output = ui.client.poll({ project: 'orbit', queueRowId: 7 });
    read.catch(() => {});
    write.catch(() => {});
    output.catch(() => {});
    assert.equal(ui.pending.length, currentIndex === 0 ? 2 : 3);
    const writeCall = ui.calls.find(call => call.path.includes('/api/queue/7/amend'));
    assert.ok(writeCall);
    if (currentIndex === 0) assert.equal(writeCall.path, '/api/queue/7/amend');
    else {
      assert.match(writeCall.path, new RegExp(`/v1/${ids[currentIndex]}/api/queue/7/amend$`));
      assert.equal(writeCall.options.headers.get('X-Orbit-Workspace-Registration-Id'), registrations[currentIndex].registrationId);
    }
    const nextIndex = (currentIndex + 1 + random() % 2) % ids.length;
    if (round % 3 === 0) {
      ui.roster[currentIndex].online = false;
      selected.updateRoster(ui.roster);
      assert.equal(selected.snapshot().nodeId, ids[currentIndex]);
      if (currentIndex !== 0) assert.equal(selected.routeRequest('/queue/orbit').error != null, true);
    } else if (currentIndex !== 0 && round % 7 === 0) {
      selected.updateRoster(ui.roster.filter(node => node.nodeId !== ids[currentIndex]));
      assert.equal(selected.snapshot().availability, 'removed');
      assert.equal(selected.snapshot().nodeId, ids[currentIndex]);
      assert.equal(selected.routeRequest('/queue/orbit').error != null, true);
    } else if (round % 5 === 0) {
      selected.markRosterError();
      assert.equal(selected.snapshot().nodeId, ids[currentIndex]);
    } else if (currentIndex !== 0 && round % 4 === 0) {
      ui.roster[currentIndex].nodeLabel = `Renamed ${names[currentIndex]}`;
      selected.updateRoster(ui.roster);
      assert.equal(selected.snapshot().nodeLabel, `Renamed ${names[currentIndex]}`);
    }
    selected.select(ids[nextIndex], { reload: false });
    assert.equal(JSON.parse(storage.get(selected.SELECTION_KEY)).nodeId, ids[nextIndex]);
    const order = ui.pending.map((_, index) => index).sort(() => (random() % 3) - 1);
    for (const index of order) {
      const { path, task } = ui.pending[index];
      const body = String(path).includes('/snapshot')
        ? { ok: true, sequence: { instanceId: `boot-${round}`, seq: round + 1 }, events: [{ project: 'orbit', seq: round + 1 }], log: { text: names[currentIndex] } }
        : { ok: true, nodeId: ids[currentIndex] };
      task.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
    }
    await assert.rejects(read, { name: 'AbortError' });
    await assert.rejects(write, { name: 'AbortError' });
    if (currentIndex === 0) assert.equal(await output, null);
    else await assert.rejects(output, { name: 'AbortError' });
    assert.equal(ui.snapshots.length, 0);
    currentIndex = nextIndex;
  }
});
