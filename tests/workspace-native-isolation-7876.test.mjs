import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const MAIN = '11111111-1111-4111-8111-111111111111';
const MAC = '22222222-2222-4222-8222-222222222222';
function boot(nodeId = MAIN) {
  const storage = new Map([
    ['orbit.local-node-id.v1', MAIN],
    ['orbit.selected-workspace.v1', JSON.stringify({ nodeId, nodeLabel: nodeId === MAIN ? 'Main PC' : 'Mac' })],
  ]);
  const calls = [];
  const listeners = new Map();
  const exposed = {};
  const ipc = {
    send: (...args) => calls.push(args),
    invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); },
    sendSync: (...args) => { calls.push(args); return {}; },
    on: (channel, fn) => listeners.set(channel, fn),
    once: (channel, fn) => listeners.set(channel, fn),
    removeListener: (channel, fn) => { if (listeners.get(channel) === fn) listeners.delete(channel); },
    removeAllListeners: (channel) => listeners.delete(channel),
  };
  vm.runInNewContext(preload, {
    require: (name) => {
      assert.equal(name, 'electron');
      return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (key, value) => { exposed[key] = value; } } };
    },
    process: { argv: [], platform: 'win32' },
    localStorage: { getItem: key => storage.get(key) || null },
    URL, console, setTimeout, clearTimeout,
  });
  calls.length = 0;
  return { api: exposed.orbit, calls, storage, listeners };
}

test('remote workspace cannot create local terminals, reveal files, or mutate local chat/settings', async () => {
  const { api, calls } = boot(MAC);
  await assert.rejects(api.pty.create({ cwd: '/Users/operator/project' }), /Mac.*unavailable remotely/);
  assert.throws(() => api.shell.openPath('/Users/operator/project'), /unavailable remotely/);
  assert.throws(() => api.shell.showItemInFolder('/Users/operator/project'), /unavailable remotely/);
  await assert.rejects(api.chat.save('same-slug', 'same-row', {}), /unavailable remotely/);
  await assert.rejects(api.gitStatusCheck('same-slug'), /unavailable remotely/);
  assert.deepEqual(calls, []);
});

test('controller window controls remain usable and remote localhost links never open locally', () => {
  const { api, calls } = boot(MAC);
  api.minimizeWindow();
  api.shell.openExternal('https://example.com/configured-preview');
  for (const url of ['http://localhost:3000', 'http://localhost.:3000', 'http://[::ffff:127.0.0.1]:3000', 'http://[::]:3000', 'http://127.0.0.1:3000', 'http://127.1:3000', 'http://[::1]:3000', 'file:///C:/project', 'http://app.localhost:3000']) {
    assert.throws(() => api.shell.openExternal(url), /unavailable remotely/, url);
  }
  assert.deepEqual(calls.map(call => call[0]), ['window-minimize', 'shell:openExternal']);
});

test('selected remote workspace keeps controller account identity and browser panel ownership', async () => {
  const { api, calls, listeners } = boot(MAC);
  await api.sivants.getAccount();
  await Promise.all([
    api.sivants.listApiKeys(), api.sivants.getNodeConfig(),
    api.sivants.getRelayStatus(), api.sivants.listNodes(),
  ]);
  api.send('browser:panel-opened', { panelName: 'rp-pipeline' });
  api.send('browser:panel-closed', { panelName: 'rp-pipeline' });
  let relayConnection = null;
  api.sivants.onRelayStatus(status => { relayConnection = status.connected; });
  listeners.get('sivants:relayStatus')({}, { connected: true });
  assert.equal(relayConnection, true);
  assert.deepEqual(calls.map(call => call[0]), [
    'sivants:getAccount', 'sivants:listApiKeys', 'sivants:getNodeConfig',
    'sivants:getRelayStatus', 'sivants:listNodes',
    'browser:panel-opened', 'browser:panel-closed',
  ]);
  await assert.rejects(api.pty.create({ cwd: '/Users/operator/project' }), /unavailable remotely/);
  assert.equal(calls.length, 7);
});

test('captured local document is fenced immediately when another workspace is selected', async () => {
  const { api, calls, storage } = boot();
  await api.pty.create({ cwd: 'C:/project' });
  storage.set('orbit.selected-workspace.v1', JSON.stringify({ nodeId: MAC, nodeLabel: 'Mac' }));
  await assert.rejects(api.pty.create({ cwd: 'C:/project' }), /Workspace changed/);
  assert.throws(() => api.pty.write('colliding-row-7', 'run'), /Workspace changed/);
  assert.equal(calls.filter(call => call[0] === 'pty:create').length, 1);
});

test('late local output is suppressed after switching, and listener cleanup still works', () => {
  const { api, storage, listeners } = boot();
  const output = [];
  const receive = (_event, value) => output.push(value);
  api.pty.onData('7', receive);
  listeners.get('pty:data:7')({}, 'main output');
  storage.set('orbit.selected-workspace.v1', JSON.stringify({ nodeId: MAC, nodeLabel: 'Mac' }));
  listeners.get('pty:data:7')({}, 'late main output');
  api.pty.offData('7', receive);
  assert.deepEqual(output, ['main output']);
  assert.equal(listeners.has('pty:data:7'), false);
});

test('unreadable selection never authorizes a native fallback', async () => {
  const { api, storage, calls } = boot();
  storage.set('orbit.selected-workspace.v1', 'invalid persisted value');
  await assert.rejects(api.pty.create({ cwd: 'C:/project' }), /Workspace selection is unavailable/);
  assert.deepEqual(calls, []);
});

test('remote dev-server preview cannot resolve to the controller localhost', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const functions = ['_srvPreviewUrl', '_srvPreviewNormalizePath', '_workspaceRemotePreviewLabel', '_workspaceBrowserUrlAllowed'];
  const source = functions.map(name => {
    const start = dashboard.indexOf(`function ${name}(`);
    assert.ok(start >= 0);
    return dashboard.slice(start, dashboard.indexOf('\nfunction ', start + 1));
  }).join('\n');
  let workspace = { nodeId: MAC, nodeLabel: 'Mac', isLocal: false };
  const context = vm.createContext({ URL, window: {
    OrbitSelectedWorkspace: { snapshot: () => workspace },
    location: { href: 'http://127.0.0.1:4853/' },
  } });
  vm.runInContext(source, context);
  assert.equal(context._srvPreviewUrl(3000, '/'), '');
  for (const url of ['http://localhost:3000', 'http://localhost.:3000', 'http://[::ffff:127.0.0.1]:3000', 'http://[::]:3000', 'http://127.1:3000', 'http://[::1]:3000', 'file:///tmp/project']) {
    assert.equal(context._workspaceBrowserUrlAllowed(url), false, url);
  }
  assert.equal(context._workspaceBrowserUrlAllowed('https://preview.example.com/project'), true);
  workspace = { nodeId: MAIN, nodeLabel: 'Main PC', isLocal: true };
  assert.equal(context._srvPreviewUrl(3000, '/app'), 'http://localhost:3000/app');
});
