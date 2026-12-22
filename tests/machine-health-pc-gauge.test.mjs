import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Sidebar PC gauge: model (fill, tone, tooltip, uptime, hiding) from the shared
// machine-health view, plus its dashboard wiring. Fixtures are the v1 feeds.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-v1.json', import.meta.url), 'utf8'));
const macFixture = JSON.parse(readFileSync(new URL('./fixtures/machine-health-macos-v1.json', import.meta.url), 'utf8'));
const viewSource = readFileSync(new URL('../src/modules/machine-health-view.js', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');

const context = vm.createContext({ document: undefined, setTimeout, clearTimeout });
context.window = context;
vm.runInContext(viewSource, context);
const view = context.OrbitMachineHealthView;
const live = (patch = {}, status = 'live') => ({
  status, ageSec: 1,
  snapshot: { ...fixture, ...patch, cpu: { ...fixture.cpu, ...patch.cpu }, memory: { ...fixture.memory, ...patch.memory } },
});
const gauge = (result, enabled = true) => JSON.parse(JSON.stringify(view.gaugeModel(result, enabled)));

test('fill is the worse of CPU and RAM, 10% per segment', () => {
  assert.equal(gauge(live({ cpu: { pct: 95 }, memory: { pct: 40 } })).filled, 10);
  assert.equal(gauge(live({ cpu: { pct: 20 }, memory: { pct: 75 } })).filled, 8);
  assert.equal(gauge(live({ cpu: { pct: 31 }, memory: { pct: 12 } })).filled, 3);
  assert.equal(gauge(live({ cpu: { pct: 0 }, memory: { pct: 0 } })).filled, 0);
  assert.equal(gauge(live({ cpu: { pct: 250 }, memory: { pct: 10 } })).filled, 10);
});

test('colour follows the verdict severity: 0-1 green, 2 amber, 3 red', () => {
  const tone = severity => gauge(live({ verdict: { ...fixture.verdict, severity } })).tone;
  assert.deepEqual([0, 1, 2, 3].map(tone), ['green', 'green', 'amber', 'red']);
  assert.equal(tone(9), 'red');
});

test('hidden when the sampler setting is off or the feed is absent/unsupported; stale keeps values dimmed', () => {
  assert.equal(gauge(live(), false).hidden, true);
  for (const status of ['absent', 'unsupported']) assert.equal(gauge({ status, ageSec: null, snapshot: null }).hidden, true);
  assert.equal(gauge(undefined).hidden, true);
  const fresh = gauge(live());
  const stale = gauge(live({}, 'stale'));
  assert.equal(fresh.hidden, false);
  assert.equal(fresh.stale, false);
  assert.equal(stale.hidden, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.filled, fresh.filled);
  assert.match(stale.title, /stale/);
});

test('tooltip carries verdict, CPU/RAM and the top app; uptime only when the feed has it', () => {
  const title = gauge(live()).title;
  assert.match(title, /CPU pressure — Blender is busy/);
  assert.match(title, /CPU 95% · RAM 75%/);
  assert.match(title, /Top app: Blender/);
  assert.doesNotMatch(title, /\bup \d/);
  const withUptime = seconds => gauge(live({ machine: { uptimeSeconds: seconds, bootTimeUtc: '2026-01-01T00:00:00Z' } })).title;
  assert.match(withUptime(3 * 86400 + 22 * 3600 + 400), /up 3d 22h/);
  assert.match(withUptime(5 * 3600 + 7 * 60 + 9), /up 5h 7m/);
  assert.match(withUptime(42 * 60 + 59), /up 42m/);
  assert.match(withUptime(0), /up 0m/);
  assert.doesNotMatch(gauge(live({ machine: { uptimeSeconds: 'soon' } })).title, /\bup \d/);
  assert.equal(view.formatUptime(86400), 'up 1d 0h');
  assert.equal(view.formatUptime(3600), 'up 1h 0m');
  assert.equal(view.formatUptime(undefined), '');
});

test('mac feed works the same and the tooltip is plain text from the shared model', () => {
  const model = gauge({ status: 'live', ageSec: 1, snapshot: macFixture });
  assert.equal(model.hidden, false);
  assert.ok(model.filled >= 0 && model.filled <= 10);
  assert.doesNotMatch(model.title, /undefined|NaN/);
});

function fakeGauge() {
  const classes = new Set();
  const segments = Array.from({ length: 10 }, (_, i) => {
    const set = new Set();
    return { dataset: { step: String(i + 1) }, set, classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)) } };
  });
  return {
    style: {}, classes, segments, attrs: {},
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    querySelectorAll: () => segments,
    setAttribute(name, value) { this.attrs[name] = value; },
  };
}

test('renderGauge fills the bottom segments, sets tone and dim class, and hides', () => {
  const host = fakeGauge();
  view.renderGauge(host, view.gaugeModel(live({ cpu: { pct: 30 }, memory: { pct: 70 } }, 'stale')));
  assert.equal(host.style.display, '');
  assert.deepEqual([...host.classes].sort(), ['is-stale', 'level-amber']);
  assert.deepEqual(host.segments.map(s => s.set.has('is-filled')), [true, true, true, true, true, true, true, false, false, false]);
  assert.match(host.title, /Blender/);
  assert.doesNotMatch(host.attrs['aria-label'], /\n/);
  view.renderGauge(host, view.gaugeModel({ status: 'absent' }));
  assert.equal(host.style.display, 'none');
});

test('poller skips DOM work when the gauge model is unchanged and polls at most every 5 s', async () => {
  const host = fakeGauge();
  let renders = 0;
  const doc = { hidden: false, getElementById: () => host, addEventListener() {} };
  const timers = [];
  const ctx = vm.createContext({
    AbortController, JSON, document: doc,
    setTimeout: fn => { timers.push(fn); return { fn }; }, clearTimeout() {},
  });
  ctx.window = ctx;
  vm.runInContext(viewSource, ctx);
  let fetches = 0;
  let now = 1_000_000;
  ctx.Date = { now: () => now };
  ctx.fetch = async () => { fetches++; return { ok: true, json: async () => live() }; };
  const v = ctx.OrbitMachineHealthView;
  const poller = v.createPoller({
    owner: 'test:pc', hostId: 'pc', intervalMs: 5000, autoRefresh: true, requireHostRendered: false,
    modelOf: result => v.gaugeModel(result, true), renderOf: (node, model) => { renders++; v.renderGauge(node, model); },
  });
  poller.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 1);
  assert.equal(renders, 1);
  await poller.maybeFetch();
  assert.equal(fetches, 1, 'inside 5 s: no new fetch');
  now += 5001;
  await poller.maybeFetch();
  assert.equal(fetches, 2);
  assert.equal(renders, 1, 'same values: no DOM work');
  doc.hidden = true;
  await poller.maybeFetch();
  assert.equal(fetches, 2, 'hidden document: no fetch');
});

test('dashboard wiring: PC gauge in the pair, opens Diagnostics, follows the sampler setting', () => {
  assert.match(dashboard, /<button id="pc-pressure-widget"[^>]*data-pressure-gauge-key="pc"[^>]*onclick="openPcHealthPanel\(\)"/);
  assert.equal((dashboard.match(/class="pc-pressure-segment" data-step=/g) || []).length, 10);
  assert.match(dashboard, /pressure-gauge-label">PC</);
  assert.match(dashboard, /function openPcHealthPanel\(\) \{\s*toggleDiagnosticPanel\(true\);/);
  assert.match(dashboard, /machineHealthSampler !== false;\s*\}/);
  assert.match(dashboard, /owner: 'rail:pc-gauge'[\s\S]{0,200}intervalMs: 5000/);
  assert.match(dashboard, /machinePressureSync\(\);\s*pcGaugeSync\(\);/);
  assert.match(settings, /rerenderSettingsContent\(\{preserveScroll:true\}\);if\(typeof pcGaugeSync==='function'\)pcGaugeSync\(\);/);
  // HOST gauge stays as it was.
  assert.match(dashboard, /id="machine-pressure-widget"[^>]*onclick="openMachinePressureSettings\(\)"/);
  assert.match(dashboard, /function machinePressureIndicatorEnabled\(\) \{\s*return window\.state\?\.settings\?\.machinePressureIndicator === true;/);
});
