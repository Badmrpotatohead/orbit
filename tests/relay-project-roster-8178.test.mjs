import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/relay-client.js', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('function _projectRosterSignature('), source.indexOf('async function _projectNormalizedOrigin('));
const connect = source.slice(source.indexOf("  ws.on('open', () => {"), source.indexOf("  ws.on('message', (raw) => {"));
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function harness() {
  const sent = [], logs = [];
  let config = { projects: { orbit: { display_name: 'Orbit', path: '/orbit' } } };
  let tick, open, reads = 0, lists = 0, recovered = 0, blocked = null;
  let current = true;
  const attempt = { id: 1, state: 'open' };
  const ws = { readyState: 1, on: (_, fn) => { open = fn; }, send: raw => sent.push(JSON.parse(raw)) };
  const context = vm.createContext({
    ws, attempt, nodeName: 'PC', subdomain: 'pc', connectStartedAt: Date.now(),
    WebSocket: { OPEN: 1 }, process: { platform: 'win32' }, RELAY_BOOT_ID: 'boot',
    HEARTBEAT_INTERVAL: 15_000,
    _connectionLifecycle: { isCurrent: () => current, markOpen: () => current },
    _currentRelayNodeId: () => 'node-id',
    buildNodeMetadataV1: ({ connectionGeneration }) => ({ nodeId: 'node-id', metadataSchemaVersion: 1, connectionGeneration, capabilities: ['roster'] }),
    loadConfig: () => config,
    normalizeGitPublishPolicy: p => ({ mode: p.gitPublish?.mode || 'commit-only' }),
    _projectNormalizedOrigin: async p => { reads++; if (blocked) await blocked; return `https://example.com${p.path}.git`; },
    log: line => logs.push(line), journeyLog: () => {},
    _setRelayOwnership: () => {}, _updateStatus: () => {},
    _retireRelaySocket: () => {}, relayHeartbeatTick: () => {},
    _recoverInFlightRelaySessions: () => { recovered++; },
    setInterval: (fn, interval) => { assert.equal(interval, 15_000); tick = fn; return 1; },
    _reconnectAttempt: 0, _connectionGeneration: 0, _status: { nodes: [] },
    _reconnectBackoff: { opened() {}, cancelStable() {} },
  });
  vm.runInContext(helpers + '\nconst originalList = _getProjectList; _getProjectList = config => { countList(); return originalList(config); };', Object.assign(context, { countList: () => lists++ }));
  vm.runInContext(connect, context);
  return {
    sent, logs, ws, attempt, open,
    tick: async () => { tick(); await settle(); },
    projects: projects => { config = { projects }; },
    retire: () => { current = false; },
    block: promise => { blocked = promise; },
    counts: () => ({ reads, lists, recovered }),
  };
}

test('connect identifies once with the existing payload and recovers sessions', async () => {
  const h = harness(); h.open(); await settle();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    type: 'identify', nodeName: 'PC', nodeId: 'node-id', bootId: 'boot', platform: 'win32',
    projects: [{ slug: 'orbit', displayName: 'Orbit', remote: 'https://example.com/orbit.git', color: null, colorIndex: null, gitPublish: { mode: 'commit-only' }, workspaceBranch: null }],
    subdomain: 'pc', metadataSchemaVersion: 1, connectionGeneration: 1, capabilities: ['roster'],
  });
  assert.deepEqual(h.counts(), { reads: 1, lists: 1, recovered: 1 });
});

test('add, remove and display-name rename each re-announce once', async () => {
  const h = harness(); h.open(); await settle();
  h.projects({ orbit: { path: '/orbit' }, peasants: { path: '/peasants' } });
  await h.tick(); assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent.at(-1).projects.map(p => p.slug), ['orbit', 'peasants']);
  assert.equal(h.logs.at(-1), '[relay] project roster changed — re-announcing 2 projects (+1 -0)');
  h.projects({ peasants: { path: '/peasants' } });
  await h.tick(); assert.equal(h.sent.length, 3);
  assert.deepEqual(h.sent.at(-1).projects.map(p => p.slug), ['peasants']);
  assert.equal(h.logs.at(-1), '[relay] project roster changed — re-announcing 1 projects (+0 -1)');
  h.projects({ peasants: { path: '/peasants', display_name: 'Just Peasants' } });
  await h.tick(); assert.equal(h.sent.length, 4);
  assert.equal(h.sent.at(-1).projects[0].displayName, 'Just Peasants');
  assert.equal(h.logs.at(-1), '[relay] project roster changed — re-announcing 1 projects (+0 -0)');
});

test('unchanged and reordered config does no additional list or git work', async () => {
  const h = harness(); h.projects({ a: { path: '/a' }, b: { path: '/b' } });
  h.open(); await settle(); const before = h.counts();
  h.projects({ b: { path: '/b' }, a: { path: '/a' } });
  for (let i = 0; i < 4; i++) await h.tick();
  assert.equal(h.sent.length, 1); assert.deepEqual(h.counts(), before);
});

test('closed and retired sockets do no work or send', async () => {
  for (const retire of [false, true]) {
    const h = harness(); h.open(); await settle();
    h.projects({ new: { path: '/new' } });
    if (retire) h.retire(); else h.ws.readyState = 3;
    await h.tick(); assert.equal(h.sent.length, 1);
    assert.deepEqual(h.counts(), { reads: 1, lists: 1, recovered: 1 });
  }
});

test('one flight keeps its config snapshot; next tick picks up a mid-flight change', async () => {
  const h = harness(); h.open(); await settle();
  let release; h.block(new Promise(resolve => { release = resolve; }));
  h.projects({ a: { path: '/a' } }); await h.tick();
  h.projects({ b: { path: '/b' } }); await h.tick(); await h.tick();
  assert.equal(h.counts().lists, 2); assert.equal(h.sent.length, 1);
  release(); await settle(); assert.equal(h.sent[1].projects[0].slug, 'a');
  await h.tick(); assert.equal(h.sent[2].projects[0].slug, 'b');
});

test('retirement during git reads suppresses initial and changed announcements', async () => {
  for (const initial of [true, false]) {
    const h = harness();
    if (!initial) { h.open(); await settle(); }
    let release; h.block(new Promise(resolve => { release = resolve; }));
    if (initial) h.open(); else { h.projects({ new: { path: '/new' } }); await h.tick(); }
    h.retire(); release(); await settle();
    assert.equal(h.sent.length, initial ? 0 : 1);
  }
});

test('replacement socket starts with a fresh announcement', async () => {
  const first = harness(); first.open(); await settle(); first.retire();
  const second = harness(); second.open(); await settle();
  assert.equal(second.sent.length, 1); await second.tick(); assert.equal(second.counts().lists, 1);
});

test('every config-only roster field participates in the signature', () => {
  const context = vm.createContext({ normalizeGitPublishPolicy: p => ({ mode: p.gitPublish?.mode || 'commit-only' }) });
  vm.runInContext(helpers, context);
  const signature = p => context._projectRosterSignature({ projects: { orbit: p } });
  const base = signature({});
  for (const p of [{ display_name: 'new' }, { path: '/new' }, { color: 'red' }, { colorIndex: 2 }, { gitPublish: { mode: 'push' } }, { settings: { worktree: { workspaceBranch: 'dev' } } }]) {
    assert.notEqual(signature(p), base);
  }
});
