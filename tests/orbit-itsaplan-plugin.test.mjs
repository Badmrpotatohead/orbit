import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { seedFirstPartyPlugins, refreshFirstPartyPlugins, listBundledPluginIds } from '../src/plugins/plugin-seed.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';
import { startItsaplanStub } from './helpers/itsaplan-stub-server.mjs';
import { createOrbitHost, memoryStore, manifest } from './helpers/itsaplan-orbit-host.mjs';

// Test-only placeholder keys for the stub server; never real credentials.
const fixtureKey = value => value;
const require = createRequire(import.meta.url);
const { createBridge, VERSION } = require('../defaults/plugins/orbit-itsaplan/index.js');
const { createStore } = require('../defaults/plugins/orbit-itsaplan/state-store.js');
const { ROUTES } = require('../defaults/plugins/orbit-itsaplan/itsaplan-client.js');
const triageManifest = require('../defaults/plugins/orbit-triage/manifest.json');

const STATES = [{ name: 'Open', stateType: 'unstarted' }, { name: 'Doing', stateType: 'started' }, { name: 'Again', stateType: 'started' }];

async function harness(t) {
  let clock = 1_800_000_000_000;
  const stub = await startItsaplanStub({ now: () => clock });
  t.after(() => stub.close());
  const orbit = createOrbitHost();
  const store = memoryStore();
  const timers = [];
  const make = () => createBridge(orbit.api, { store, now: () => clock, random: () => 0,
    setTimer: (fn, delay) => { const timer = { fn, delay, unrefCalled: false, unref() { this.unrefCalled = true; } }; timers.push(timer); return timer; },
    clearTimer: () => {} });
  let bridge = make();
  t.after(() => bridge.dispose());
  await bridge.ready;
  return { stub, orbit, store, timers, advance: ms => { clock += ms; }, get bridge() { return bridge; },
    restart: async () => { bridge.dispose(); bridge = make(); await bridge.ready; } };
}

test('registered everywhere orbit-triage is: bundle, manifest shape, core MCP inventory, loader dispatch, server wiring, docs', async () => {
  assert.ok(listBundledPluginIds(resolve('defaults/plugins')).includes('orbit-itsaplan'));
  assert.equal(manifest.id, 'orbit-itsaplan');
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.secretScope, triageManifest.secretScope);
  assert.deepEqual(manifest.permissions, triageManifest.permissions);
  assert.ok(extractBuiltInMcpToolNames(resolve('.')).includes('orbit_itsaplan_status'));
  const loader = await readFile(new URL('../src/plugins/plugin-loader.js', import.meta.url), 'utf8');
  assert.match(loader, /\['orbit-triage', 'orbit-itsaplan'\]\.includes\(record\.id\)/);
  assert.match(loader, /export async function callItsaplanAgentTool/);
  const server = await readFile(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(server, /\.\.\.ITSAPLAN_MCP_TOOL_DEFINITIONS,/);
  assert.match(server, /callItsaplanAgentTool\(name, scopeItsaplanArgs\(args, authorization\)\)/);
  const docs = await readFile(new URL('../landing/orbit-docs/src/content/docs/reference/mcp-tools.md', import.meta.url), 'utf8');
  assert.match(docs, /`orbit_itsaplan_status`/);
  const readme = await readFile(new URL('../defaults/plugins/orbit-itsaplan/README.md', import.meta.url), 'utf8');
  for (const topic of ['Create an agent', 'Pair', 'Map', '/mcp', 'x-api-key', 'approval']) assert.ok(readme.includes(topic), topic);
});

test('every client route cites its itsaplan source file and no state names are hardcoded', async () => {
  const source = await readFile(new URL('../defaults/plugins/orbit-itsaplan/itsaplan-client.js', import.meta.url), 'utf8');
  for (const name of Object.keys(ROUTES)) {
    const line = source.split('\n').findIndex(l => new RegExp(`^  ${name}: \\{`).test(l));
    assert.ok(line > 0, name);
    assert.match(source.split('\n').slice(Math.max(0, line - 4), line).join(' '), /apps\/api\/src\/modules\/|runner\/index\.ts|issues\/index\.ts|projects\/index\.ts/, `${name} has a source citation`);
  }
  for (const file of ['index.js', 'privacy.js', 'panel.js']) {
    const code = await readFile(new URL('../defaults/plugins/orbit-itsaplan/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(code, /['"](?:Todo|In Progress|In Review|Done|Backlog|Canceled)['"]/, `${file} hardcodes a state name`);
  }
});

test('unpaired activation makes no network calls and no timers; pairing verifies the key read-only, never by claiming', async t => {
  const h = await harness(t);
  await h.bridge.tick(); await h.bridge.sync();
  assert.deepEqual(h.stub.requests, []); assert.deepEqual(h.timers, []);
  assert.equal((await h.bridge.status()).connection, 'unpaired');
  h.stub.addAgent({ key: 'agent_key_one_1234', members: [] });
  const wrong = await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('not_a_real_key_000') });
  assert.match(wrong.error, /rejected this key/);
  assert.equal(h.orbit.vault.size, 0);
  const ok = await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('agent_key_one_1234'), label: 'One' });
  assert.equal(ok.connection, 'connected');
  assert.ok(!h.stub.requests.some(r => r.path === '/agent-runs/claim'), 'pairing must not lease a run');
  assert.ok(h.timers.length > 0 && h.timers.every(timer => timer.unrefCalled && timer.delay >= 15000));
  assert.match((await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('short') })).error, /exactly/);
});

test('several paired agents are polled independently; mapping validates states against the project list', async t => {
  const h = await harness(t);
  const a = h.stub.addProject({ key: 'A', name: 'Alpha', states: STATES });
  const b = h.stub.addProject({ key: 'B', name: 'Beta', states: STATES });
  h.stub.addAgent({ key: 'agent_key_alpha_1', members: [a.project.id] });
  h.stub.addAgent({ key: 'agent_key_beta_22', username: 'beta-bot', members: [b.project.id] });
  await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('agent_key_alpha_1') });
  const status = await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('agent_key_beta_22') });
  assert.deepEqual(status.agents.map(x => x.slot), ['a1', 'a2']);
  // Projects are the union of what every paired agent can see.
  assert.deepEqual(status.itsaplanProjects.map(p => p.name), ['Alpha', 'Beta']);
  await h.bridge.refresh();
  // The mapping UI never invents names: states come from each project.
  const projectsSeen = (await h.bridge.status()).itsaplanProjects;
  assert.ok(projectsSeen.every(p => p.columns.every(c => STATES.some(s => s.name === c.name))));
  const target = projectsSeen[0];
  assert.match((await h.bridge.setMapping({ itsaplanProjectId: target.id, orbitProject: 'book', states: { running: 999999 } })).error, /own list/);
  assert.match((await h.bridge.setMapping({ itsaplanProjectId: target.id, orbitProject: 'nope', states: {} })).error, /registered Orbit project/);
  const col = target.columns;
  assert.match((await h.bridge.setMapping({ itsaplanProjectId: target.id, orbitProject: 'book',
    states: { running: col[1].id, sent_back: col[1].id } })).error, /must differ/);
  const saved = await h.bridge.setMapping({ itsaplanProjectId: target.id, orbitProject: 'book', states: { running: col[1].id, sent_back: col[2].id } });
  assert.deepEqual(saved.mappings[0].states, { awaiting_approval: null, running: col[1].id, completed: null, partial: null, failed: null, cancelled: null, sent_back: col[2].id });
  // Each agent claims only its own runs.
  const ia = h.stub.addIssue({ project: a.project, title: 'A task', columnId: a.columns[0].id, sequence: 1 });
  const ib = h.stub.addIssue({ project: b.project, title: 'B task', columnId: b.columns[0].id, sequence: 1 });
  h.stub.assign('agent_key_alpha_1', ia); h.stub.assign('agent_key_beta_22', ib);
  await h.bridge.sync();
  const claims = h.stub.requests.filter(r => r.path === '/agent-runs/claim').map(r => r.headers['x-api-key']);
  assert.ok(claims.includes('agent_key_alpha_1') && claims.includes('agent_key_beta_22'));
  assert.ok([...h.stub.runs.values()].every(run => ['done', 'failed'].includes(run.status)), 'every claimed run is resulted');
  // Unpairing one agent keeps the other polling.
  await h.bridge.unpair({ slot: 'a1' });
  assert.deepEqual((await h.bridge.status()).agents.map(x => x.slot), ['a2']);
});

test('a queue error after the row landed is accepted, not refused; a later redelivery adds no second prompt', async t => {
  const h = await harness(t);
  const { project, columns } = h.stub.addProject({ key: 'C', name: 'Crash', states: STATES });
  h.stub.addAgent({ key: 'agent_key_crash_1', members: [project.id] });
  await h.bridge.pair({ baseUrl: h.stub.baseUrl, apiKey: fixtureKey('agent_key_crash_1') });
  await h.bridge.setMapping({ itsaplanProjectId: project.id, orbitProject: 'book', states: {} });
  const issue = h.stub.addIssue({ project, title: 'Crashy', columnId: columns[0].id, sequence: 1 });
  const run = h.stub.assign('agent_key_crash_1', issue);
  // The host queues the row, then its read-back throws.
  const queue = h.orbit.api.queuePrompt;
  h.orbit.api.queuePrompt = async input => { await queue(input); throw new Error('read-back failed at D:\\private'); };
  await h.bridge.sync();
  assert.equal(h.orbit.rows.size, 1);
  assert.equal(run.status, 'done', 'a prompt waiting in Orbit is never reported to itsaplan as refused');
  assert.match(run.result.output, /Accepted into Orbit as #9100/);
  // A redelivery after a restart that lost local state still finds the row by externalRef.
  h.store.data().runs = {};
  Object.assign(run, { status: 'pending', nextAttemptAt: 0, result: null });
  h.orbit.api.queuePrompt = queue;
  await h.restart(); await h.bridge.sync();
  assert.equal(h.orbit.rows.size, 1);
  assert.equal(run.status, 'done');
  assert.match(run.result.output, /Accepted into Orbit as #9100/);
});

test('bundled seeding and version refresh preserve plugin data; async state writes survive concurrent saves', async () => {
  const scratch = resolve('.orbit/tmp'); await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'itsaplan-plugin-'));
  try {
    const bundledDir = resolve('defaults/plugins'), pluginsDir = join(dir, 'plugins');
    assert.ok(seedFirstPartyPlugins({ bundledDir, pluginsDir }).includes('orbit-itsaplan'));
    const installed = join(pluginsDir, 'orbit-itsaplan');
    const store = createStore(join(installed, 'data'));
    await Promise.all([store.save({ mappings: { 1: 'old' } }), store.save({ mappings: { 1: 'new' } })]);
    await writeFile(join(installed, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.0.1' }));
    await writeFile(join(installed, 'index.js'), 'stale');
    const refreshed = refreshFirstPartyPlugins({ bundledDir, pluginsDir });
    assert.ok(refreshed.some(x => x.id === 'orbit-itsaplan' && x.to === manifest.version));
    assert.deepEqual(await store.load(), { mappings: { 1: 'new' } });
    assert.equal(await readFile(join(installed, 'index.js'), 'utf8'), await readFile(join(bundledDir, 'orbit-itsaplan', 'index.js'), 'utf8'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
