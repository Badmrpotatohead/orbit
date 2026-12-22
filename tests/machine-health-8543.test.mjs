import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { createMachineHealthReader, clampHistoryMinutes, mountMachineHealthRoute, resolvePerfWidgetFeedPath } from '../src/machine-health.js';
import { formatMachineHealth, createMachineHealthToolCategory } from '../src/mcp-tools/machine-health.js';
import { createMcpToolRegistry } from '../src/mcp-tools/registry.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { extractBuiltInMcpToolNames } from './helpers/mcp-tool-effect-inventory-extract.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-v1.json', import.meta.url), 'utf8'));
const macFixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-macos-v1.json', import.meta.url), 'utf8'));
const linuxFixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-linux-v1.json', import.meta.url), 'utf8'));
const base = Date.parse(fixture.t);
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const fakeReader = (snapshot = fixture, options = {}) => createMachineHealthReader({
  platform: 'win32', feedPath: '/fixture/live.json', now: () => base + 1000,
  read: async () => JSON.stringify(snapshot), spawn: () => { throw new Error('Hot path spawned'); },
  ...options,
});

test('v1 live snapshot and additive fields survive; cached reads never spawn and age still advances', async () => {
  let clock = base + 1000;
  let reads = 0;
  const reader = fakeReader({ ...fixture, futureField: { enabled: true } }, {
    now: () => clock, read: async () => { reads++; return JSON.stringify({ ...fixture, futureField: { enabled: true } }); },
  });
  const [a, b] = await Promise.all([reader.getSnapshot(), reader.getSnapshot()]);
  assert.equal(a.status, 'live');
  assert.equal(b.ageSec, 1);
  assert.deepEqual(a.snapshot.futureField, { enabled: true });
  clock += 500;
  assert.equal((await reader.getSnapshot()).ageSec, 1.5);
  assert.equal(reads, 1);
  clock = base + 11000;
  assert.equal((await reader.getSnapshot()).status, 'stale');
  assert.equal(reads, 2);
});

test('stale, missing, malformed, unknown version and unsupported platforms degrade quietly', async () => {
  assert.equal((await fakeReader(fixture, { now: () => base + 11000 }).getSnapshot()).status, 'stale');
  const absent = { status: 'absent', ageSec: null, snapshot: null };
  assert.deepEqual(await fakeReader(fixture, { read: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }).getSnapshot(), absent);
  assert.deepEqual(await fakeReader(fixture, { read: async () => '{bad json' }).getSnapshot(), absent);
  assert.deepEqual(await fakeReader({ ...fixture, v: 2 }).getSnapshot(), { ...absent, status: 'unsupported' });
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(await fakeReader(fixture, { platform, read: async () => { throw new Error('missing'); } }).getSnapshot(), absent);
  }
  assert.deepEqual(await fakeReader(fixture, { platform: 'freebsd', read: () => assert.fail('Unsupported platform read') }).getSnapshot(), { ...absent, status: 'unsupported' });
  for (const snapshot of [{ ...fixture, t: 'invalid' }, { ...fixture, apps: {} }, null]) assert.deepEqual(await fakeReader(snapshot).getSnapshot(), absent);
});

test('cache recovers after malformed or missing feed at the next update', async () => {
  let clock = base;
  let raw = '{broken';
  const reader = fakeReader(fixture, { now: () => clock, read: async () => raw });
  assert.equal((await reader.getSnapshot()).status, 'absent');
  raw = JSON.stringify(fixture);
  clock += 2000;
  assert.equal((await reader.getSnapshot()).status, 'live');
});

test('history validates the executable before execution, clamps minutes, uses governed IO and cleans success/failure', async () => {
  const tmpRoot = path.resolve('.orbit/tmp');
  await mkdir(tmpRoot, { recursive: true });
  const tmpDir = await mkdtemp(path.join(tmpRoot, 'machine-health-test-'));
  try {
    let fail = false;
    let spawns = 0;
    const reader = fakeReader(fixture, {
      tmpDir, trustedExe: fixture.exe, canonicalize: async value => value,
      read: async (file, encoding) => file === '/fixture/live.json' ? JSON.stringify(fixture) : readFile(file, encoding),
      fileStat: async value => value === fixture.exe ? { isFile: () => true } : (await import('node:fs/promises')).stat(value),
      govern: async (label, job, options) => {
        assert.equal(label, 'machineHealth.history');
        assert.equal(options.lane, 'background-maintenance');
        assert.ok(options.maxQueueMs > 0);
        return job();
      },
      spawn: async options => {
        spawns++;
        assert.equal(options.cmd, fixture.exe);
        assert.equal(options.args[0], '--history');
        assert.ok(['1', '10080'].includes(options.args[1]));
        assert.equal(options.projectRoot, tmpDir);
        assert.ok(options.timeoutMs > 0);
        await writeFile(options.args[2], 'peak CPU: Blender');
        if (fail) throw new Error('timeout');
        return { code: 0 };
      },
    });
    assert.equal(await reader.getHistoryDigest(-10), 'peak CPU: Blender');
    assert.deepEqual(await readdir(tmpDir), []);
    const [a, b] = await Promise.all([reader.getHistoryDigest(100000), reader.getHistoryDigest(100000)]);
    assert.equal(a, b);
    assert.equal(spawns, 2, 'same-window concurrent history is shared');
    fail = true;
    assert.match(await reader.getHistoryDigest(1), /History unavailable/);
    assert.deepEqual(await readdir(tmpDir), []);
    assert.equal(clampHistoryMinutes(NaN), 60);
    assert.equal(clampHistoryMinutes(1.9), 1);
  } finally { await rm(tmpDir, { recursive: true, force: true }); }
});

test('untrusted, missing, redirected executables, absent feed and unconfigured POSIX history cannot spawn', async () => {
  for (const options of [
    { trustedExe: 'C:\\trusted\\PerfWidget.exe' },
    { canonicalize: async () => { throw new Error('missing'); } },
    { canonicalize: async () => fixture.exe, fileStat: async () => ({ isFile: () => false }) },
    { platform: 'linux' },
    { read: async () => { throw new Error('missing'); } },
  ]) assert.match(await fakeReader(fixture, options).getHistoryDigest(60), /History unavailable/);
  for (const exe of ['C:\\evil\\PerfWidget.exe', 'PerfWidget.exe', 'C:\\trusted\\evil.exe', '\\\\host\\share\\PerfWidget.exe']) {
    assert.match(await fakeReader({ ...fixture, exe }).getHistoryDigest(60), /untrusted/);
  }
  assert.match(await fakeReader({ ...fixture, exe: 'D:\\other\\PerfWidget.exe' }, {
    canonicalize: async value => value, trustedExe: fixture.exe,
  }).getHistoryDigest(60), /untrusted/);
});

test('MCP text includes verdict, every issue, single-core flag, resources, history and absent guidance', async () => {
  const text = formatMachineHealth({ status: 'live', ageSec: 1, snapshot: fixture, history: 'last hour: Blender' });
  for (const term of ['CPU pressure', 'Single core saturated', 'Memory creep', 'Low space', 'maxing one core', 'RAM:', 'commit', 'Swap:', 'paging in', 'VRAM', 'thermal', 'Busiest disk C:', 'Low space C:', 'last hour: Blender']) assert.ok(text.includes(term), term);
  assert.ok(text.indexOf('Blender: CPU') < text.indexOf('Claude: CPU'));
  assert.match(formatMachineHealth({ status: 'stale', ageSec: 20, snapshot: fixture }), /STALE/);
  assert.match(formatMachineHealth({ status: 'absent' }, { platform: 'win32' }), /PerfWidget is not running\. Start PerfWidget/);
  assert.match(formatMachineHealth({ status: 'unsupported' }), /not available/);
  const category = createMachineHealthToolCategory({ readHealth: async minutes => { assert.equal(minutes, 60); return { status: 'absent' }; } });
  assert.equal(await category.execute('unrelated'), undefined);
  assert.match((await category.execute('orbit_machine_health', { history_minutes: 60 })).content[0].text, /not running/);
});

test('native feed paths resolve for Windows, macOS, Linux XDG and Linux fallback', () => {
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'win32', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, home: '/unused' }), 'C:\\Users\\me\\AppData\\Roaming\\PerfWidget\\live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'win32', env: {}, home: '/unused' }), null);
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'darwin', env: {}, home: '/Users/me' }), '/Users/me/Library/Application Support/PerfWidget/live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'linux', env: { XDG_DATA_HOME: '/custom/data' }, home: '/home/me' }), '/custom/data/PerfWidget/live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'linux', env: {}, home: '/home/me' }), '/home/me/.local/share/PerfWidget/live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'freebsd', env: {}, home: '/home/me' }), null);
});

test('POSIX feed resolution honors stubbed HOME and XDG_DATA_HOME without an explicit home', () => {
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'darwin', env: { HOME: '/Users/operator' } }), '/Users/operator/Library/Application Support/PerfWidget/live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'linux', env: { HOME: '/home/operator' } }), '/home/operator/.local/share/PerfWidget/live.json');
  assert.equal(resolvePerfWidgetFeedPath({ platform: 'linux', env: { HOME: '/home/operator', XDG_DATA_HOME: '/data' } }), '/data/PerfWidget/live.json');
});

test('MCP absent guidance names only the local platform startup action', () => {
  for (const [platform, hint, foreign] of [
    ['win32', 'Start PerfWidget.exe', /PerfWidget\.app|binary/],
    ['darwin', 'Open PerfWidget.app', /PerfWidget\.exe|binary/],
    ['linux', 'Run the PerfWidget binary', /PerfWidget\.exe|PerfWidget\.app/],
  ]) {
    const output = formatMachineHealth({ status: 'absent' }, { platform });
    assert.ok(output.includes(hint));
    assert.doesNotMatch(output, foreign);
  }
});

test('every optional extension may be missing or null in reader, MCP and panel', async () => {
  const { context } = rendererEnv();
  for (const [platform, fixture] of [['darwin', macFixture], ['linux', linuxFixture]]) {
    for (const value of [undefined, null]) {
      const snapshot = structuredClone(fixture);
      for (const [target, keys] of [
        [snapshot, ['platform']],
        [snapshot.cpu, ['thermalLevel', 'stallPct']],
        [snapshot.memory, ['compressedBytes', 'pressure', 'memStallPct', 'ioStallPct']],
      ]) for (const key of keys) {
        if (value === undefined) delete target[key];
        else target[key] = value;
      }
      const result = await fakeReader(snapshot, { platform }).getSnapshot();
      assert.equal(result.status, 'live');
      assert.doesNotThrow(() => formatMachineHealth(result));
      context.result = result;
      assert.doesNotThrow(() => vm.runInContext('OrbitMachineHealthView.model(result)', context));
    }
  }
});

test('critical CPU thermal state is explicit in MCP and panel', () => {
  const snapshot = { ...macFixture, cpu: { ...macFixture.cpu, thermalLevel: 3 } };
  assert.match(formatMachineHealth({ status: 'live', snapshot }), /thermal critical/);
  const { context } = rendererEnv();
  context.result = { status: 'live', snapshot };
  assert.equal(vm.runInContext('OrbitMachineHealthView.model(result).bars[0].label', context), 'CPU (critical)');
});

test('macOS rejects configured bundle directories and other helpers before any filesystem probe', async () => {
  for (const exe of [
    '/Applications/PerfWidget.app',
    '/Applications/PerfWidget.app/Contents/MacOS/helper',
    '/Applications/Other.app/Contents/MacOS/PerfWidget',
    '/tmp/PerfWidget',
  ]) {
    const reader = fakeReader({ ...macFixture, exe }, {
      platform: 'darwin', trustedExe: exe,
      canonicalize: async () => { assert.fail('invalid bundle binary probed'); },
    });
    assert.match(await reader.getHistoryDigest(60), /untrusted/);
  }
});

test('macOS and Linux fixtures read live with optional fields; missing/null extensions remain compatible', async () => {
  for (const [platform, snapshot] of [['darwin', macFixture], ['linux', linuxFixture]]) {
    const result = await fakeReader(snapshot, { platform }).getSnapshot();
    assert.equal(result.status, 'live');
    assert.equal(result.snapshot.memory.pressure, snapshot.memory.pressure);
    const old = structuredClone(snapshot);
    delete old.platform;
    delete old.memory.pressure;
    delete old.memory.compressedBytes;
    old.cpu.thermalLevel = null;
    old.cpu.stallPct = null;
    old.memory.memStallPct = null;
    old.memory.ioStallPct = null;
    const older = await fakeReader(old, { platform }).getSnapshot();
    assert.equal(older.status, 'live');
    assert.equal(older.snapshot.platform, snapshot.platform, 'reader tags older feeds for remote clients');
    assert.doesNotThrow(() => formatMachineHealth(older));
  }
});

test('cross-platform formatting shows swap without commit limits, pressure, thermal and PSI; omits zero clocks and macOS app GPU columns', () => {
  const macText = formatMachineHealth({ status: 'live', snapshot: macFixture });
  for (const term of ['pressure high', 'thermal throttling', 'compressed 2.0 GiB', 'Swap: 1.0 GiB/4.0 GiB']) assert.ok(macText.includes(term), term);
  assert.doesNotMatch(macText, /clock|; commit|page file/i);
  assert.doesNotMatch(macText.split('Top apps:')[1], /GPU|VRAM/);
  const linuxText = formatMachineHealth({ status: 'live', snapshot: linuxFixture });
  for (const term of ['pressure critical', 'stall 12.5%', 'memory stall 4.3%', 'IO stall 8.1%']) assert.ok(linuxText.includes(term), term);
  assert.doesNotMatch(linuxText, /; commit/);
  assert.doesNotMatch(linuxText.split('\n').find(line => line.startsWith('CPU:')), /thermal/);
  const { context } = rendererEnv();
  context.result = { status: 'live', snapshot: macFixture };
  const model = vm.runInContext('OrbitMachineHealthView.model(result)', context);
  assert.equal(model.bars[0].label, 'CPU (throttling)');
  assert.equal(model.bars[1].label, 'RAM (pressure high)');
  assert.equal(model.bars[2].label, 'SWAP');
  assert.equal(model.bars[2].percent, '25%');
  assert.equal(model.bars[3].user, '—');
  context.result.snapshot = { ...macFixture, verdict: { bottleneck: 'gpu' } };
  assert.equal(vm.runInContext('OrbitMachineHealthView.model(result).apps[0].name', context), 'Claude');
});

test('history accepts explicitly trusted POSIX app binaries and rejects other feed executables before probing them', async () => {
  const tmpRoot = path.resolve('.orbit/tmp');
  const tmpDir = await mkdtemp(path.join(tmpRoot, 'machine-health-posix-'));
  try {
    for (const [platform, snapshot] of [['darwin', macFixture], ['linux', linuxFixture]]) {
      const seen = [];
      let spawns = 0;
      const options = {
        platform, tmpDir, trustedExe: snapshot.exe,
        read: async (file, encoding) => file === '/fixture/live.json' ? JSON.stringify(snapshot) : readFile(file, encoding),
        canonicalize: async file => { seen.push(file); return file; },
        fileStat: async file => file === snapshot.exe ? { isFile: () => true } : (await import('node:fs/promises')).stat(file),
        govern: async (_label, job) => job(),
        spawn: async opts => { spawns++; assert.equal(opts.cmd, snapshot.exe); await writeFile(opts.args[2], 'POSIX digest'); return { code: 0 }; },
      };
      assert.equal(await fakeReader(snapshot, options).getHistoryDigest(60), 'POSIX digest');
      assert.equal(spawns, 1);
      seen.length = 0;
      const bad = { ...snapshot, exe: platform === 'darwin' ? '/untrusted/PerfWidget.app/Contents/MacOS/PerfWidget' : '/untrusted/PerfWidget' };
      assert.match(await fakeReader(bad, { ...options, read: async () => JSON.stringify(bad) }).getHistoryDigest(60), /untrusted/);
      assert.deepEqual(seen, [snapshot.exe], 'only the trusted operator path is probed');
      assert.equal(spawns, 1);
      assert.deepEqual(await readdir(tmpDir), []);
    }
  } finally { await rm(tmpDir, { recursive: true, force: true }); }
});

test('tool schema, registry dispatch and effects inventory register the machine tool read-only', async () => {
  assert.ok(extractBuiltInMcpToolNames(process.cwd()).includes('orbit_machine_health'));
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_machine_health'));
  assert.equal(MCP_WRITE_TOOL_NAMES.has('orbit_machine_health'), false);
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(source, /createMachineHealthToolCategory\(\)/);
  const registry = createMcpToolRegistry([createMachineHealthToolCategory({ readHealth: async () => ({ status: 'absent' }) })]);
  assert.equal(registry.categoryFor('orbit_machine_health'), 'machine-health');
  assert.equal((await registry.execute('orbit_machine_health')).isError, undefined);
});

test('HTTP route authorizes, returns status and adds history only on explicit request', async () => {
  const app = express();
  const calls = [];
  mountMachineHealthRoute(app, (req, res, next) => req.headers['x-test'] === 'yes' ? next() : res.sendStatus(403), async minutes => {
    calls.push(minutes);
    return { status: 'absent', ageSec: null, snapshot: null, ...(minutes === undefined ? {} : { history: 'digest' }) };
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/machine-health`;
    assert.equal((await fetch(url)).status, 403);
    const plain = await fetch(url, { headers: { 'x-test': 'yes' } });
    assert.equal(plain.headers.get('cache-control'), 'no-store');
    assert.equal((await plain.json()).history, undefined);
    assert.equal((await (await fetch(`${url}?history=60`, { headers: { 'x-test': 'yes' } })).json()).history, 'digest');
    assert.deepEqual(calls, [undefined, '60']);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});


// #8546 moved the model, renderer and poller into modules/machine-health-view.js;
// Diagnostics keeps only thin wrappers over the shared poller.
const viewSource = readFileSync(new URL('../src/modules/machine-health-view.js', import.meta.url), 'utf8');
function fakeNode(counter) {
  const node = {
    children: [], style: {}, className: '', textContent: '', title: '', listeners: {},
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(child) { counter.mutations++; this.children = [child]; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    getClientRects: () => [{}],
  };
  return node;
}
function rendererEnv() {
  const listeners = {};
  const counter = { mutations: 0 };
  const doc = {
    hidden: false,
    addEventListener: (name, fn) => { listeners[name] = fn; },
    createElement: () => fakeNode(counter),
    createDocumentFragment: () => fakeNode(counter),
  };
  const host = fakeNode(counter);
  host.ownerDocument = doc;
  doc.getElementById = () => host;
  const state = { open: true };
  const context = vm.createContext({ _diagState: state, AbortController, setTimeout, clearTimeout, JSON, document: doc });
  vm.runInContext(readFileSync(new URL('../src/modules/renderer-lifecycle-registry.js', import.meta.url), 'utf8'), context);
  vm.runInContext(viewSource, context);
  const start = dashboard.indexOf('// Machine health uses the existing Diagnostics tick');
  const end = dashboard.indexOf('function _diagMapSize', start);
  vm.runInContext(dashboard.slice(start, end), context);
  return { context, state, listeners, host, counter };
}

test('panel model has five bars, biggest users, two issues and five bottleneck-ranked apps; absent is muted and stale is marked', () => {
  const { context } = rendererEnv();
  context.result = { status: 'live', snapshot: fixture };
  const model = vm.runInContext('OrbitMachineHealthView.model(result)', context);
  assert.equal(model.bars.length, 5);
  assert.equal(model.issues.length, 2);
  assert.equal(model.bars[0].user, 'Blender');
  assert.equal(model.bars[1].user, 'Claude');
  assert.equal(model.bars[2].percent, '63%');
  assert.equal(model.apps[0].name, 'Blender');
  context.result.snapshot = { ...fixture, verdict: { bottleneck: 'none' }, apps: Array.from({ length: 12 }, (_, i) => ({ ...fixture.apps[0], ramBytes: i * 1000, name: `App ${i}` })) };
  const ramModel = vm.runInContext('OrbitMachineHealthView.model(result)', context);
  assert.equal(ramModel.apps.length, 5);
  assert.equal(ramModel.apps[0].name, 'App 11');
  context.result = { status: 'absent', snapshot: null };
  assert.match(vm.runInContext('OrbitMachineHealthView.model(result).muted', context), /Start PerfWidget/);
  context.result = { status: 'stale', ageSec: 20, snapshot: fixture };
  const stale = vm.runInContext('OrbitMachineHealthView.model(result)', context);
  assert.equal(stale.stale, true);
  assert.match(stale.status.text, /^Stale · last sample 20 s ago/);
});

test('polling has no independent interval, is gated while hidden/closed, coalesces and cancels late responses', async () => {
  const { context, state, listeners, counter } = rendererEnv();
  let calls = 0;
  let finish;
  context.fetch = async () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  state.open = false;
  await vm.runInContext('_diagMaybeFetchMachine()', context);
  state.open = true;
  context.document.hidden = true;
  await vm.runInContext('_diagMaybeFetchMachine()', context);
  assert.equal(calls, 0);
  context.document.hidden = false;
  const pending = vm.runInContext('_diagMaybeFetchMachine()', context);
  await vm.runInContext('_diagMaybeFetchMachine()', context);
  assert.equal(calls, 1);
  const poller = vm.runInContext('_diagMachinePoller', context);
  const controller = poller.state.controller;
  context.document.hidden = true;
  listeners.visibilitychange();
  assert.equal(controller.signal.aborted, true);
  finish({ ok: true, json: async () => ({ status: 'live', snapshot: fixture }) });
  await pending;
  assert.equal(counter.mutations, 0, 'late response after hide never renders');
  assert.equal(poller.state.controller, null);
  assert.equal(context.OrbitRendererLifecycleRegistry.assertOwnerZero('diagnostics:machine'), true);
  assert.match(dashboard, /if \(!next\) _diagStopMachine\(\)/);
  assert.doesNotMatch(dashboard.slice(dashboard.indexOf('// Machine health uses'), dashboard.indexOf('function _diagMapSize')), /setInterval/);
  assert.doesNotMatch(viewSource, /setInterval/);
});

test('panel renders feed text safely, skips unchanged DOM and uses existing light/dark theme variables', () => {
  const { context, host, counter } = rendererEnv();
  context.result = { status: 'live', ageSec: 1, snapshot: { ...fixture, verdict: { ...fixture.verdict, title: '<img src=x onerror=alert(1)>' } }, sampler: { status: 'running', version: '1.2.0', reason: null } };
  vm.runInContext('_diagRenderMachine(result); _diagRenderMachine(result)', context);
  assert.equal(counter.mutations, 1);
  const fragment = host.children[0];
  assert.equal(fragment.children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.match(fragment.children.at(-1).className, /mh-status mh-status-ok/);
  const tokens = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
  assert.ok(tokens.includes(':root.dark {'), 'dark palette present');
  assert.ok(tokens.includes(':root {'), 'default light palette present');
  const diagStyles = dashboard.split('\n').filter(line => /^  \.diag-machine-content\b/.test(line)).join('\n');
  assert.ok(diagStyles.includes('.mh-bar'), 'Diagnostics styles the shared classes');
  assert.doesNotMatch(diagStyles, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  for (const [, token] of diagStyles.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(tokens.includes(`${token}:`), token);
});
