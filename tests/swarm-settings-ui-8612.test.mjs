// #8612 — Settings -> Swarm reads every machine from that machine, edits the
// local row locally and other rows through the workspace bridge, and never
// shows a guessed value for an offline or out-of-date machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/swarm-settings.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const REMOTE = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333';
const GONE = '44444444-4444-4444-8444-444444444444';

function load() {
  const stored = { local: { swarmWakeOnNote: false, swarmWakeCapPerThread: 6 }, [REMOTE]: { swarmWakeOnNote: false, swarmWakeCapPerThread: 4 } };
  const calls = { fetch: [], bridge: [] };
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const context = {
    console, JSON, Promise, Number, Array, String, Object,
    crypto: { randomUUID: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    state: { settings: {} },
    document: { getElementById: () => null },
    fetch: async (url, options = {}) => {
      calls.fetch.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
      if (url === '/api/nodes') return json(200, { nodes: [
        { nodeId: 'local', isLocal: true, nodeLabel: 'This machine', capabilities: ['node-swarm-settings-v1'] },
        { nodeId: REMOTE, nodeLabel: 'Mac', online: true, capabilities: ['node-workspace-v1', 'node-swarm-settings-v1'] },
        { nodeId: OLD, nodeLabel: 'Laptop', online: true, capabilities: ['node-workspace-v1'] },
        { nodeId: GONE, nodeLabel: 'Backup', online: false, capabilities: ['node-workspace-v1', 'node-swarm-settings-v1'] },
      ] });
      if (url === '/api/swarm-settings' && (options.method || 'GET') === 'GET') return json(200, { settings: stored.local });
      if (url === '/api/swarm-settings') {
        Object.assign(stored.local, JSON.parse(options.body));
        return json(200, { ok: true, settings: { ...stored.local } });
      }
      return json(404, {});
    },
    orbit: { workspace: { request: async (operation) => {
      calls.bridge.push(operation);
      if (operation.nodeId !== REMOTE) return { status: 409, body: { error: 'unexpected' } };
      if (operation.method === 'GET') return { status: 200, body: { settings: { ...stored[REMOTE] } } };
      Object.assign(stored[REMOTE], operation.body);
      return { status: 200, body: { ok: true, settings: { ...stored[REMOTE] } } };
    } } },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return { api: context.OrbitSwarmSettings, calls, stored, context };
}

test('each machine row comes from reading that machine; offline and old machines are never read or written', async () => {
  const { api, calls } = load();
  await api.swarmSettingsLoad();
  const byId = Object.fromEntries(api.state.rows.map((row) => [row.nodeId, row]));
  assert.deepEqual({ ...byId.local.settings }, { swarmWakeOnNote: false, swarmWakeCapPerThread: 6 });
  assert.deepEqual({ ...byId[REMOTE].settings }, { swarmWakeOnNote: false, swarmWakeCapPerThread: 4 });
  assert.equal(byId[OLD].status, 'needs-update');
  assert.equal(byId[OLD].settings, null);
  assert.equal(byId[GONE].status, 'offline');
  assert.equal(byId[GONE].settings, null);
  assert.deepEqual(calls.bridge.map((call) => call.nodeId), [REMOTE]);
  assert.equal(await api.swarmSettingsToggle(OLD), false);
  assert.equal(await api.swarmSettingsToggle(GONE), false);
  assert.deepEqual(calls.bridge.map((call) => call.nodeId), [REMOTE]);
});

test('the local row edits locally; other rows use the typed command and show the stored result', async () => {
  const { api, calls, context } = load();
  await api.swarmSettingsLoad();
  assert.equal(await api.swarmSettingsToggle('local'), true);
  const localPut = calls.fetch.find((call) => call.url === '/api/swarm-settings' && call.method === 'PUT');
  assert.deepEqual(localPut.body, { swarmWakeOnNote: true });
  assert.equal(context.state.settings.swarmWakeOnNote, true);
  assert.equal(await api.swarmSettingsToggle(REMOTE), true);
  const remotePut = calls.bridge.find((call) => call.method === 'PUT');
  assert.equal(remotePut.path, '/api/swarm-settings');
  assert.deepEqual({ ...remotePut.body }, { swarmWakeOnNote: true });
  assert.match(remotePut.idempotencyKey, /^[0-9a-f-]{36}$/);
  assert.equal(api.state.rows.find((row) => row.nodeId === REMOTE).settings.swarmWakeOnNote, true);
  assert.equal(await api.swarmSettingsSetCap(REMOTE, '51'), false);
  assert.equal(await api.swarmSettingsSetCap(REMOTE, '12'), true);
  assert.deepEqual({ ...calls.bridge.at(-1).body }, { swarmWakeCapPerThread: 12 });
});

test('without the desktop bridge other machines are shown as unavailable, never guessed', async () => {
  const { api, context } = load();
  delete context.orbit;
  await api.swarmSettingsLoad();
  const remote = api.state.rows.find((row) => row.nodeId === REMOTE);
  assert.equal(remote.status, 'unavailable');
  assert.equal(remote.settings, null);
});

test('the section renders with Settings v2 primitives and is loaded on Queue & Sessions', async () => {
  const { api, context } = load();
  vm.runInContext(`${settingsSource.slice(settingsSource.indexOf('function _settingsEsc('), settingsSource.indexOf('function _st2Slider('))}
    window._settingsEsc = _settingsEsc; window._st2Row = _st2Row; window._st2RowGroup = _st2RowGroup;
    window._st2SectionLabel = _st2SectionLabel; window._st2NumField = _st2NumField;`, context);
  await api.swarmSettingsLoad();
  const html = api.swarmSettingsSectionHtml();
  assert.match(html, /id="queue-section-swarm"/);
  assert.match(html, />Swarm</);
  assert.match(html, /Wake sessions on Bridge notes/);
  assert.match(html, /aria-label="Wake limit per thread"/);
  assert.match(html, new RegExp(`data-swarm-node="${REMOTE}" data-swarm-status="ok"`));
  assert.match(html, new RegExp(`data-swarm-node="${GONE}" data-swarm-status="offline"`));
  assert.match(html, /Needs update/);
  assert.doesNotMatch(html, /#[0-9a-f]{3,6}\b|rgba?\(/i, 'no new colour literals');
  assert.match(settingsSource, /'queue-sessions'[\s\S]{0,200}swarmSettingsLoad\(\)/);
});
